/* ── SICTD — documentos do dossiê (Fabio 10/12). A Captura de Dossiê "Dossiê CCA - Habitacional" sobe UM tipo de documento por vez ("o upload é de cada documento")
 * e, antes de começar, o CRM confere se a pasta do Drive tem tudo e diz o que falta ("VEJA SE TEMOS TODA A DOCUMENTAÇÃO E O CRM PRECISA DIZER O QUE FALTA").
 * Lista do Fabio (10/12):
 *   IMÓVEL: certidão de matrícula válida.
 *   VENDEDOR: certidão de nascimento, casamento ou óbito; documento de identificação dos vendedores; pesquisa cadastral.
 *   PROPONENTE: certidão de casamento quando for casado; comprovante de renda (3 últimos contracheques, extrato do INSS e afins); comprovante de residência;
 *     DAMP FGTS preenchido só com saque do FGTS ou recurso do FGTS no financiamento; DIRPF quando houver; documento de identificação; FC assinada; MO30844 assinado.
 *   COMERCIAL: pesquisa cadastral de quem é o dossiê comercial; proposta de conta; proposta de cartão.
 * Os nomes dos tipos são os da tela do SICTD (lidos em 10/12, processo 90 / modalidade 21). O arquivo de cada tipo vem do plano dos documentos do SIOPI (montarPlano),
 * que já sabe o que é cada arquivo da pasta e de quem é. */
import { prisma } from '../lib/prisma';
import { montarPlano, pessoasDosDocumentos, donoDoArquivo, juntarNoPdf, type ItemPlano, type Pessoa } from './siopi-documentos.service';

type Cf = Record<string, any>;
type Arq = { id: string; name: string; mimeType: string; size: number };
export type ItemSictd = { chave: string; categoria: string; nome: string; quem: string; arquivos: Arq[]; emissao: string | null; alertas: string[]; resultado?: string | null; erro?: string | null };
export type ConferenciaSictd = { at: string; itens: ItemSictd[]; faltando: string[]; alertas: string[]; propostaComercial: 'Sim' | 'Não'; fgts: boolean };

const CAT = { imovel: 'Dossiê do Imóvel', vendedor: 'Dossiê do Vendedor PF', proponente: 'Dossiê do Proponente', comercial: 'Dossiê Comercial do Proponente' } as const;
const T = {
  matricula: [CAT.imovel, 'Certidão de matrícula do imóvel'],
  vIdent: [CAT.vendedor, 'Documento de identificacao do Vendedor PF-Conjuge-Anuente'],
  vCasamento: [CAT.vendedor, 'Certidão de casamento Vendedor PF'],
  vNascimento: [CAT.vendedor, 'Certidão de Nascimento Vendedor PF'],
  vObito: [CAT.vendedor, 'Certidão de óbito do Vendedor PF'],
  vAnuencia: [CAT.vendedor, 'Declaração de consentimento e anuência dos descendentes/cônjuges'],
  vHerdeiros: [CAT.vendedor, 'Declaração do vendedor com informação dos herdeiros/cônjuges'],
  vPesquisa: [CAT.vendedor, 'Pesquisa Cadastral do Vendedor PF'],
  pIdent: [CAT.proponente, 'Documento de identificacao do Proponente-conjuge-coobrigado'],
  pFicha: [CAT.proponente, 'Ficha cadastro pessoa fisica do Proponente-conjuge-coobrigado'],
  pRenda: [CAT.proponente, 'Comprovante de Renda do Proponente-conjuge-coobrigado'],
  pIr: [CAT.proponente, 'DIRPF do Proponente/cônjuge/coobrigado'],
  pCasamento: [CAT.proponente, 'Certidão de Casamento do Proponente'],
  pResidencia: [CAT.proponente, 'Comprovante de residência proponente'],
  pDamp: [CAT.proponente, 'DAMP FGTS do Proponente-conjuge-coobrigado'],
  pMo30844: [CAT.proponente, 'MO30844 - Formulário Cliente Habitação do Proponente'],
  cPesqProp: [CAT.comercial, 'Pesquisa Cadastral do Proponente'],
  cPesqConj: [CAT.comercial, 'Pesquisa Cadastral do Cônjuge'],
  cContaProp: [CAT.comercial, 'Proposta de abertura de conta corrente/CROT do Proponente'],
  cContaConj: [CAT.comercial, 'Proposta de abertura de conta corrente/CROT do Cônjuge'],
  cCartaoProp: [CAT.comercial, 'Proposta de cartão de crédito do Proponente'],
  cCartaoConj: [CAT.comercial, 'Proposta de cartão de crédito do Cônjuge'],
} as const;
type Tipo = readonly [string, string];

