import { spawnSync } from 'node:child_process';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import { DOMParser } from '@xmldom/xmldom';
import { SignedXml } from 'xml-crypto';

export const namespace = 'http://www.sped.fazenda.gov.br/nfse';
export const idDpsPattern = /^DPS\d{7}(?:1\d{14}|2[A-Z0-9]{14})\d{20}$/;
export const chavePattern = /^\d{9}[A-Z0-9]{14}\d{22}[A-Z0-9]{4}\d$/;
const ds = 'http://www.w3.org/2000/09/xmldsig#';
const c14n = 'http://www.w3.org/TR/2001/REC-xml-c14n-20010315';
const infoXPath = "/*[local-name()='DPS']/*[local-name()='infDPS']";

export function xmlDocument(xml) {
  if (typeof xml !== 'string' || /<!\s*(DOCTYPE|ENTITY)/i.test(xml)) {
    throw new Error('XML inválido ou com declaração proibida.');
  }
  return new DOMParser({ onError: () => { throw new Error('XML malformado.'); } })
    .parseFromString(xml, 'text/xml');
}

export function child(parent, name, ns = namespace) {
  const children = Array.from(parent?.childNodes ?? []);
  const matches = children.filter(node => node.localName === name && node.namespaceURI === ns);
  if (matches.length > 1) throw new Error('XML contém elemento repetido: ' + name);
  return matches[0];
}

export function lerDps(xml, assinada = false) {
  const root = xmlDocument(xml).documentElement;
  if (root.localName !== 'DPS' || root.namespaceURI !== namespace ||
      root.getAttribute('versao') !== '1.02') throw new Error('Esperado XML DPS versão 1.02.');
  const info = child(root, 'infDPS');
  const id = info?.getAttribute('Id');
  const ambiente = Number(child(info, 'tpAmb')?.textContent);
  if (!idDpsPattern.test(id) || ![1, 2].includes(ambiente)) {
    throw new Error('Identificador ou ambiente inválido na DPS.');
  }
  const signature = child(root, 'Signature', ds);
  if (Boolean(signature) !== assinada) throw new Error(assinada ? 'Assine a DPS antes de enviar.' : 'A DPS já está assinada.');
  if (child(info, 'subst')) throw new Error('A integração cobre emissão original.');
  return { id, ambiente, signature };
}

function required(value, pattern, label) {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error('Valor inválido: ' + label);
  return value;
}

function tag(name, value) {
  if (value === undefined) return '';
  return '<' + name + '>' + String(value)
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') + '</' + name + '>';
}

function dataCivil(value, label) {
  const date = required(value, /^\d{4}-\d{2}-\d{2}$/, label);
  const parsed = new Date(date);
  if (!Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error('Data inválida: ' + label);
  }
  return date;
}

function identificacao(cadastro) {
  const doc = required(cadastro?.documento, /^(?:\d{11}|[A-Z0-9]{12}\d{2})$/, 'documento');
  return { doc, campo: doc.length === 11 ? 'CPF' : 'CNPJ' };
}

