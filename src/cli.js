import { link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assinarDps, criarDps, criarClienteSefin, ErroSefin, extrairPem, lerDps, validarXsd } from './index.js';
import { idDpsPattern } from './dps.js';

process.umask(0o077);
const env = process.env;
const ambiente = env.NFSE_AMBIENTE ?? 'restrita';
const pasta = join(env.NFSE_DADOS ?? 'dados', ambiente);
const [acao, argumento] = process.argv.slice(2);

function montarCliente() {
  if (!env.NFSE_PFX || env.NFSE_PFX_SENHA === undefined) {
    throw new Error('Configure NFSE_PFX e NFSE_PFX_SENHA no servidor.');
  }
  const certificado = extrairPem(env.NFSE_PFX, env.NFSE_PFX_SENHA, env.NFSE_PFX_LEGADO === '1');
  return { certificado, cliente: criarClienteSefin({ ambiente, ...certificado }) };
}

async function lerDados(arquivo) {
  if (!arquivo) throw new Error('Informe o caminho do JSON da DPS.');
  try { return JSON.parse(await readFile(arquivo, 'utf8')); }
  catch { throw new Error('Não foi possível ler o JSON da DPS.'); }
}

function caminhoDps(id) {
  if (!idDpsPattern.test(id)) throw new Error('Identificador de DPS inválido.');
  return join(pasta, id);
}

async function guardarNota(diretorio, nota) {
  const arquivo = join(diretorio, 'nfse.xml');
  validarXsd(nota.xml, env.NFSE_XSD_NFSE);
  const temporario = await mkdtemp(join(diretorio, '.nota-'));
  const candidato = join(temporario, 'nfse.xml');
  try {
    await writeFile(candidato, nota.xml, { mode: 0o600, flag: 'wx', flush: true });
    await link(candidato, arquivo);
  } catch (error) {
    if (error.code !== 'EEXIST' || await readFile(arquivo, 'utf8') !== nota.xml) throw error;
  } finally {
    await rm(temporario, { recursive: true, force: true });
  }
  console.log(JSON.stringify({ ambiente, status: 'autorizada', chave: nota.chave, arquivo }));
}

async function executar() {
  if (!['restrita', 'producao'].includes(ambiente)) throw new Error('Use restrita ou producao.');
  const tpAmb = ambiente === 'producao' ? 1 : 2;
  if (acao === 'gerar') {
    const xml = criarDps(await lerDados(argumento), tpAmb);
    if (env.NFSE_XSD_DPS) validarXsd(xml, env.NFSE_XSD_DPS);
    console.log(xml);
    return;
  }
  if (!['emitir', 'recuperar'].includes(acao)) {
    throw new Error('Use gerar <dados.json>, emitir <dados.json> ou recuperar <idDps>.');
  }
  if (!env.NFSE_XSD_DPS || !env.NFSE_XSD_NFSE) throw new Error('Configure NFSE_XSD_DPS e NFSE_XSD_NFSE.');
  if (acao === 'emitir' && tpAmb === 1 && env.NFSE_CONFIRMAR_PRODUCAO !== 'SIM') {
    throw new Error('Envio fiscal requer NFSE_CONFIRMAR_PRODUCAO=SIM.');
  }
  if (acao === 'recuperar') {
    const { cliente } = montarCliente();
    if (!argumento) throw new Error('Informe o identificador da DPS.');
    const diretorio = caminhoDps(argumento);
    const dps = lerDps(await readFile(join(diretorio, 'dps-assinada.xml'), 'utf8'), true);
    if (dps.id !== argumento || dps.ambiente !== tpAmb) throw new Error('DPS local divergente.');
    await guardarNota(diretorio, await cliente.recuperarPorDps(argumento));
    return;
  }

  const dados = await lerDados(argumento);
  if (dados.demonstracao || [dados.prestador?.documento, dados.tomador?.documento].some(doc => /^(\d)\1+$/.test(doc))) {
    throw new Error('Use os dados autorizados da clínica. Exemplo fictício bloqueado para envio.');
  }
  const { certificado, cliente } = montarCliente();
  const xml = assinarDps(criarDps(dados, tpAmb), certificado);
  validarXsd(xml, env.NFSE_XSD_DPS);
  const { id } = lerDps(xml, true);
  const diretorio = caminhoDps(id);
  await mkdir(pasta, { recursive: true, mode: 0o700 });
  try { await mkdir(diretorio, { mode: 0o700 }); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('DPS já reservada. Use recuperar com o identificador existente.');
    throw error;
  }
  await writeFile(join(diretorio, 'dps-assinada.xml'), xml, { mode: 0o600, flag: 'wx', flush: true });
  console.error('DPS registrada antes da transmissão. Em caso de falha, use recuperar com o ID em ' + diretorio);
  await guardarNota(diretorio, await cliente.emitir(xml));
}

try { await executar(); }
catch (error) {
  const mensagem = error.code ? 'Falha local ao acessar arquivo ou diretório (' + error.code + ').' : error.message;
  console.error(mensagem);
  if (error instanceof ErroSefin && error.codigos.length) console.error('Códigos SEFIN:', error.codigos.join(', '));
  process.exitCode = 1;
}