const norm = (s: unknown) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
const ord = (d: string) => d.split('/').reverse().join('');
const curto = (nome: string) => { const x = String(nome).split(' '); return x.slice(0, /^(JOAO|JOSE|MARIA|ANA|LUIZ|LUIS|ROSA)$/.test(norm(x[0])) ? 2 : 1).join(' '); };
const PESQUISA = /^(PESQUISA CADASTRAL|SICOW|CONRES|CONSULTA CADASTRAL)/;
/** Validade da matrícula pro SICTD: emitida há até 30 dias. */
export const DIAS_MATRICULA = 30;

/** Proponente da proposta do SIOPI: a lista de participantes ("Proponente/Comprador", CPF mascarado) casada com os compradores do card pelo nome. Pura. */
export function proponenteDaProposta(st: Cf, compradores: { nome: string; cpf: string; debito?: unknown }[]): { nome: string; cpf: string } | null {
  const prop = ((st.participantes?.lista || []) as any[]).find((p) => /^Proponente/i.test(String(p?.papel || '')));
  const cs = compradores.filter((p) => String(p.cpf || '').replace(/\D/g, '').length === 11);
  const fim = (c: unknown) => String(c || '').replace(/\D/g, '').slice(-2);
  const q = (prop && cs.find((p) => norm(p.nome) === norm(prop.nome))) || (prop && cs.find((p) => fim(p.cpf) === fim(prop.cpf))) || cs.find((p) => p.debito) || cs[0] || null;
  return q ? { nome: String(q.nome), cpf: String(q.cpf).replace(/\D/g, '') } : null;
}

