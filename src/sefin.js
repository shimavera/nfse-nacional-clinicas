import { request } from 'node:https';
import { gunzipSync, gzipSync } from 'node:zlib';
import { child, chavePattern, idDpsPattern, lerDps, namespace, xmlDocument } from './dps.js';

const urls = {
  restrita: 'https://sefin.producaorestrita.nfse.gov.br/API/SefinNacional',
  producao: 'https://sefin.nfse.gov.br/v2',
};
const tamanhoMaximo = 8 * 1024 * 1024;
const erroResposta = 'Resposta inesperada da SEFIN. Consulte pela DPS antes de reenviar.';

export class ErroSefin extends Error {
  constructor(status, body) {
    super('SEFIN retornou HTTP ' + status + '. Consulte pela DPS antes de reenviar.');
    this.name = 'ErroSefin';
    this.status = status;
    this.codigos = Array.isArray(body?.erros)
      ? body.erros.map(erro => erro?.Codigo ?? erro?.codigo)
        .filter(codigo => typeof codigo === 'string' && /^[A-Z]\d{4,6}$/.test(codigo))
      : [];
  }
}

export function httpsJson(url, { method, body, tls, timeout }) {
  return new Promise((resolve, reject) => {
    const headers = { accept: 'application/json' };
    const payload = body === undefined ? undefined : JSON.stringify(body);
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = Buffer.byteLength(payload);
    }
    const req = request(url, {
      ...tls, method, headers, minVersion: 'TLSv1.2', rejectUnauthorized: true,
      agent: false, signal: AbortSignal.timeout(timeout),
    }, res => {
      const chunks = [];
      let bytes = 0;
      res.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > tamanhoMaximo) {
          req.destroy(new Error('Resposta da SEFIN excede o limite.'));
          return;
        }
        chunks.push(chunk);
      });
      res.once('error', reject);
      res.once('end', () => {
        let data;
        try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { data = null; }
        resolve({ status: res.statusCode, data });
      });
    });
    req.once('error', () => reject(new Error('Falha de comunicação com a SEFIN. Consulte pela DPS antes de reenviar.')));
    req.end(payload);
  });
}

function verificarAmbiente(data, ambiente) {
  if (data?.tipoAmbiente !== ambiente) throw new Error(erroResposta);
}

function lerNota(data, ambiente, chave, idEsperado) {
  verificarAmbiente(data, ambiente);
  const base64 = data.nfseXmlGZipB64;
  if (data.chaveAcesso !== chave || !chavePattern.test(chave) || typeof base64 !== 'string' ||
      base64.length > tamanhoMaximo || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    throw new Error(erroResposta);
  }
  let xml;
  try {
    xml = new TextDecoder('utf-8', { fatal: true })
      .decode(gunzipSync(Buffer.from(base64, 'base64'), { maxOutputLength: tamanhoMaximo }));
  } catch {
    throw new Error(erroResposta);
  }
  const root = xmlDocument(xml).documentElement;
  const info = child(root, 'infNFSe');
  const dps = child(child(info, 'DPS'), 'infDPS');
  const idDps = dps?.getAttribute('Id');
  if (root.localName !== 'NFSe' || root.namespaceURI !== namespace ||
      root.getAttribute('versao') !== '1.02' || info?.getAttribute('Id') !== 'NFS' + chave ||
      !['100', '107'].includes(child(info, 'cStat')?.textContent.trim()) || !idDpsPattern.test(idDps) ||
      child(dps, 'tpAmb')?.textContent.trim() !== String(ambiente) ||
      (idEsperado && idDps !== idEsperado)) throw new Error(erroResposta);
  return { ambiente, chave, idDps, xml };
}

export function criarClienteSefin({
  ambiente = 'restrita', privateKey, chain, timeout = 30000,
  transporte = httpsJson,
} = {}) {
  if (!Object.hasOwn(urls, ambiente)) throw new Error('Use restrita ou producao.');
  if (transporte === httpsJson && (!privateKey || !chain)) throw new Error('Configure o certificado A1 para mTLS.');
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 120000) throw new Error('Timeout inválido.');
  const tpAmb = ambiente === 'producao' ? 1 : 2;

  async function chamar(path, method, body, success) {
    const url = new URL(urls[ambiente] + path);
    const response = await transporte(url, { method, body, timeout, tls: { key: privateKey, cert: chain } });
    if (response.status !== success) throw new ErroSefin(response.status, response.data);
    return response.data;
  }

  async function consultarNota(chave, idEsperado) {
    if (typeof chave !== 'string' || !chavePattern.test(chave)) throw new Error('Chave NFS-e inválida.');
    const data = await chamar('/nfse/' + chave, 'GET', undefined, 200);
    return lerNota(data, tpAmb, chave, idEsperado);
  }

  return {
    async emitir(xmlAssinado) {
      const { id, ambiente: dpsAmb } = lerDps(xmlAssinado, true);
      if (dpsAmb !== tpAmb) throw new Error('O ambiente da DPS difere do ambiente SEFIN.');
      const dpsXmlGZipB64 = gzipSync(Buffer.from(xmlAssinado, 'utf8')).toString('base64');
      const data = await chamar('/nfse', 'POST', { dpsXmlGZipB64 }, 201);
      if (data?.idDps !== id) throw new Error(erroResposta);
      return lerNota(data, tpAmb, data.chaveAcesso, id);
    },
    consultarNota,
    async recuperarPorDps(idDps) {
      if (typeof idDps !== 'string' || !idDpsPattern.test(idDps)) throw new Error('Identificador de DPS inválido.');
      const data = await chamar('/dps/' + idDps, 'GET', undefined, 200);
      verificarAmbiente(data, tpAmb);
      return consultarNota(data.chaveAcesso, idDps);
    },
  };
}
