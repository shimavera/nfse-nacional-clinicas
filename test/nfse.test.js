import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { assinarDps, criarClienteSefin, criarDps, ErroSefin, extrairPem, lerDps, validarXsd } from '../src/index.js';
import { httpsJson } from '../src/sefin.js';

const dados = JSON.parse(readFileSync(new URL('../exemplos/consulta-ficticia.json', import.meta.url)));
const xml = criarDps(dados, 2, new Date('2026-12-10T13:00:00Z'));
const id = lerDps(xml).id;
const chave = '3'.repeat(36) + '0'.repeat(14);
let pasta;
let cert;
let assinada;

before(() => {
  pasta = mkdtempSync(join(tmpdir(), 'nfse-testes-'));
  const key = join(pasta, 'key.pem');
  const leaf = join(pasta, 'cert.pem');
  const pfx = join(pasta, 'teste.pfx');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-noenc', '-days', '1',
    '-subj', '/CN=Teste local NFS-e', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', key, '-out', leaf], { stdio: 'ignore' });
  execFileSync('openssl', ['pkcs12', '-export', '-inkey', key, '-in', leaf, '-out', pfx,
    '-passout', 'stdin'], { input: 'senha-de-teste\n' });
  cert = extrairPem(pfx, 'senha-de-teste');
  assinada = assinarDps(xml, cert);
});

after(() => {
  if (pasta) rmSync(pasta, { recursive: true, force: true });
});

function notaDps(dps = assinada, overrides = {}) {
  const xmlNota = '<NFSe xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.02">' +
    '<infNFSe Id="NFS' + chave + '"><cStat>100</cStat>' + dps.replace(/^<\?xml[^?]*\?>/, '') + '</infNFSe></NFSe>';
  return { tipoAmbiente: 2, idDps: id, chaveAcesso: chave, ...overrides,
    nfseXmlGZipB64: gzipSync(xmlNota).toString('base64') };
}

test('gera DPS com identificador fiscal, XML escapado, série de API e competência real', () => {
  const alterado = structuredClone(dados);
  alterado.tomador.nome = 'Fulano & <Teste>';
  alterado.prestador.documento = '01234567890';
  const dps = criarDps(alterado, 2);
  assert.match(dps, /Fulano &amp; &lt;Teste&gt;/);
  assert.match(lerDps(dps).id, /^DPS3550308100001234567890/);
  assert.match(xml, /<finNFSe>0<\/finNFSe>/);
  assert.match(xml, /<indDest>0<\/indDest>/);
  assert.throws(() => criarDps({ ...dados, serie: '50000' }, 2), /Série de API/);
  assert.throws(() => criarDps({ ...dados, competencia: '2026-02-30' }, 2), /Data inválida/);
});

test('assina infDPS com certificado A1 e valida contra XSD oficial quando configurado', () => {
  assert.equal(lerDps(assinada, true).id, id);
  assert.match(assinada, /rsa-sha256/);
  assert.ok(assinada.includes('URI="#' + id + '"'));
  assert.throws(() => assinarDps(assinada, cert), /já está assinada/);
  if (process.env.NFSE_XSD_DPS) validarXsd(assinada, process.env.NFSE_XSD_DPS);
});

test('impede DTD, emissão duplicada de assinatura e uso de ambiente incorreto', async () => {
  assert.throws(() => lerDps('<!DOCTYPE DPS><DPS/>'), /proibida/);
  const client = criarClienteSefin({ ambiente: 'producao', transporte: () => assert.fail('requisição indevida') });
  await assert.rejects(client.emitir(assinada), /difere do ambiente/);
  await assert.rejects(client.emitir(xml), /Assine/);
});

test('envia XML compactado e vincula retorno autorizado à DPS', async () => {
  const client = criarClienteSefin({ transporte(url, req) {
    assert.equal(url.href, 'https://sefin.producaorestrita.nfse.gov.br/API/SefinNacional/nfse');
    assert.equal(req.method, 'POST');
    assert.equal(gunzipSync(Buffer.from(req.body.dpsXmlGZipB64, 'base64')).toString(), assinada);
    return { status: 201, data: notaDps() };
  } });
  assert.equal((await client.emitir(assinada)).idDps, id);
});

test('rejeita resposta com identificador, ambiente ou conteúdo divergente', async () => {
  const outraDps = assinarDps(criarDps({ ...dados, numero: '2' }, 2), cert);
  for (const data of [
    notaDps(assinada, { idDps: lerDps(outraDps, true).id }),
    notaDps(assinada, { tipoAmbiente: 1 }),
    notaDps(outraDps),
    { ...notaDps(), nfseXmlGZipB64: 'YWJj' },
  ]) {
    const client = criarClienteSefin({ transporte: () => ({ status: 201, data }) });
    await assert.rejects(client.emitir(assinada), /Resposta inesperada/);
  }
});

test('preserva decisão sobre envio incerto e recupera por DPS sem novo POST', async () => {
  const chamadas = [];
  const client = criarClienteSefin({ transporte(url, { method }) {
    chamadas.push(method + ' ' + url.pathname);
    if (method === 'POST') throw new Error('Timeout simulado');
    if (url.pathname.endsWith(id)) return { status: 200, data: { tipoAmbiente: 2, chaveAcesso: chave } };
    return { status: 200, data: notaDps() };
  } });
  await assert.rejects(client.emitir(assinada), /Timeout simulado/);
  assert.equal((await client.recuperarPorDps(id)).chave, chave);
  assert.deepEqual(chamadas, [
    'POST /API/SefinNacional/nfse',
    'GET /API/SefinNacional/dps/' + id,
    'GET /API/SefinNacional/nfse/' + chave,
  ]);
});

test('preserva status HTTP e expõe somente códigos fiscais reconhecíveis', async () => {
  const client = criarClienteSefin({ ambiente: 'producao', transporte(url) {
    assert.equal(url.origin + url.pathname, 'https://sefin.nfse.gov.br/v2/nfse');
    return { status: 400, data: { erros: [{ Codigo: 'E1235' }, { codigo: 'dado fictício' }] } };
  } });
  const prod = assinarDps(criarDps(dados, 1), cert);
  await assert.rejects(client.emitir(prod), erro =>
    erro instanceof ErroSefin && erro.status === 400 && erro.codigos.join() === 'E1235');
});

test('transporta JSON com autenticação mútua e verificação do certificado', async () => {
  const server = createServer({
    key: cert.privateKey, cert: cert.chain, ca: cert.certificate,
    requestCert: true, rejectUnauthorized: true,
  }, (req, res) => {
    assert.equal(req.socket.authorized, true);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ recebido: true }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = new URL('https://127.0.0.1:' + server.address().port + '/nfse');
    const tls = { key: cert.privateKey, cert: cert.chain, ca: cert.certificate };
    assert.deepEqual(await httpsJson(url, { method: 'GET', tls, timeout: 3000 }),
      { status: 200, data: { recebido: true } });
    await assert.rejects(httpsJson(url, { method: 'GET', tls: {}, timeout: 3000 }), /comunicação/);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