/** Os itens do plano do SIOPI nos tipos do SICTD + o que falta pela lista do Fabio. `pesquisas` = arquivos "PESQUISA CADASTRAL …" da pasta. Pura. */
export function planoSictd(itens: ItemPlano[], pessoas: Pessoa[], o: { proponenteCpf: string; casados: string[]; fgts: boolean; hoje: string; pesquisas: (Arq & { cpf: string })[] }): Omit<ConferenciaSictd, 'at' | 'fgts'> {
  const out = new Map<string, ItemSictd>(); const faltando: string[] = []; const alertas: string[] = [];
  const nomeDe = (cpf: string) => pessoas.find((p) => p.cpf === cpf)?.nome || '';
  const por = (t: Tipo, cpf: string, arqs: Arq[], emissao: string | null, al: string[] = []) => {
    const chave = `${t[0]}|${t[1]}`;
    const ja = out.get(chave) || { chave: norm(t[1]).toLowerCase().replace(/ /g, '-').slice(0, 60), categoria: t[0], nome: t[1], quem: '', arquivos: [], emissao: null, alertas: [] };
    for (const a of arqs) if (!ja.arquivos.some((x) => x.id === a.id)) ja.arquivos.push(a);
    const q = cpf ? curto(nomeDe(cpf)) : '';
    if (q && !ja.quem.split(' e ').includes(q)) ja.quem = ja.quem ? `${ja.quem} e ${q}` : q;
    if (emissao && (!ja.emissao || ord(emissao) > ord(ja.emissao))) ja.emissao = emissao;
    for (const a of al) if (!ja.alertas.includes(a)) ja.alertas.push(a);
    out.set(chave, ja);
  };
  const tem = (t: Tipo) => out.has(`${t[0]}|${t[1]}`);
  const conj = (cpf: string) => cpf !== o.proponenteCpf;
  const compradores = pessoas.filter((p) => p.papel === 'COMPRADOR'); const vendedores = pessoas.filter((p) => p.papel === 'VENDEDOR');
  const contas = new Set<string>(); let matricula: { it: ItemPlano } | null = null;
  for (const it of itens) {
    const g = it.grupo; const e = it.emissao;
    if (it.papel === 'COMPRADOR') {
      if (g === 'identidade') por(T.pIdent, it.cpf, it.arquivos, e, it.alertas);
      else if (g === 'ficha') por(T.pFicha, it.cpf, it.arquivos, e);
      else if (g === 'renda') por(T.pRenda, it.cpf, it.arquivos, e, it.alertas);
      else if (g === 'ir') por(T.pIr, it.cpf, it.arquivos, e);
      else if (g === 'estado civil' && it.tipo !== '57') por(T.pCasamento, it.cpf, it.arquivos, e);
      else if (g === 'residência') por(T.pResidencia, it.cpf, it.arquivos, e, it.alertas);
      else if (g === 'fgts' && it.tipo === '10700' && o.fgts) por(T.pDamp, it.cpf, it.arquivos, e);
      else if (g === 'conta') { por(conj(it.cpf) ? T.cContaConj : T.cContaProp, it.cpf, it.arquivos, e); contas.add(it.cpf); }
      else if (g === 'cartão') { por(conj(it.cpf) ? T.cCartaoConj : T.cCartaoProp, it.cpf, it.arquivos, e); contas.add(it.cpf); }
    } else if (it.papel === 'VENDEDOR') {
      if (g === 'identidade') por(T.vIdent, it.cpf, it.arquivos, e, it.alertas);
      else if (g === 'estado civil' || g === 'pacto') for (const a of it.arquivos) por(/OBITO/.test(norm(a.name)) ? T.vObito : /NASCIMENTO|AVERBACAO/.test(norm(a.name)) ? T.vNascimento : T.vCasamento, it.cpf, [a], e);
      else if (g === 'descendentes') por(T.vAnuencia, it.cpf, it.arquivos, e);
      else if (g === 'herdeiros') por(T.vHerdeiros, it.cpf, it.arquivos, e);
    } else if (g === 'mo30844') por(T.pMo30844, '', it.arquivos, e);
    else if ((g === 'matrícula' || g === 'certidão de ônus') && (!matricula || ord(it.emissao || '00/00/0000') > ord(matricula.it.emissao || '00/00/0000'))) matricula = { it };
  }
  // Imóvel: a matrícula mais nova, válida por 30 dias.
  if (!matricula) faltando.push('IMÓVEL: certidão de matrícula do imóvel');
  else {
    por(T.matricula, '', matricula.it.arquivos, matricula.it.emissao);
    const em = matricula.it.emissao;
    const dias = em ? Math.floor((Date.parse(ord(o.hoje).replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3')) - Date.parse(ord(em).replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3'))) / 86400000) : null;
    if (dias === null) faltando.push('IMÓVEL: certidão de matrícula válida (não achei a data de emissão da que está na pasta — confira)');
    else if (dias > DIAS_MATRICULA) faltando.push(`IMÓVEL: certidão de matrícula válida (a da pasta é de ${em}, ${dias} dias; vale ${DIAS_MATRICULA})`);
  }
  // Vendedores: identidade, certidão (nascimento/casamento/óbito) e pesquisa cadastral de cada um.
  for (const v of vendedores) {
    if (!itens.some((i) => i.cpf === v.cpf && i.grupo === 'identidade')) faltando.push(`VENDEDOR: documento de identificação de ${v.nome}`);
    if (!itens.some((i) => i.cpf === v.cpf && (i.grupo === 'estado civil'))) faltando.push(`VENDEDOR: certidão de nascimento, casamento ou óbito de ${v.nome}`);
    const pq = o.pesquisas.filter((a) => a.cpf === v.cpf);
    if (pq.length) por(T.vPesquisa, v.cpf, pq, null); else faltando.push(`VENDEDOR: pesquisa cadastral de ${v.nome}`);
  }
  // Proponente (compradores): identidade, FC assinada, renda, residência, casamento se casado, MO30844 assinado, DAMP só com FGTS; DIRPF quando houver.
  for (const c of compradores) {
    if (!itens.some((i) => i.cpf === c.cpf && i.grupo === 'identidade')) faltando.push(`PROPONENTE: documento de identificação de ${c.nome}`);
    if (!itens.some((i) => i.cpf === c.cpf && i.grupo === 'ficha')) faltando.push(`PROPONENTE: ficha cadastral (FC) assinada de ${c.nome}`);
    const renda = itens.filter((i) => i.cpf === c.cpf && i.grupo === 'renda');
    if (!renda.length && !itens.some((i) => i.cpf === c.cpf && i.grupo === 'ir')) alertas.push(`sem comprovante de renda de ${c.nome} na pasta (só falta se ${curto(c.nome)} compõe renda)`);
    const cc = renda.flatMap((i) => i.arquivos).filter((a) => /^(CONTRACHEQUE|HOLERITE)/.test(norm(a.name)));
    if (cc.length && cc.length < 3) alertas.push(`${cc.length} arquivo(s) de contracheque de ${c.nome}: confira se são os 3 últimos meses`);
    if (o.casados.includes(c.cpf) && !itens.some((i) => i.cpf === c.cpf && i.grupo === 'estado civil' && i.tipo !== '57')) faltando.push(`PROPONENTE: certidão de casamento de ${c.nome} (casado)`);
  }
  if (!itens.some((i) => i.papel === 'COMPRADOR' && i.grupo === 'residência')) faltando.push('PROPONENTE: comprovante de residência');
  if (!itens.some((i) => i.grupo === 'mo30844')) faltando.push('PROPONENTE: MO30844 assinado');
  if (o.fgts && !tem(T.pDamp)) faltando.push('PROPONENTE: DAMP FGTS preenchido (a compra usa FGTS)');
  // Comercial: quem tem proposta de conta/cartão assinada → a pesquisa cadastral dele.
  for (const cpf of contas) {
    const pq = o.pesquisas.filter((a) => a.cpf === cpf);
    if (pq.length) por(conj(cpf) ? T.cPesqConj : T.cPesqProp, cpf, pq, null); else faltando.push(`COMERCIAL: pesquisa cadastral de ${nomeDe(cpf)} (dono da conta/cartão)`);
  }
  for (const cpf of contas) {
    if (!itens.some((i) => i.cpf === cpf && i.grupo === 'conta')) faltando.push(`COMERCIAL: proposta de conta assinada de ${nomeDe(cpf)}`);
    if (!itens.some((i) => i.cpf === cpf && i.grupo === 'cartão')) faltando.push(`COMERCIAL: proposta de cartão assinada de ${nomeDe(cpf)}`);
  }
  const ordem = [CAT.imovel, CAT.vendedor, CAT.proponente, CAT.comercial] as string[];
  const lista = [...out.values()].sort((a, b) => ordem.indexOf(a.categoria) - ordem.indexOf(b.categoria));
  return { itens: lista, faltando, alertas, propostaComercial: contas.size ? 'Sim' : 'Não' };
}