export function criarDps(dados, ambiente, agora = new Date()) {
  if (![1, 2].includes(ambiente)) throw new Error('Use ambiente 1 ou 2.');
  const { prestador, tomador, servico, tributos } = dados;
  const emitente = identificacao(prestador);
  const cliente = identificacao(tomador);
  const cidade = required(prestador.municipioIbge, /^\d{7}$/, 'município emissor');
  const serie = required(dados.serie, /^\d{1,5}$/, 'série');
  if (Number(serie) < 1 || Number(serie) > 49999) throw new Error('Série de API deve estar entre 00001 e 49999.');
  const numero = required(dados.numero, /^[1-9]\d{0,14}$/, 'número da DPS');
  const dataHora = agora.toISOString().replace(/\.\d{3}Z$/, '+00:00');
  const id = 'DPS' + cidade + (emitente.campo === 'CPF' ? '1' : '2') +
    emitente.doc.padStart(14, '0') + serie.padStart(5, '0') + numero.padStart(15, '0');
  const valor = required(servico.valor, /^\d{1,15}\.\d{2}$/, 'valor');
  if (Number(valor) <= 0) throw new Error('Valor do serviço deve ser positivo.');

  return '<?xml version="1.0" encoding="UTF-8"?>' +
    '<DPS xmlns="' + namespace + '" versao="1.02"><infDPS Id="' + id + '">' +
    tag('tpAmb', ambiente) + tag('dhEmi', dataHora) + tag('verAplic', 'nfse-clinicas-1.0') +
    tag('serie', serie) + tag('nDPS', numero) + tag('dCompet', dataCivil(dados.competencia, 'competência')) +
    tag('tpEmit', 1) + tag('finNFSe', 0) + tag('cLocEmi', cidade) +
    '<prest>' + tag(emitente.campo, emitente.doc) + tag('IM', prestador.inscricaoMunicipal) +
    '<regTrib>' + tag('opSimpNac', required(tributos.opSimpNac, /^[123]$/, 'opSimpNac')) +
    tag('regApTribSN', tributos.regApTribSN) +
    tag('regEspTrib', required(tributos.regEspTrib, /^\d{1,2}$/, 'regEspTrib')) + '</regTrib></prest>' +
    '<toma>' + tag(cliente.campo, cliente.doc) +
    tag('xNome', required(tomador.nome, /\S/, 'nome do tomador')) + '</toma>' + tag('indDest', 0) +
    '<serv><locPrest>' + tag('cLocPrestacao', required(servico.municipioIbge, /^\d{7}$/, 'local do serviço')) +
    '</locPrest><cServ>' + tag('cTribNac', required(servico.cTribNac, /^\d{6}$/, 'cTribNac')) +
    tag('cTribMun', servico.cTribMun) + tag('cNBS', servico.cNBS) +
    tag('xDescServ', required(servico.descricao, /\S/, 'descrição do serviço')) + '</cServ></serv>' +
    '<valores><vServPrest>' + tag('vServ', valor) + '</vServPrest><trib><tribMun>' +
    tag('tribISSQN', required(tributos.tribISSQN, /^[1-4]$/, 'tribISSQN')) +
    tag('tpRetISSQN', required(tributos.tpRetISSQN, /^[123]$/, 'tpRetISSQN')) +
    tag('pAliq', tributos.pAliq) + '</tribMun><totTrib>' +
    (tributos.pTotTribSN === undefined
      ? tag('indTotTrib', required(tributos.indTotTrib, /^0$/, 'indTotTrib'))
      : tag('pTotTribSN', tributos.pTotTribSN)) + '</totTrib></trib></valores></infDPS></DPS>';
}

export function extrairPem(caminhoPfx, senha, legado = false) {
  if (typeof senha !== 'string' || /[\r\n]/.test(senha)) throw new Error('Senha A1 inválida.');
  const args = ['pkcs12', '-in', caminhoPfx, '-noenc', '-passin', 'stdin'];
  if (legado) args.push('-legacy');
  const result = spawnSync('openssl', args, { input: senha + '\n', encoding: 'utf8', timeout: 15000 });
  if (result.status !== 0) throw new Error('Falha ao ler o A1. Confira formato, senha e OpenSSL 3 ou superior.');
  const privateKey = result.stdout.match(/-----BEGIN (?:RSA )?PRIVATE KEY-----[\s\S]+?-----END (?:RSA )?PRIVATE KEY-----/)?.[0];
  const certs = result.stdout.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
  if (!privateKey || !certs?.length) throw new Error('O PFX precisa conter uma chave privada RSA e certificado.');
  const now = Date.now();
  const key = createPrivateKey(privateKey);
  const leaf = certs.map(cert => new X509Certificate(cert))
    .find(cert => cert.checkPrivateKey(key));
  if (!leaf || leaf.publicKey.asymmetricKeyType !== 'rsa' ||
      now < Date.parse(leaf.validFrom) || now > Date.parse(leaf.validTo)) {
    throw new Error('Certificado A1 fora da vigência ou incompatível com a chave.');
  }
  return { privateKey, certificate: leaf.toString(),
    chain: [leaf.toString(), ...certs.filter(cert => new X509Certificate(cert).fingerprint256 !== leaf.fingerprint256)].join('\n') };
}

export function assinarDps(xml, { privateKey, certificate }) {
  lerDps(xml);
  const signer = new SignedXml({
    privateKey, publicCert: certificate,
    canonicalizationAlgorithm: c14n,
    signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
  });
  signer.addReference({
    xpath: infoXPath,
    transforms: [ds + 'enveloped-signature', c14n],
    digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256',
  });
  signer.computeSignature(xml, { location: { reference: infoXPath, action: 'after' } });
  const signed = signer.getSignedXml();
  const { signature } = lerDps(signed, true);
  const verifier = new SignedXml({ publicCert: certificate, getCertFromKeyInfo: () => null });
  verifier.loadSignature(signature);
  if (!verifier.checkSignature(signed)) throw new Error('Falha na verificação local da assinatura.');
  return signed;
}

export function validarXsd(xml, caminhoXsd) {
  xmlDocument(xml);
  if (!caminhoXsd) throw new Error('Configure o caminho do XSD oficial.');
  const result = spawnSync('xmllint', ['--nonet', '--noout', '--schema', caminhoXsd, '-'],
    { input: xml, timeout: 15000 });
  if (result.status !== 0) {
    throw new Error('Validação XSD falhou. Confira o leiaute e o pacote oficial. Para depuração local use xmllint.');
  }
}