/** Texto da nota: por categoria, tipo → arquivos (de quem); depois o que falta. Pura. */
export function textoSictd(c: Omit<ConferenciaSictd, 'at'>): string {
  const cats = [...new Set(c.itens.map((i) => i.categoria))];
  const blocos = cats.map((k) => `${k.toUpperCase()}\n${c.itens.filter((i) => i.categoria === k).map((i) => `• ${i.nome}${i.quem ? ` (${i.quem})` : ''}: ${i.arquivos.map((a) => a.name).join(', ')}${i.alertas.length ? ` ⚠️ ${i.alertas.join('; ')}` : ''}`).join('\n')}`);
  return `${c.faltando.length ? `❌ FALTA (${c.faltando.length}):\n${c.faltando.map((f) => `• ${f}`).join('\n')}` : '✅ Tem tudo da lista do Fabio.'}${c.alertas.length ? `\n\n⚠️ Conferir:\n${c.alertas.map((a) => `• ${a}`).join('\n')}` : ''}\n\nDossiê Comercial: ${c.propostaComercial}${c.fgts ? ' · FGTS na compra (DAMP)' : ''}.\n\n📤 VAI NO SICTD (um tipo por vez):\n${blocos.join('\n\n') || '—'}`;
}

/** Confere a pasta do Drive do card pela lista do Fabio e grava em `_siopiProposta.sictdDocs` (+ nota). Erro em texto. */
export async function conferirSictd(accountId: string, leadId: string, por: string): Promise<ConferenciaSictd | string> {
  const l = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { customFields: true } });
  if (!l) return 'Lead não encontrado';
  const cf = (l.customFields || {}) as Cf; const st = (cf._siopiProposta || {}) as Cf;
  if (!cf.link_pasta_drive) return 'O card não tem a pasta do Drive';
  const pessoas = pessoasDosDocumentos(cf);
  const compradores = pessoas.filter((p) => p.papel === 'COMPRADOR');
  const prop = proponenteDaProposta(st, ((st.dadosParticipantes?.dados?.pessoas || []) as any[]).filter((p) => p.papel === 'COMPRADOR').length ? (st.dadosParticipantes.dados.pessoas as any[]).filter((p) => p.papel === 'COMPRADOR') : compradores);
  if (!prop) return 'Sem o proponente da proposta';
  const cc = require('./caixa-cadastro.service') as typeof import('./caixa-cadastro.service');
  const casados = cc.participantesDa(cf).filter((p: any) => /casad|uni[aã]o/i.test(String(p.estadoCivil || ''))).map((p: any) => String(p.cpf || '').replace(/\D/g, ''));
  const fgts = String(st.valores?.dados?.fgts || '') === 'S';
  const plano = await montarPlano(accountId, cf, st.documentos?.emissoes || {}, ['conta', 'cartão', 'matrícula', 'certidão de ônus', ...(fgts ? ['fgts'] : [])]);
  // Pesquisa cadastral: não tem regra no plano do SIOPI — acha pelo nome do arquivo ("PESQUISA CADASTRAL ROSA MARY.pdf") e o dono pelo nome.
  const { extractFolderId } = await import('./google.service');
  const { listar } = await import('./drive-de-fora.service');
  const arqs = await listar(accountId, extractFolderId(String(cf.link_pasta_drive || '')) as string);
  const pesquisas = arqs.filter((a) => PESQUISA.test(norm(a.name)) && !/ANTIGO/.test(norm(a.path))).map((a) => ({ a, dono: donoDoArquivo(a.name, pessoas) })).filter((x) => x.dono).map(({ a, dono }) => ({ id: a.id, name: a.name, mimeType: a.mimeType, size: a.size, cpf: dono!.cpf }));
  const hoje = new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  const r = planoSictd(plano.itens, pessoas, { proponenteCpf: prop.cpf, casados, fgts, hoje, pesquisas });
  const conf: ConferenciaSictd = { at: new Date().toISOString(), ...r, fgts };
  await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = jsonb_set(COALESCE("customFields", '{}'::jsonb), '{_siopiProposta,sictdDocs}', ${JSON.stringify(conf)}::jsonb, true) WHERE id = ${leadId}`;
  await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `🏠 SICTD — conferência dos documentos no Drive (${por}):\n${textoSictd(conf)}` } }).catch(() => {});
  return conf;
}

/** Arquivo de um tipo do SICTD pra extensão subir (vários = um PDF só, na ordem da pasta). Só o que está na última conferência do card. */
export async function arquivoSictd(accountId: string, leadId: string, chave: string): Promise<{ nome: string; mimeType: string; base64: string } | null> {
  const l = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { customFields: true } });
  const it = ((((l?.customFields || {}) as Cf)._siopiProposta?.sictdDocs?.itens || []) as ItemSictd[]).find((x) => x.chave === chave);
  if (!it?.arquivos?.length) return null;
  const google = await import('./google.service');
  const nome = norm(`${it.nome.slice(0, 50)} ${it.quem}`).slice(0, 90);
  const bufs: { b: Buffer; m: string }[] = [];
  for (const f of it.arquivos) bufs.push({ b: await google.downloadDriveFile(accountId, f.id, f.mimeType), m: f.mimeType });
  if (bufs.length === 1 && bufs[0].m === 'application/pdf') return { nome: `${nome}.pdf`, mimeType: 'application/pdf', base64: bufs[0].b.toString('base64') };
  const { PDFDocument } = await import('pdf-lib');
  const out = await PDFDocument.create();
  for (const { b, m } of bufs) await juntarNoPdf(out, b, m);
  return { nome: `${nome}.pdf`, mimeType: 'application/pdf', base64: Buffer.from(await out.save()).toString('base64') };
}
