import { prisma } from '../lib/prisma';
import { logActivity } from './activity.service';
import type { ItemPlano } from './siopi-documentos.service';

/* ── PROPOSTA no SIOPI (contratação da CAIXA, Fabio 16/11: "VAMOS USAR O SISTEMA SIOPI PARA CONTRATACAO DO CREDITO APOS VISTORIA APROVADA"; 18/11, Fernanda:
 * "vamos abrir"). A extensão "SIOPI (A&F)" faz o portal (o CRM nunca digita CPF): passo "abrir" = Nova Proposta Individual PF → CPF do proponente → Próximo Passo →
 * a tela que a CAIXA abrir volta pro card (anotação + `_siopiProposta.ultimaTela`). As etapas seguintes são mapeadas com a equipe antes de virar automático.
 * Proponente = tomador da Avaliação de Risco (maior renda — `participantesDaAvaliacao`), os outros participantes com renda como reserva.
 * Estado: `_siopiProposta` = { status: FILA | RODANDO | TELA | ERRO, passo, pedidoEm, por, tentativas, inicio, fim, cpfs, ultimaTela, telas: [{ at, titulo, etapa }] }. */

type Cf = Record<string, any>;
const LEASE_MS = 10 * 60_000;
/** O passo do SICTD com os documentos sobe um PDF por tipo e salva o dossiê: pode passar de 10 min — não entrega de novo no meio. */
const leaseDe = (st: Cf) => (st.passo === 'sictdDocs' ? 45 * 60_000 : LEASE_MS);
/** Etapas de um passo só (08/12): situação (só leitura), dados adicionais do imóvel, checklist e avaliação da operação; 09/12: dados de cada participante. */
const ETAPAS_SIMPLES = ['situacao', 'dadosAdicionais', 'checklist', 'avaliacao', 'dadosParticipantes', 'financiamentosAtivos', 'pesquisaCadastral', 'pesquisaManual', 'validacaoProposta', 'reservaOrcamentaria', 'convenio', 'encaminhamento', 'sictd', 'sictdDocs', 'atualizarAvaliacao', 'atualizarCadastro', 'subsidios'];

async function salvarP(leadId: string, mut: (c: Cf) => void): Promise<Cf> {
  const l = await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true } });
  const c: Cf = { ...(((l?.customFields || {}) as Cf)._siopiProposta || {}) };
  mut(c);
  await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = jsonb_set(COALESCE("customFields", '{}'::jsonb), '{_siopiProposta}', ${JSON.stringify(c)}::jsonb, true) WHERE id = ${leadId}`;
  return c;
}
const note = (leadId: string, content: string) => prisma.note.create({ data: { leadId, type: 'COMMENT', content } }).catch(() => {});

/** Avaliação de Risco do Caixa Aqui "Aprovada e Propagada" = o SIOPI já criou a proposta; "Aprovada e Não Propagada" = não criou, precisa da Nova Proposta
 *  (Fabio 18/11: "se a proposta no caixa aqui foi aprovada e propagada, a proposta no SIOPI foi criada, se foi aprovada e não propagada quer dizer que não criou").
 *  null = o texto do resultado não diz. Pura. */
export function avaliacaoPropagada(cf: Cf): boolean | null {
  if (typeof cf._caixaResultado?.propagada === 'boolean') return cf._caixaResultado.propagada; // gravado na aprovação, do texto original
  const t = String(cf._caixaResultado?.ultimaTela || cf._caixaResultado?.texto || '');
  if (/aprovad[ao]\s+e\s+n[ãa]o\s+propagad/i.test(t)) return false;
  if (/aprovad[ao]\s+e\s+propagad/i.test(t)) return true;
  return null;
}

/** Assinatura no último dia útil em até 10 dias (limite do SIOPI). */
export function assinaturaAte10(): string {
  const x = new Date(Date.now() + 10 * 86400_000);
  const dow = () => new Date(x.toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' })).getDay();
  while ([0, 6].includes(dow())) x.setTime(x.getTime() - 86400_000);
  return x.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
}
/** Assinatura: último dia útil em até 10 dias, mas nunca depois da data limite que o SIOPI informou pra proposta ("A data limite para assinar a proposta é
 *  17/12/2026" — Fabio 09/12: "a extensão deve ajustar para a data que o SIOPI sugeriu"); limite no fim de semana → o dia útil anterior. Pura (fora o relógio). */
export function assinaturaDaProposta(limite?: string): string {
  const ag = assinaturaAte10();
  const m = String(limite || '').match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!m) return ag;
  const k = (x: string) => x.split('/').reverse().join('');
  if (k(ag) <= k(String(limite))) return ag;
  const x = new Date(Date.UTC(+m[3], +m[2] - 1, +m[1]));
  while ([0, 6].includes(x.getUTCDay())) x.setUTCDate(x.getUTCDate() - 1);
  return x.toLocaleDateString('pt-BR', { timeZone: 'UTC' });
}
/** A menor data limite de assinatura que o SIOPI mostrou: a da Validação da Proposta ("A data limite para assinar a proposta é 17/12/2026") e o
 *  "Limite do Agendamento da Assinatura" da Situação (03/01/2027 na Fernanda — a da validação é a que barra). Pura. */
/** Itens impeditivos da Validação da Proposta (legenda do SIOPI: ico-erro-x = "Item de verificação não validado e é impeditivo"), sem a legenda, o aviso geral e o
 *  "parecer de conformidade" (é o próprio link de encaminhar). */
export function impeditivosDaValidacao(r: any): string[] {
  return ((r?.icones || []) as any[]).filter((i) => /ico-erro-x/i.test(String(i?.img || '')) && !/^Item de verifica|H[áa] valida[çc][õo]es impeditivas|parecer de conformidade/i.test(String(i?.texto || ''))).map((i) => String(i.texto).slice(0, 200));
}

export function limiteDaAssinatura(st: Cf): string | undefined {
  const ds: string[] = [];
  const m = JSON.stringify(st.validacaoProposta?.resultado || '').match(/data limite para assinar a proposta [ée]\s*(\d{2}\/\d{2}\/\d{4})/i);
  if (m) ds.push(m[1]);
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(String(st.situacao?.resultado?.limite || ''))) ds.push(String(st.situacao.resultado.limite));
  const k = (x: string) => x.split('/').reverse().join('');
  return ds.sort((a, b) => k(a).localeCompare(k(b)))[0];
}
/** dd/mm/aaaa + 30 dias (1º encargo, Fabio 18/11). Pura. */
export function mais30(data: string): string {
  const [d, m, a] = data.split('/').map(Number);
  return new Date(Date.UTC(a, m - 1, d + 30)).toLocaleDateString('pt-BR', { timeZone: 'UTC' });
}

/** Proposta mais recente = maior nº sequencial ("0007.3444.0000525-4" > "…0000520-3"). Pura. */
export function maisRecente(nums: string[]): string | null {
  const seq = (n: string) => Number((String(n).match(/\.(\d{7})-\d$/) || [])[1] || 0);
  return nums.filter(Boolean).sort((a, b) => seq(b) - seq(a))[0] || null;
}

/** CPFs pra abrir a proposta: tomador da avaliação primeiro, depois os outros com renda. Pura. */
export function cpfsDaProposta(cf: Cf): string[] {
  const cc = require('./caixa-cadastro.service') as typeof import('./caixa-cadastro.service');
  const ps = cc.participantesDa(cf);
  const q = cc.participantesDaAvaliacao(ps);
  return [q.tomador, ...q.incluir, ...ps].filter(Boolean).map((p: any) => String(p.cpf || '').replace(/\D/g, '')).filter((c, i, a) => c.length === 11 && a.indexOf(c) === i);
}

/** Casamento na vigência da Lei 6515/77 (publicada em 27/12/1977) — a pergunta do SIOPI no regime de bens. Sem data = 'S'. Pura. */
export function lei6515(dataCasamento: unknown): 'S' | 'N' {
  const m = String(dataCasamento || '').match(/(\d{2})\/(\d{2})\/(\d{4})/);
  if (!m) return 'S';
  return Number(`${m[3]}${m[2]}${m[1]}`) >= 19771227 ? 'S' : 'N';
}

/** Vendedores (`_caixaVendedores`) pra etapa Participantes: na ordem da ficha, com o cônjuge (o 2º do casal é vinculado ao 1º no SIOPI). Pura. */
export function pessoasDaProposta(cf: Cf, ordens?: number[]): { ordem: number; cpf: string; nome: string; conjugeCpf: string | null; conjugeNome: string | null; lei6515: 'S' | 'N' }[] {
  const { vendedoresDaFicha } = require('./caixa-vendedores.service') as typeof import('./caixa-vendedores.service');
  return vendedoresDaFicha(cf).filter((p: any) => String(p.cpf || '').replace(/\D/g, '').length === 11 && (!ordens?.length || ordens.includes(Number(p.ordem))))
    .sort((a: any, b: any) => Number(a.ordem) - Number(b.ordem))
    .map((p: any) => ({ ordem: Number(p.ordem), cpf: String(p.cpf).replace(/\D/g, ''), nome: String(p.nome || ''), conjugeCpf: String(p.conjuge?.cpf || '').replace(/\D/g, '') || null, conjugeNome: p.conjuge?.nome || null, lei6515: lei6515(p.dataCasamento) }));
}

/** A equipe pede a proposta no SIOPI (passo "abrir"). `nova` = Nova Proposta mesmo com outra já no SIOPI (Fabio 11/12: "sempre que mudar o indexador ou sistema de
 *  amortização, precisa criar uma nova" — a proposta fica presa à amortização/indexador da avaliação com que nasceu). Erro em texto. */
export async function pedirPropostaSiopi(accountId: string, leadId: string, por: string, userId: string | null = null, nova = false, criar = false, item = ''): Promise<string | null> {
  const l = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { name: true, customFields: true } });
  if (!l) return 'Lead não encontrado';
  const cf = (l.customFields || {}) as Cf;
  if (cf._fhChosen?.bank !== 'CAIXA' && !/caixa/i.test(String(cf.instituicao || ''))) return 'O card não está seguindo pela CAIXA';
  const st = cf._siopiProposta || {};
  if (st.status === 'RODANDO' && st.inicio && Date.now() - Date.parse(st.inicio) < leaseDe(st)) return 'A extensão já está com a proposta deste card';
  const cpfs = cpfsDaProposta(cf);
  if (!cpfs.length) return 'Sem CPF dos participantes (ficha de cadastro/card)';
  await salvarP(leadId, (x) => { x.status = 'FILA'; x.passo = 'abrir'; x.pedidoEm = new Date().toISOString(); x.por = por; x.tentativas = 0; x.cpfs = cpfs.length; delete x.inicio; if (nova) { x.nova = true; x.novaCriar = criar; x.novaItem = String(item || '').replace(/\D/g, '') || null; } else { delete x.nova; delete x.novaCriar; delete x.novaItem; } });
  await note(leadId, `🏠 SIOPI — ${nova ? `proposta NOVA na fila (${por}; mudou a amortização/indexador da avaliação${cf.num_proposta ? ` — SICAQ ${cf.num_proposta}` : ''}${st.escolhida ? `; a ${st.escolhida} fica como está` : ''}): a extensão NÃO procura a existente, ` : `proposta da contratação na fila (${por}): a extensão `}abre a "Nova Proposta Individual PF" com o CPF do tomador da avaliação, clica em "Próximo Passo" e ${nova ? `escolhe "com base na Avaliação de Risco (PF2)", o item de produto ${item ? item : 'CCSBPE SFH - TR - Aquisição de Imóvel'} e a agência da PF2${criar ? ' e CRIA a proposta (Próximo)' : ' — sem criar'}` : 'traz a tela pra cá. Nada além disso é preenchido'}.`);
  logActivity({ accountId, userId, userName: por, action: 'lead_edited', leadId, leadName: l.name, summary: 'pediu a proposta no SIOPI (contratação CAIXA)' } as any);
  return null;
}

/** Próximo trabalho de proposta pra extensão (depois de vistoria e simulação). */
export async function proximaPropostaSiopi(accountId: string): Promise<any | null> {
  const ids = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM "Lead" WHERE "accountId" = ${accountId} AND archived = false AND status = 'OPEN'
      AND "customFields"->'_siopiProposta'->>'status' IN ('FILA', 'RODANDO')
    ORDER BY "customFields"->'_siopiProposta'->>'pedidoEm' ASC LIMIT 5`;
  for (const { id } of ids) {
    const l = await prisma.lead.findUnique({ where: { id }, select: { name: true, customFields: true } });
    const cf = (l?.customFields || {}) as Cf;
    const st = cf._siopiProposta || {};
    if (st.status === 'RODANDO' && st.inicio && Date.now() - Date.parse(st.inicio) < leaseDe(st)) return null; // um por vez
    // 14/12 (Windson): o SICTD salvou e foi direto pra Pendências sem o pop-up "salvo com sucesso"; a extensão ficou esperando e, vencida a reserva, a fila
    // entregaria o sictdDocs de novo — um 2º dossiê. Passo do SICTD que GRAVA nunca volta sozinho: para e pede pra conferir as Pendências (Fabio: "Sim, corrige").
    if (st.status === 'RODANDO' && ['sictd', 'sictdDocs'].includes(st.passo) && (st[st.passo] || {}).salvar === true) {
      await salvarP(id, (x) => { x.status = 'ERRO'; x.fim = new Date().toISOString(); x.erro = 'a extensão não respondeu — confira nas Pendências do SICTD se o dossiê foi salvo antes de pedir de novo'; });
      await note(id, `⚠️ SICTD — a extensão não respondeu ao ${st.passo === 'sictdDocs' ? 'anexar e salvar o dossiê' : 'criar o dossiê'} e o CRM NÃO repete sozinho (criaria outro dossiê). Confira em Pendências do SICTD (CPF do proponente): se o dossiê está lá "Em Captura", está salvo; se não, peça de novo.`);
      continue;
    }
    if (st.status === 'RODANDO' && (st.tentativas || 0) >= 3) {
      await salvarP(id, (x) => { x.status = 'ERRO'; x.fim = new Date().toISOString(); x.erro = 'a extensão largou 3 vezes'; });
      await note(id, '⚠️ SIOPI — proposta: a extensão largou a Nova Proposta 3 vezes. Confira o SIOPI e peça de novo.');
      continue;
    }
    if (st.passo === 'complementar') {
      if (!st.escolhida || !st.complementar) { await salvarP(id, (x) => { x.status = 'ERRO'; x.erro = 'sem a proposta escolhida ou os dados do Complementar Dados'; x.fim = new Date().toISOString(); }); continue; }
      await salvarP(id, (x) => { x.status = 'RODANDO'; x.inicio = new Date().toISOString(); x.tentativas = (x.tentativas || 0) + 1; });
      return { tipo: 'proposta', passo: 'complementar', leadId: id, leadName: l!.name, numero: st.escolhida, dados: st.complementar.dados, salvar: st.complementar.salvar === true, alterarEtapa: st.complementar.salvar === true && st.complementar.alterarEtapa === true, obsEtapa: 'Ajuste do Complementar Dados da proposta' };
    }
    if (st.passo === 'valores') {
      if (!st.escolhida || !st.valores?.dados) { await salvarP(id, (x) => { x.status = 'ERRO'; x.erro = 'sem a proposta escolhida ou os valores'; x.fim = new Date().toISOString(); }); continue; }
      await salvarP(id, (x) => { x.status = 'RODANDO'; x.inicio = new Date().toISOString(); x.tentativas = (x.tentativas || 0) + 1; });
      return { tipo: 'proposta', passo: 'valores', leadId: id, leadName: l!.name, numero: st.escolhida, dados: st.valores.dados, salvar: st.valores.salvar === true };
    }
    if (st.passo === 'participantes') {
      const pessoas = pessoasDaProposta(cf, st.participantes?.ordens);
      if (!st.escolhida || !pessoas.length) { await salvarP(id, (x) => { x.status = 'ERRO'; x.erro = 'sem a proposta escolhida ou os vendedores com CPF'; x.fim = new Date().toISOString(); }); continue; }
      await salvarP(id, (x) => { x.status = 'RODANDO'; x.inicio = new Date().toISOString(); x.tentativas = (x.tentativas || 0) + 1; });
      return { tipo: 'proposta', passo: 'participantes', leadId: id, leadName: l!.name, numero: st.participantes?.numero || st.escolhida, pessoas, papel: 'Vendedor', salvar: st.participantes?.salvar === true, alterarEtapa: st.participantes?.alterarEtapa === true, obsEtapa: 'Inclusão dos vendedores do imóvel na proposta' };
    }
    if (ETAPAS_SIMPLES.includes(st.passo)) {
      if (!st.escolhida) { await salvarP(id, (x) => { x.status = 'ERRO'; x.erro = 'sem a proposta escolhida'; x.fim = new Date().toISOString(); }); continue; }
      const e = st[st.passo] || {};
      await salvarP(id, (x) => { x.status = 'RODANDO'; x.inicio = new Date().toISOString(); x.tentativas = (x.tentativas || 0) + 1; });
      return { tipo: 'proposta', passo: st.passo, leadId: id, leadName: l!.name, numero: st.escolhida, salvar: e.salvar === true, alterarEtapa: e.alterarEtapa === true, obsEtapa: st.passo === 'convenio' ? 'Ajuste do convênio da proposta' : st.passo === 'dadosParticipantes' ? 'Ajuste dos dados dos participantes (conta do beneficiário do crédito)' : 'Dados adicionais do imóvel e nova data de assinatura', respostas: e.respostas || [], dados: e.dados || null, ...(String(st.passo).startsWith('sictd') ? { itens: e.itens || [] } : {}) };
    }
    if (st.passo === 'documentos') {
      const dc = st.documentos || {};
      const itens = ((dc.plano || []) as ItemPlano[]).filter((i) => !['SALVO', 'JA_TINHA'].includes(String(i.resultado || '')));
      if (!st.escolhida || !itens.length) { await salvarP(id, (x) => { x.status = 'ERRO'; x.erro = 'sem a proposta escolhida ou sem documento pra incluir'; x.fim = new Date().toISOString(); }); continue; }
      await salvarP(id, (x) => { x.status = 'RODANDO'; x.inicio = new Date().toISOString(); x.tentativas = (x.tentativas || 0) + 1; });
      return { tipo: 'proposta', passo: 'documentos', leadId: id, leadName: l!.name, numero: st.escolhida, salvar: dc.salvar === true, autenticidade: dc.salvar === true ? dc.autenticidade : '', itens: itens.map((i) => ({ chave: i.chave, cpf: i.cpf, operacao: i.papel === 'OPERACAO', categoria: i.categoria, tipo: i.tipo, noTipo: i.noTipo, emissao: i.emissao || '', arquivo: `${i.noTipo} de ${i.pessoa.split(' ')[0]}` })) };
    }
    if (st.passo === 'imovel') {
      const cod = String(st.imovel?.codigo || cf._vistoriaCaixa?.codigoImovel || '').replace(/\D/g, '');
      if (!st.escolhida || !cod) { await salvarP(id, (x) => { x.status = 'ERRO'; x.erro = 'sem a proposta escolhida ou o código do imóvel no SIOPI'; x.fim = new Date().toISOString(); }); continue; }
      await salvarP(id, (x) => { x.status = 'RODANDO'; x.inicio = new Date().toISOString(); x.tentativas = (x.tentativas || 0) + 1; });
      return { tipo: 'proposta', passo: 'imovel', leadId: id, leadName: l!.name, numero: st.escolhida, codigoImovel: cod, salvar: st.imovel?.salvar === true, ...(st.imovel?.cadastro ? { cadastro: st.imovel.cadastro } : {}) };
    }
    const cpfs = cpfsDaProposta(cf);
    if (!cpfs.length) { await salvarP(id, (x) => { x.status = 'ERRO'; x.erro = 'sem CPF'; x.fim = new Date().toISOString(); }); continue; }
    await salvarP(id, (x) => { x.status = 'RODANDO'; x.inicio = new Date().toISOString(); x.tentativas = (x.tentativas || 0) + 1; });
    // A extensão procura a proposta pelo CPF ANTES de criar (Fabio 18/11: "primeiro precisa ver se o Caixa Aqui criou a proposta automaticamente"); propagada e não achada = para.
    return { tipo: 'proposta', passo: st.passo || 'abrir', leadId: id, leadName: l!.name, cpfs, propagada: avaliacaoPropagada(cf) === true, siric: cf.num_proposta || cf._fhChosen?.proposta || null, ...(st.nova === true && (st.passo || 'abrir') === 'abrir' ? { nova: true, criar: st.novaCriar === true, item: st.novaItem || '', agendamento: assinaturaDaProposta(), anteriores: [...new Set([st.escolhida, ...((st.propostas || []) as any[]).map((p) => p?.numero)].filter(Boolean))] } : {}) };
  }
  return null;
}

/** Retorno da extensão: a tela que abriu (ou o erro). Sessão do SIOPI caída → volta pra fila. */
export async function reportPropostaSiopi(accountId: string, leadId: string, b: { etapa?: string; erro?: string; tela?: any; cpfUsado?: number; passo?: string; versao?: string; propostas?: { numero?: string; linha?: string }[] }): Promise<void> {
  const l = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { name: true } });
  if (!l) return;
  const etapa = String(b.etapa || 'ERRO');
  const tela = b.tela && typeof b.tela === 'object' ? {
    titulo: String(b.tela.titulo || '').slice(0, 200), texto: String(b.tela.texto || '').slice(0, 8000), erro: String(b.tela.erro || '').slice(0, 500),
    campos: Array.isArray(b.tela.campos) ? b.tela.campos.slice(0, 150) : [], botoes: Array.isArray(b.tela.botoes) ? b.tela.botoes.slice(0, 80) : [],
  } : null;
  if (etapa === 'AGUARDANDO_LOGIN') {
    await salvarP(leadId, (x) => { x.status = 'FILA'; x.ultimoErro = b.erro || 'SIOPI sem login'; delete x.inicio; });
    return;
  }
  if (b.passo === 'documentos' || ETAPAS_SIMPLES.includes(String(b.passo))) { await reportEtapa0812(accountId, leadId, l.name, etapa, b, tela); return; }
  await salvarP(leadId, (x) => {
    x.status = ['TELA', 'CRIADA', 'NOVA_PREENCHIDA', 'JA_EXISTE', 'NAO_ACHOU', 'COMPLEMENTADO', 'PREENCHIDO', 'IMOVEL_VINCULADO', 'IMOVEL_ACHADO', 'IMOVEL_CADASTRADO', 'IMOVEL_CADASTRO_PREENCHIDO', 'VALORES_SALVOS', 'VALORES_PREENCHIDOS', 'PARTICIPANTES_INCLUIDOS', 'PARTICIPANTE_PREENCHIDO'].includes(etapa) ? etapa : 'ERRO';
    if (b.passo === 'participantes') {
      const bb = b as any;
      x.participantes = { ...(x.participantes || {}), resultado: etapa, feitos: bb.feitos || [], jaEstavam: bb.jaEstavam || [], lista: bb.lista || [], avisos: bb.avisos || [], precisaEtapa: !!bb.precisaEtapa, etapaAtual: bb.etapaAtual || null, at: new Date().toISOString(), ...(bb.etapaAlterada ? { etapaAlterada: bb.etapaAlterada } : {}) };
      // A proposta volta pra "Negociada" quando os Valores da Operação são salvos de novo (a inclusão foi em "Em Negociação").
      if (etapa === 'PARTICIPANTES_INCLUIDOS' && x.valores?.dados) { x.status = 'FILA'; x.passo = 'valores'; x.pedidoEm = new Date().toISOString(); x.tentativas = 0; x.valores = { ...x.valores, salvar: true }; delete x.inicio; }
    }
    if (b.passo === 'valores') x.valores = { ...(x.valores || {}), resultado: etapa, feito: (b as any).feito || null, calculo: (b as any).calculo || null, semAvaliacao: !!(b as any).semAvaliacao, avisos: (b as any).avisos || [], at: new Date().toISOString() };
    // Fabio 09/12: "sempre que mexer em algum campo: recalcular os Valores da Operação e validar o checklist" → Valores salvos = checklist validado em seguida.
    if (b.passo === 'valores' && etapa === 'VALORES_SALVOS') { x.status = 'FILA'; x.passo = 'checklist'; x.pedidoEm = new Date().toISOString(); x.tentativas = 0; x.checklist = { salvar: true, pedidoEm: new Date().toISOString(), por: 'CRM (depois dos Valores)' }; delete x.inicio; }
    if (b.passo === 'imovel' && x.imovel?.cadastro) { x.imovel = { ...(x.imovel || {}), cadastroResultado: etapa, cadastroFeito: (b as any).feito || null, cadastroAvisos: (b as any).avisos || [], cadastroAt: new Date().toISOString() }; if (etapa === 'IMOVEL_CADASTRADO') { const depois = !!x.valores?.dados; delete x.imovel.cadastro; if (depois) { x.status = 'FILA'; x.passo = 'valores'; x.pedidoEm = new Date().toISOString(); x.tentativas = 0; x.valores = { ...x.valores, salvar: true }; delete x.inicio; } } }
    else if (b.passo === 'imovel') x.imovel = { ...(x.imovel || {}), resultado: etapa, dados: (b as any).imovel || null, avisos: (b as any).avisos || [], at: new Date().toISOString(), ...(etapa === 'IMOVEL_VINCULADO' ? { vinculadoEm: x.imovel?.vinculadoEm || new Date().toISOString() } : {}) };
    if (b.passo === 'complementar') x.complementar = { ...(x.complementar || {}), resultado: etapa, feito: (b as any).feito || null, avisos: (b as any).avisos || [], at: new Date().toISOString() };
    // Nova data de assinatura (veio dos Dados Adicionais): com o Complementar salvo, os Valores levam a proposta de volta pra "Negociada".
    if (b.passo === 'complementar' && etapa === 'COMPLEMENTADO' && x.valores?.dados) { delete x.complementar.depoisValores; x.status = 'FILA'; x.passo = 'valores'; x.pedidoEm = new Date().toISOString(); x.tentativas = 0; x.valores = { ...x.valores, salvar: true }; delete x.inicio; }
    x.fim = new Date().toISOString(); x.erro = b.erro || null; x.versaoExt = b.versao || null;
    if (Array.isArray(b.propostas)) x.propostas = b.propostas.slice(0, 20).map((p) => ({ numero: String(p?.numero || ''), linha: String(p?.linha || '').slice(0, 300) }));
    // Mais de uma proposta ativa: segue só a MAIS RECENTE (maior número sequencial da agência) e as outras ficam como estão (Fabio 18/11: "deixa as duas ativas e segue
    // apenas com a proposta mais recente").
    // Proposta NOVA criada (Fabio 11/12: mudou amortização/indexador): ela vira a escolhida; a anterior fica registrada e intacta no SIOPI.
    if (etapa === 'CRIADA' && /^\d{4}\.\d{4}\.\d{7}-\d$/.test(String((b as any).numero || ''))) { const bb = b as any; if (x.escolhida && x.escolhida !== bb.numero) x.anteriores = [...new Set([...(x.anteriores || []), x.escolhida])]; x.escolhida = bb.numero; x.criada = { numero: bb.numero, sicaq: bb.sicaq || null, preenchido: bb.preenchido || null, avisos: bb.avisos || [], at: new Date().toISOString() }; x.propostas = [{ numero: bb.numero, linha: `${bb.numero} (nova, ${bb.preenchido?.item || ''})` }, ...((x.propostas || []) as any[]).filter((p: any) => p.numero !== bb.numero)].slice(0, 20); delete x.nova; delete x.novaCriar; delete x.novaItem; }
    if (etapa === 'NOVA_PREENCHIDA') x.novaPreenchida = { preenchido: (b as any).preenchido || null, at: new Date().toISOString() };
    if (etapa === 'JA_EXISTE' && Array.isArray(x.propostas) && x.propostas.length) x.escolhida = maisRecente(x.propostas.filter((p: any) => !/cancelad|inativ/i.test(p.linha)).map((p: any) => p.numero)) || x.propostas[0].numero;
    if (tela) { x.ultimaTela = { at: new Date().toISOString(), passo: b.passo || x.passo, cpfUsado: b.cpfUsado || null, ...tela }; x.telas = [...(x.telas || []), { at: new Date().toISOString(), passo: b.passo || x.passo, titulo: tela.titulo, etapa }].slice(-15); }
  });
  const campos = (tela?.campos || []).filter((c: any) => c?.nome).map((c: any) => `• ${c.rotulo || c.nome}${c.valor ? `: ${c.valor}` : ''}${c.opcoes ? ` [${c.opcoes.length} opções]` : ''}`).slice(0, 40);
  const botoes = (tela?.botoes || []).map((x: any) => x.texto).filter(Boolean).slice(0, 30);
  const props = Array.isArray(b.propostas) ? b.propostas.map((p) => `• ${p?.linha || p?.numero}`).slice(0, 10) : [];
  const pre = ((b as any).preenchido || {}) as Record<string, string>;
  const resumo = etapa === 'CRIADA' ? `proposta NOVA CRIADA: ${(b as any).numero}${(b as any).sicaq ? ` — SICAQ ${(b as any).sicaq}` : ''} (item ${pre.item || '?'}, agência ${pre.agencia || '?'}). Ela passa a ser a proposta do card; a anterior fica como está no SIOPI.${((b as any).avisos || []).length ? `\nAvisos do SIOPI: ${((b as any).avisos as string[]).join(' | ')}` : ''}`
    : etapa === 'NOVA_PREENCHIDA' ? `proposta nova PREENCHIDA, sem criar: item ${pre.item || '?'}, agência ${pre.agencia || '?'}, agendamento ${pre.agendamento || '?'}.`
    : etapa === 'TELA' ? `abriu "${tela?.titulo || 'tela seguinte'}"${b.cpfUsado ? ` (com o ${b.cpfUsado}º CPF)` : ''}`
    : etapa === 'JA_EXISTE' ? `o SIOPI JÁ TEM proposta pro ${b.cpfUsado || 1}º CPF — não criei outra:\n${props.join('\n')}${(b.propostas || []).length > 1 ? `\nSeguimos só pela mais recente: ${maisRecente((b.propostas || []).filter((p) => !/cancelad|inativ/i.test(String(p?.linha || ''))).map((p) => String(p?.numero || ''))) || b.propostas![0]?.numero}; as outras ficam ativas, sem mexer (Fabio 18/11).` : ''}`
      : etapa === 'NAO_ACHOU' ? `NÃO ACHEI a proposta — ${b.erro || ''}`
        : etapa === 'VALORES_SALVOS' || etapa === 'VALORES_PREENCHIDOS' ? (() => {
          const f = ((b as any).feito || {}) as Record<string, string>; const c = ((b as any).calculo || {}) as Record<string, string>;
          const ROT: Record<string, string> = { valorAtribuido: 'valor atribuído (laudo)', prazo: 'prazo (meses)', compraVenda: 'compra e venda', financiamento: 'financiamento', cota: 'cota', valorOperacao: 'valor da operação', recursosProprios: 'recursos próprios', taxaEfetiva: 'taxa efetiva a.a.', taxaNominal: 'taxa nominal a.a.', encargo: 'encargo mensal', amortizacao: 'amortização', juros: 'juros', seguroDFI: 'seguro DFI', seguroMIP: 'seguro MIP', prestacao: 'PRESTAÇÃO', taxaAdm: 'taxa de administração', taxasFinanciadas: 'taxas financiadas', taxasAVista: 'taxas à vista' };
          return `Valores da Operação ${etapa === 'VALORES_SALVOS' ? 'SALVOS' : 'preenchidos (sem salvar)'}:\n${Object.entries(f).map(([k, v]) => `• ${k}: ${v}`).join('\n')}${Object.keys(c).length ? `\n\nCalculado pelo SIOPI:\n${Object.entries(c).map(([k, v]) => `• ${ROT[k] || k}: ${v}`).join('\n')}` : ''}${(b as any).semAvaliacao ? '\n⚠️ O SIOPI ainda mostra "Imóvel sem avaliação".' : ''}${((b as any).avisos || []).length ? `\nAvisos do SIOPI: ${((b as any).avisos as string[]).join(' | ')}` : ''}`;
        })()
        : etapa === 'PARTICIPANTES_INCLUIDOS' || etapa === 'PARTICIPANTE_PREENCHIDO' ? (() => {
          const bb = b as any; const fs = (bb.feitos || []) as any[];
          const linhas = fs.map((f) => `• ${f.nome || f.cpf} (${f.cpf}) — ${f.papel || '?'}${f.conjuge ? `, cônjuge de ${f.conjuge}${f.lei6515 ? ` (Lei 6515: ${f.lei6515})` : ''}` : ''}${f.estadoCivil ? ` · ${f.estadoCivil}` : ''}${(f.vazios || []).length ? ` · ⚠️ obrigatórios vazios: ${f.vazios.join(', ')}` : ''}${f.contaCredito ? ` · conta do crédito: ${f.contaCredito}` : ''}${!f.salvo && (f.opcoesPapel || []).length ? `\n  papéis do SIOPI: ${f.opcoesPapel.join(' | ')}` : ''}`);
          const lista = ((bb.lista || []) as any[]).map((p) => `• ${p.nome || p.cpf} — ${p.papel}`);
          return `${etapa === 'PARTICIPANTES_INCLUIDOS' ? 'participantes INCLUÍDOS e conferidos na lista da proposta' : 'participante preenchido (sem salvar)'}:\n${linhas.join('\n') || '• (já estavam na proposta)'}${(bb.jaEstavam || []).length ? `\nJá estavam: ${bb.jaEstavam.join(', ')}` : ''}${bb.etapaAlterada ? `\nEtapa da proposta: ${bb.etapaAlterada.antes} → ${bb.etapaAlterada.depois} (o SIOPI só inclui participante em "Em Negociação"); os Valores da Operação vão ser salvos de novo.` : ''}${lista.length ? `\n\nParticipantes da proposta agora:\n${lista.join('\n')}` : ''}${(bb.avisos || []).length ? `\nAvisos do SIOPI: ${(bb.avisos as string[]).join(' | ')}` : ''}`;
        })()
        : etapa === 'IMOVEL_CADASTRADO' || etapa === 'IMOVEL_CADASTRO_PREENCHIDO' ? `cadastro do imóvel ${etapa === 'IMOVEL_CADASTRADO' ? 'SALVO no SIOPI e importado na proposta' : 'preenchido (sem salvar)'}: ${Object.entries(((b as any).feito || {}) as Record<string, unknown>).map(([k, v]) => `${k} ${v}`).join(', ')}.${((b as any).avisos || []).length ? `\nAvisos do SIOPI: ${((b as any).avisos as string[]).join(' | ')}` : ''}`
        : etapa === 'IMOVEL_VINCULADO' || etapa === 'IMOVEL_ACHADO' ? (() => { const im = ((b as any).imovel || {}) as Record<string, any>; return `imóvel ${im.codigo || ''} ${etapa === 'IMOVEL_ACHADO' ? 'achado (NÃO vinculado — só conferência)' : im.jaVinculado ? `já estava vinculado à proposta${im.igual === false ? ' — ⚠️ É OUTRO imóvel, não o da vistoria' : ''}` : 'VINCULADO à proposta e conferido'}: matrícula ${im.matricula || '?'}, ${im.cartorio || ''}; ${[im.logradouro, im.numero].filter(Boolean).join(' ')}${im.bairro ? `, ${im.bairro}` : ''}${im.municipio ? ` — ${im.municipio}` : ''}${im.compraVenda ? `; compra e venda R$ ${im.compraVenda}` : ''}.${((b as any).avisos || []).length ? `\nAvisos do SIOPI: ${((b as any).avisos as string[]).join(' | ')}` : ''}${etapa === 'IMOVEL_VINCULADO' ? '\nPróximo: Valores da Operação (selecionar a avaliação/laudo do imóvel).' : ''}`; })()
        : etapa === 'COMPLEMENTADO' || etapa === 'PREENCHIDO' ? `Complementar Dados da ${(b as any).numero || 'proposta'} ${etapa === 'COMPLEMENTADO' ? 'SALVO' : 'preenchido (sem salvar)'}:\n${Object.entries(((b as any).feito || {}) as Record<string, string>).map(([k, v]) => `• ${k}: ${v}`).join('\n')}${((b as any).avisos || []).length ? `\nAvisos do SIOPI: ${((b as any).avisos as string[]).join(' | ')}` : ''}`
          : `PAROU — ${b.erro || 'erro'}${/nuSstmaAmortizacao|amortiza[çc][ãa]o|indexador/i.test(String(b.erro || '')) ? '\n➡️ A proposta nasceu com outra amortização/indexador. Regra do Fabio (11/12): mudou o sistema de amortização ou o indexador → criar uma proposta NOVA no SIOPI (POST /siopi-proposta/:id/pedir { nova: true }).' : ''}${(b as any).feito ? `\n(preenchido até: ${Object.keys((b as any).feito).join(', ')})` : ''}${((b as any).avisos || []).length ? `\nAvisos do SIOPI: ${((b as any).avisos as string[]).join(' | ')}` : ''}`;
  await note(leadId, `🏠 SIOPI — proposta (${b.passo || 'abrir'}): ${resumo}${tela?.texto ? `\n\n${tela.texto.slice(0, 2500)}` : ''}${campos.length ? `\n\nCampos:\n${campos.join('\n')}` : ''}${botoes.length ? `\n\nBotões: ${botoes.join(' · ')}` : ''}`);
  try { (require('./push.service') as typeof import('./push.service')).sendPushToAccount(accountId, { title: `🏠 ${l.name}: proposta no SIOPI`, body: (etapa === 'PARTICIPANTES_INCLUIDOS' ? `vendedores incluídos na proposta: ${(((b as any).feitos || []) as any[]).map((f) => f.nome).join(', ') || 'já estavam'}` : (b as any).precisaEtapa ? `participantes: a proposta está "${(b as any).etapaAtual || 'Negociada'}" — precisa voltar pra Em Negociação` : etapa === 'VALORES_SALVOS' ? `Valores da Operação salvos${((b as any).calculo || {}).prestacao ? ` — prestação ${(b as any).calculo.prestacao}` : ''}` : etapa === 'IMOVEL_VINCULADO' ? `imóvel ${((b as any).imovel || {}).codigo || ''} vinculado à proposta` : etapa === 'IMOVEL_ACHADO' ? `imóvel ${((b as any).imovel || {}).codigo || ''} achado (não vinculado)` : etapa === 'CRIADA' ? `proposta nova criada: ${(b as any).numero}` : etapa === 'TELA' ? `abriu "${tela?.titulo || 'tela seguinte'}"` : etapa === 'JA_EXISTE' ? `já existe: ${(b.propostas || []).map((p) => p?.numero).join(', ')}` : `parou: ${b.erro || 'erro'}`).slice(0, 160), leadId }).catch(() => {}); } catch { /* só aviso */ }
}

/** CAIXA aprovou (Fabio 18/11: "ele pode verificar isso quando aprovar o crédito"): anota se a proposta já existe no SIOPI. Propagada → a extensão só PROCURA a
 *  proposta pelo CPF (passo "localizar", nunca cria); não propagada → anota que, na contratação (depois da vistoria aprovada), vai a Nova Proposta. */
export async function aoAprovarCaixa(accountId: string, leadId: string, propagada: boolean): Promise<void> {
  const l = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { customFields: true } });
  if (!l) return;
  const st = (((l.customFields || {}) as Cf)._siopiProposta || {}) as Cf;
  if (['RODANDO', 'TELA', 'JA_EXISTE'].includes(String(st.status || ''))) return; // já tem a proposta (ou a extensão está nela)
  if (!propagada) {
    await salvarP(leadId, (x) => { x.propagada = false; });
    // A propagação pode aparecer uns 10 min depois da aprovação (Fabio 18/11): reconsulta agendada (15 min, depois mais 15 e 30), sem segurar a extensão.
    const { salvarPropagacao } = require('./caixa-resultado.service') as typeof import('./caixa-resultado.service');
    const jaAgendada = ['AGENDADA', 'RODANDO'].includes(String((((l.customFields || {}) as Cf)._caixaPropagacao || {}).status || ''));
    if (!jaAgendada) await salvarPropagacao(leadId, (x) => { x.status = 'AGENDADA'; x.em = new Date(Date.now() + 15 * 60_000).toISOString(); x.tentativas = 0; x.desde = new Date().toISOString(); });
    if (!jaAgendada) await note(leadId, '🏠 SIOPI: a avaliação da CAIXA saiu "Aprovada e NÃO Propagada" no Caixa Aqui. A propagação pode aparecer uns minutos depois: reconfiro no Caixa Aqui em 15 min. Continuando "não propagada", na contratação (depois da vistoria aprovada) vai a Nova Proposta Individual PF.');
    return;
  }
  await salvarP(leadId, (x) => { x.propagada = true; x.status = 'FILA'; x.passo = 'localizar'; x.pedidoEm = new Date().toISOString(); x.por = 'automático (CAIXA aprovou)'; x.tentativas = 0; delete x.inicio; });
  await note(leadId, '🏠 SIOPI: a avaliação da CAIXA saiu "Aprovada e Propagada" — a proposta já foi criada no SIOPI. A extensão vai conferir lá (Localiza Proposta pelo CPF) e traz o número pra cá; não cria nada.');
}

/** Etapa "Complementar Dados" da proposta escolhida (Fabio 18/11: seguradora "Caixa residencial", assinatura "15 dias após"; valores do card). `salvar` false = só
 *  preenche e devolve a tela. Valores em texto no formato do SIOPI ("292.998,84", "03/12/2026"). Erro em texto. */
export async function pedirComplementarSiopi(accountId: string, leadId: string, por: string, d: { primeiraAquisicao?: 'S' | 'N'; agendamento?: string; financiamento?: number; compraVenda?: number; salvar?: boolean; natoDigital?: 'S' | 'N'; situacoes?: string[]; agencia?: string; ufAgencia?: string; alterarEtapa?: boolean }): Promise<string | null> {
  const l = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { customFields: true } });
  if (!l) return 'Lead não encontrado';
  const cf = (l.customFields || {}) as Cf;
  const st = (cf._siopiProposta || {}) as Cf;
  if (!st.escolhida) return 'O card ainda não tem a proposta do SIOPI escolhida (rode a consulta da proposta antes)';
  const num = (v: unknown) => Number(String(v ?? '').replace(/[^\d.]/g, ''));
  const fin = d.financiamento || num(cf.valor_credito);
  const cv = d.compraVenda || num(cf.valor_imovel);
  if (!(fin > 0) || !(cv > 0)) return 'Falta o valor do financiamento ou do imóvel no card';
  const br = (n: number) => n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  // Assinatura: o Fabio pediu 15 dias, mas o SIOPI só aceita até 10 ("DATA DE AGENDAMENTO DA ASSINATURA SUPERA LIMITE DE 10 DIAS", 18/11) → o último dia útil em até 10 dias.
  const ag = d.agendamento && /^\d{2}\/\d{2}\/\d{4}$/.test(d.agendamento) ? d.agendamento : assinaturaDaProposta(limiteDaAssinatura(st));
  // 1º encargo = 30 dias depois da assinatura (Fabio 18/11); unidade de cobrança = agência + dígito pela lupa (padrão: 3444 Planaltina de Goiás, SR 2639 Brasília Norte/DF);
  // UF/município do imóvel = os do laudo/imóvel (DF → Brasília); situações especiais 117, 132 e 791 (Fabio 18/11).
  const venc = mais30(ag);
  const { enderecoDoImovel } = require('./certidao-offer.service') as typeof import('./certidao-offer.service');
  const end = await enderecoDoImovel(leadId, cf).catch(() => null);
  // A vistoria da CAIXA manda (Marcos 11/12: imóvel em FORMOSA/GO, matrícula 52.519, e o Complementar saiu "BRASILIA/DF" pela cidade do cliente).
  const vi = (cf._vistoriaCaixa?.dados?.imovel || {}) as Cf;
  const ufVi = String(vi.uf || '').toUpperCase().slice(0, 2);
  const ufIm = ufVi || String(end?.uf || cf.uf_imovel || '').toUpperCase().slice(0, 2) || 'DF';
  const munIm = ufIm === 'DF' ? 'BRASILIA' : String((ufVi && vi.municipio) || end?.cidade || cf.cidade_imovel || '').trim();
  // Unidade de cobrança = a agência da CONTA CAIXA da cliente (Fabio 18/11: "unidade de cobrança é a mesma da conta da cliente") — campo agencia_conta_caixa do card.
  const agencia = String(d.agencia || cf.agencia_conta_caixa || '').replace(/\D/g, '').slice(0, 4);
  if (!agencia) return 'Falta a agência da conta CAIXA da cliente (unidade de cobrança) — informe a agência';
  if (d.agencia) await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = jsonb_set(COALESCE("customFields", '{}'::jsonb), '{agencia_conta_caixa}', to_jsonb(${agencia}::text), true) WHERE id = ${leadId}`;
  const SR_CONHECIDA: Record<string, { uf: string; sr: string }> = { '3444': { uf: 'DF', sr: '2639' } }; // achadas na busca PV/SR do SIOPI
  const dados = { financiamento: br(fin), compraVenda: br(cv), agendamento: ag, vencimento: venc, seguradora: '14', apolice: 'LIMITE COBERTURA', tipoApolice: 'C', amortizacao: 'PRICE', garantia: '432', // 426 Alienação Fiduciária deu "TIPO DE GARANTIA INVÁLIDO PARA A PROPOSTA" no SBPE usado (18/11); a extensão troca se precisar
   
    unidadeCobranca: { pv: agencia, uf: SR_CONHECIDA[agencia]?.uf || String(d.ufAgencia || ufIm), sr: SR_CONHECIDA[agencia]?.sr || '' }, ufImovel: ufIm, municipio: munIm,
    situacoes: Array.isArray(d.situacoes) && d.situacoes.length ? d.situacoes.map(String) : ['117', '132', '791'],
    // "Primeira Aquisição no Âmbito do SFH" (obrigatório): Fabio 10/12, Windson — "SEMPRE SIM".
    primeiraAquisicao: d.primeiraAquisicao || 'S' } as Record<string, any>;
  // "Proposta Nato Digital?" é obrigatório (SIOPI 18/11: "É obrigatório informar o campo 'Proposta Nato Digital?'"): com a situação 791 NATO DIGITAL = Sim.
  dados.natoDigital = d.natoDigital || (dados.situacoes.includes('791') ? 'S' : 'N');
  await salvarP(leadId, (x) => { x.status = 'FILA'; x.passo = 'complementar'; x.pedidoEm = new Date().toISOString(); x.por = por; x.tentativas = 0; x.complementar = { dados, salvar: d.salvar === true, alterarEtapa: d.salvar === true && d.alterarEtapa !== false, pedidoEm: new Date().toISOString(), por }; delete x.inicio; });
  await note(leadId, `🏠 SIOPI — proposta ${st.escolhida}: Complementar Dados na fila (${por}, ${d.salvar ? 'preencher e SALVAR' : 'só preencher'}): financiamento R$ ${dados.financiamento}, compra e venda R$ ${dados.compraVenda}, assinatura ${dados.agendamento}, 1º encargo ${dados.vencimento}, unidade de cobrança ${agencia}, imóvel ${munIm}/${ufIm}, situações ${dados.situacoes.join(', ')}, seguradora CAIXA RESIDENCIAL HABITACIONAL (apólice SBPE limite de cobertura, coletiva), PRICE, garantia ${dados.garantia === '432' ? '432 Imóveis residenciais urbanos NR' : '426 Alienação Fiduciária'}, 1ª aquisição no SFH: ${dados.primeiraAquisicao === 'S' ? 'Sim' : 'Não'}.`);
  return null;
}

/** Etapa "Imóvel" da proposta escolhida (Fabio 23/11: "AGORA CONTINUA A CONTRATAÇÃO NO SIOPI"): a extensão vincula o imóvel da vistoria (código do SIOPI em
 *  `_vistoriaCaixa.codigoImovel`) e confere reabrindo a proposta. `salvar` false = só acha o imóvel. Os Valores da Operação dependem disso. Erro em texto. */
export async function pedirImovelSiopi(accountId: string, leadId: string, por: string, d: { salvar?: boolean; codigo?: string; cadastro?: { inscricao?: string; elevador?: 'S' | 'N'; andar?: number }; depoisValores?: boolean } = {}): Promise<string | null> {
  const l = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { customFields: true } });
  if (!l) return 'Lead não encontrado';
  const cf = (l.customFields || {}) as Cf;
  const st = (cf._siopiProposta || {}) as Cf;
  if (!st.escolhida) return 'O card ainda não tem a proposta do SIOPI escolhida (rode a consulta da proposta antes)';
  if (st.status === 'RODANDO' && st.inicio && Date.now() - Date.parse(st.inicio) < leaseDe(st)) return 'A extensão já está com a proposta deste card';
  const cod = String(d.codigo || cf._vistoriaCaixa?.codigoImovel || '').replace(/\D/g, '');
  if (!cod) return 'O card não tem o código do imóvel no SIOPI (a vistoria da CAIXA não foi pedida pelo CRM) — informe o código';
  if (cf._laudoCaixa?.status && cf._laudoCaixa.status !== 'SALVO') return `O laudo da vistoria ainda não está aceito (${cf._laudoCaixa.status}) — sem laudo válido o imóvel não segue`;
  // Cadastro do imóvel (SIOPI 23/11 nos Valores: "O CAMPO DA INSCRICAO MUNICIPAL NA TELA DO IMÓVEL DEVE SER PREENCHIDO"): inscrição do IPTU (pedido → card → leitura da
  // vistoria), elevador e andar (do laudo). Só com o imóvel já vinculado; `depoisValores` = salvo o cadastro, os Valores da Operação voltam pra fila.
  if (d.cadastro) {
    if (st.imovel?.resultado !== 'IMOVEL_VINCULADO') return 'O imóvel ainda não está vinculado à proposta';
    const insc = String(d.cadastro.inscricao || cf.inscricao_imovel || cf._vistoriaCaixa?.imovel?.inscricaoMunicipal || '').replace(/\D/g, '');
    if (!insc) return 'Falta a inscrição do IPTU do imóvel (informe a inscrição)';
    const cad = { inscricao: insc, ...(d.cadastro.elevador ? { elevador: d.cadastro.elevador } : {}), ...(d.cadastro.andar !== undefined ? { andar: d.cadastro.andar } : {}) };
    await salvarP(leadId, (x) => { x.status = 'FILA'; x.passo = 'imovel'; x.pedidoEm = new Date().toISOString(); x.por = por; x.tentativas = 0; x.imovel = { ...(x.imovel || {}), codigo: cod, salvar: d.salvar === true, cadastro: cad, depoisValores: d.depoisValores === true, pedidoEm: new Date().toISOString(), por }; delete x.inicio; });
    await note(leadId, `🏠 SIOPI — proposta ${st.escolhida}: cadastro do imóvel ${cod} na fila (${por}, ${d.salvar ? 'SALVAR e importar na proposta' : 'só preencher'}): inscrição IPTU ${insc}${cad.elevador ? `, elevador ${cad.elevador === 'S' ? 'Sim' : 'Não'}` : ''}${cad.andar !== undefined ? `, ${cad.andar}º andar` : ''}${d.depoisValores ? '. Depois, os Valores da Operação de novo.' : '.'}`);
    return null;
  }
  await salvarP(leadId, (x) => { x.status = 'FILA'; x.passo = 'imovel'; x.pedidoEm = new Date().toISOString(); x.por = por; x.tentativas = 0; x.imovel = { ...(x.imovel || {}), codigo: cod, salvar: d.salvar === true, pedidoEm: new Date().toISOString(), por }; delete x.imovel.cadastro; delete x.inicio; });
  await note(leadId, `🏠 SIOPI — proposta ${st.escolhida}: etapa Imóvel na fila (${por}, ${d.salvar ? 'VINCULAR o imóvel e conferir' : 'só achar o imóvel'}): imóvel ${cod} da vistoria.`);
  return null;
}

/** Etapa "Valores da Operação" (Fabio 23/11: "AGORA CONTINUA A CONTRATAÇÃO NO SIOPI"): avaliação = laudo da vistoria (`valor_de_avaliacao`), prazo (padrão 360 = o máximo
 *  da avaliação de risco — "sempre no prazo máximo"), compra e venda e financiamento do card, sem FGTS. Precisa do imóvel vinculado. `salvar` false = só preenche. */
export async function pedirValoresSiopi(accountId: string, leadId: string, por: string, d: { salvar?: boolean; prazo?: number; financiamento?: number; compraVenda?: number; fgts?: 'S' | 'N' } = {}): Promise<string | null> {
  const l = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { customFields: true } });
  if (!l) return 'Lead não encontrado';
  const cf = (l.customFields || {}) as Cf;
  const st = (cf._siopiProposta || {}) as Cf;
  if (!st.escolhida) return 'O card ainda não tem a proposta do SIOPI escolhida';
  if (st.status === 'RODANDO' && st.inicio && Date.now() - Date.parse(st.inicio) < leaseDe(st)) return 'A extensão já está com a proposta deste card';
  if (st.imovel?.resultado !== 'IMOVEL_VINCULADO') return 'O imóvel ainda não está vinculado à proposta (etapa Imóvel antes)';
  const num = (v: unknown) => Number(String(v ?? '').replace(/[^\d.]/g, ''));
  const fin = d.financiamento || num(cf.valor_credito);
  const cv = d.compraVenda || num(cf.valor_imovel);
  const laudo = num(cf.valor_de_avaliacao);
  if (!(fin > 0) || !(cv > 0)) return 'Falta o valor do financiamento ou do imóvel no card';
  if (!(laudo > 0)) return 'Falta o valor do laudo (Valor de avaliação) no card';
  const br = (n: number) => n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const prazo = Math.round(d.prazo || 360);
  const dados = { prazo: String(prazo), compraVenda: br(cv), financiamento: br(fin), valorLaudo: laudo, fgts: d.fgts === 'S' ? 'S' : 'N' };
  await salvarP(leadId, (x) => { x.status = 'FILA'; x.passo = 'valores'; x.pedidoEm = new Date().toISOString(); x.por = por; x.tentativas = 0; x.valores = { dados, salvar: d.salvar === true, pedidoEm: new Date().toISOString(), por }; delete x.inicio; });
  await note(leadId, `🏠 SIOPI — proposta ${st.escolhida}: Valores da Operação na fila (${por}, ${d.salvar ? 'preencher e SALVAR' : 'só preencher'}): avaliação = laudo R$ ${br(laudo)}, prazo ${prazo} meses, compra e venda R$ ${dados.compraVenda}, financiamento R$ ${dados.financiamento}, FGTS ${dados.fgts === 'S' ? 'Sim' : 'Não'}.`);
  return null;
}

/** Etapa "Participantes" (Fabio 23/11, "Pode incluir"): os vendedores do imóvel entram na proposta (papel Vendedor; o 2º do casal vinculado como cônjuge do 1º).
 *  Precisam estar GRAVADOS no Caixa Aqui (é o que os faz aparecer no SIOPI — Fabio 18/11). Proposta "Negociada" não aceita participante novo: `alterarEtapa` volta pra
 *  "Em Negociação" (Alterar Etapa); depois de incluir, os Valores da Operação são salvos de novo. `salvar` false = só preenche o 1º. `numero` = outra proposta do
 *  cliente, só pra conferir a tela (sem salvar). Erro em texto. */
export async function pedirParticipantesSiopi(accountId: string, leadId: string, por: string, d: { salvar?: boolean; ordens?: number[]; numero?: string; alterarEtapa?: boolean } = {}): Promise<string | null> {
  const l = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { customFields: true } });
  if (!l) return 'Lead não encontrado';
  const cf = (l.customFields || {}) as Cf;
  const st = (cf._siopiProposta || {}) as Cf;
  if (!st.escolhida) return 'O card ainda não tem a proposta do SIOPI escolhida';
  if (st.status === 'RODANDO' && st.inicio && Date.now() - Date.parse(st.inicio) < leaseDe(st)) return 'A extensão já está com a proposta deste card';
  const pessoas = pessoasDaProposta(cf, d.ordens);
  if (!pessoas.length) return 'O card não tem os vendedores com CPF (monte a ficha dos vendedores pela pasta VENDEDOR)';
  const cad = (cf._caixaVendedores?.cadastros || {}) as Record<string, any>;
  const semCadastro = pessoas.filter((p) => cad[p.ordem]?.status !== 'GRAVADO');
  if (semCadastro.length) return `Cadastre no Caixa Aqui antes (sem cadastro o SIOPI não acha): ${semCadastro.map((p) => p.nome).join(', ')}`;
  let numero: string | undefined;
  if (d.numero) {
    if (d.salvar) return 'Outra proposta só pra conferir a tela (sem salvar)';
    if (!((st.propostas || []) as any[]).some((p) => p?.numero === d.numero)) return `A proposta ${d.numero} não está entre as do cliente`;
    numero = d.numero;
  }
  const depoisValores = !numero && d.salvar === true && st.valores?.resultado === 'VALORES_SALVOS' && !!st.valores?.dados;
  await salvarP(leadId, (x) => { x.status = 'FILA'; x.passo = 'participantes'; x.pedidoEm = new Date().toISOString(); x.por = por; x.tentativas = 0; x.participantes = { ...(d.ordens?.length ? { ordens: d.ordens } : {}), ...(numero ? { numero } : {}), salvar: d.salvar === true, alterarEtapa: d.alterarEtapa === true, depoisValores, pedidoEm: new Date().toISOString(), por }; delete x.inicio; });
  const mc = (c: string) => `${c.slice(0, 3)}.***.***-${c.slice(9)}`;
  await note(leadId, `🏠 SIOPI — proposta ${numero || st.escolhida}: Participantes na fila (${por}, ${d.salvar ? 'INCLUIR e conferir' : 'só preencher o 1º, sem salvar'}): ${pessoas.map((p, i) => `${p.nome} (${mc(p.cpf)}) como Vendedor${i > 0 && p.conjugeCpf && pessoas.some((q) => q.cpf === p.conjugeCpf) ? `, cônjuge de ${p.conjugeNome}` : ''}`).join('; ')}.${d.alterarEtapa ? ' Se a proposta estiver "Negociada", volta pra "Em Negociação" antes (Alterar Etapa).' : ''}${depoisValores ? ' Depois, os Valores da Operação de novo.' : ''}`);
  return null;
}

// ── ETAPAS DE 08/12 (Fabio: "precisamos finalizar a extensão"): situação, documentos, dados adicionais do imóvel, checklist e avaliação da operação. Sem `salvar` nada é gravado.
const RESULTADO: Record<string, string> = { SALVO: '✅ incluído', JA_TINHA: '✅ já estava', CONFERIDO: '☑️ conferido (sem gravar)', ERRO: '⚠️ não foi' };
/** Resultado da conferência dos itens de um arquivo da lista (sem CPF). Pura. */
const statusDoArquivo = (pl: ItemPlano[]) => (chaves: string[]): string => {
  const is = pl.filter((i) => chaves.includes(i.chave)); const u = (xs: string[]) => [...new Set(xs.filter(Boolean))].join('; ');
  const alertas = u(is.flatMap((i) => i.alertas));
  return is.length ? ` — emissão ${u(is.map((i) => i.emissao || '?'))}; ${u(is.map((i) => (i.resultado ? `${RESULTADO[i.resultado] || i.resultado}${i.erro ? `: ${i.erro}` : ''}` : 'na fila')))}${alertas ? ` ⚠️ ${alertas}` : ''}` : ' — tirado pela equipe';
};

async function reportEtapa0812(accountId: string, leadId: string, leadName: string, etapa: string, b: any, tela: any): Promise<void> {
  const ok = etapa !== 'ERRO';
  const agora = new Date().toISOString();
  const x = await salvarP(leadId, (c) => {
    c.status = ok ? etapa : 'ERRO'; c.fim = agora; c.erro = b.erro || null; c.versaoExt = b.versao || null;
    if (tela) c.ultimaTela = { at: agora, passo: b.passo, ...tela };
    if (b.passo === 'documentos') {
      const rs = (Array.isArray(b.itens) ? b.itens : []) as any[];
      c.documentos = { ...(c.documentos || {}), resultado: etapa, at: agora, plano: ((c.documentos?.plano || []) as ItemPlano[]).map((i) => { const r = rs.find((y) => y?.chave === i.chave); return r ? { ...i, resultado: String(r.resultado), erro: r.erro ? String(r.erro).slice(0, 300) : null } : i; }) };
      // Dossiê Digital incluído na proposta (Fabio 11/12, Windson: "precisa criar o dossiê para incluir no checklist do SIOPI"; "finalizar = encaminhar para conformidade")
      // → revalida o checklist e, depois, a Validação da Proposta. O encaminhamento em si continua só com o OK do Fabio.
      if (etapa === 'DOCUMENTOS_SALVOS' && c.documentos.dossie) {
        c.status = 'FILA'; c.passo = 'checklist'; c.pedidoEm = agora; c.tentativas = 0; delete c.inicio;
        c.checklist = { ...(c.checklist || {}), salvar: true, pedidoEm: agora, por: 'CRM (Dossiê Digital incluído)', depoisDossie: true };
      }
      return;
    }
    const e = c[b.passo] || {};
    c[b.passo] = { ...e, resultado: b.resultado || null, ok, erro: b.erro || null, at: agora };
    if (b.passo === 'convenio' && ok && b.resultado?.excluido && c.fluxoSicli?.fase === 'excluir') c.fluxoSicli = { ...c.fluxoSicli, fase: 'validar', at: agora };
    // Dados Adicionais gravados com nova data: Complementar Dados (assinatura e 1º encargo) → Valores → volta pra "Negociada".
    if (b.passo === 'dadosAdicionais' && ok && b.resultado?.salvo && e.novaData && c.complementar?.dados) {
      c.status = 'FILA'; c.passo = 'complementar'; c.pedidoEm = agora; c.tentativas = 0; delete c.inicio;
      c.complementar = { ...c.complementar, salvar: true, alterarEtapa: true, depoisValores: true, dados: { ...c.complementar.dados, agendamento: e.novaData, vencimento: mais30(e.novaData) } };
    }
    // Convênio gravado (Fabio 10/12): excluir/incluir o convênio tira a Situação Especial 132 (débito em conta) do Complementar e a validação acusa
    // "Informe a Situação Especial 132 na Complementação de Dados. Existe participante com conta para débito cadastrada" → regrava o Complementar com a 132 → Valores → checklist.
    else if (b.passo === 'convenio' && ok && b.resultado?.salvo && !b.resultado?.excluido && c.complementar?.dados) {
      const sit = Array.from(new Set([...((c.complementar.dados.situacoes || []) as string[]).map(String), '132']));
      c.status = 'FILA'; c.passo = 'complementar'; c.pedidoEm = agora; c.tentativas = 0; delete c.inicio;
      c.complementar = { ...c.complementar, salvar: true, alterarEtapa: true, depoisValores: true, dados: { ...c.complementar.dados, situacoes: sit } };
    }
    // Fabio 09/12: mexeu em campo da proposta → recalcula os Valores (e, salvos, o checklist é validado). A nova data já passa pelo Complementar → Valores.
    else if (ok && b.resultado?.salvo && ['convenio', 'dadosParticipantes', 'dadosAdicionais'].includes(b.passo) && c.valores?.dados) {
      c.status = 'FILA'; c.passo = 'valores'; c.pedidoEm = agora; c.tentativas = 0; c.valores = { ...c.valores, salvar: true }; delete c.inicio;
    }
    // Fabio 10/12: "SEMPRE QUE APRESENTAR O ERRO DE CPF NAO LOCALIZADO APOS INSERIR O CONVENIO, DEVERÁ EXCLUIR O CONVENIO, SANAR TODAS AS PENDENCIAS QUE FOR IMPEDITIVO
    // PARA ENCAMINHAR A PROPOSTA E DEPOIS INSERE O CONVENIO DE NOVO". Fases (fluxoSicli): excluir → validar (Valores → checklist → revalida sem o convênio) → sem
    // impeditivo: reincluir (convênio → Complementar com a 132 → Valores → checklist) → pronto (revalida; o SICLI de volta não impede) → fim. Com impeditivo: pendencias.
    else if (b.passo === 'validacaoProposta' && ok && b.resultado?.salvo) {
      const fs = (c.fluxoSicli || {}) as Cf;
      const ep = String(b.resultado?.erroDaPagina || '');
      const sicli = /SICLI/i.test(ep) && /CPF\s*N[AÃ]O\s*LOCALIZADO/i.test(ep);
      const rc = (c.convenio?.resultado || {}) as Cf;
      const comConvenio = (!!rc.salvo && !rc.excluido) || !!rc.jaGravado;
      if (sicli && comConvenio && !['reincluir', 'pronto'].includes(String(fs.fase))) {
        const { excluir: _x, trocar: _t, ler: _l, ...antes } = (c.convenio?.dados || {}) as Cf;
        c.fluxoSicli = { fase: 'excluir', inicio: agora, at: agora, convenio: antes };
        c.status = 'FILA'; c.passo = 'convenio'; c.pedidoEm = agora; c.tentativas = 0; delete c.inicio;
        c.convenio = { ...c.convenio, salvar: true, alterarEtapa: true, pedidoEm: agora, por: 'CRM (SICLI: CPF não localizado)', dados: { tipo: '90', titularNome: antes.titularNome || '', excluir: true } };
      } else if (fs.fase === 'validar') {
        const imp = ep ? [ep.slice(0, 200)] : impeditivosDaValidacao(b.resultado);
        if (!imp.length && fs.convenio) {
          c.fluxoSicli = { ...fs, fase: 'reincluir', at: agora };
          c.status = 'FILA'; c.passo = 'convenio'; c.pedidoEm = agora; c.tentativas = 0; delete c.inicio;
          c.convenio = { ...c.convenio, salvar: true, alterarEtapa: true, pedidoEm: agora, por: 'CRM (convênio de volta, sem impeditivos)', dados: { ...fs.convenio } };
        } else c.fluxoSicli = { ...fs, fase: 'pendencias', pendencias: imp, at: agora };
      } else if (fs.fase === 'pronto') c.fluxoSicli = { ...fs, fase: 'fim', sicliNoFim: sicli, impeditivos: ep && !sicli ? [ep.slice(0, 200)] : impeditivosDaValidacao(b.resultado), at: agora };
      // Fabio 10/12 ("AJUSTA ESSE ERRO. NA TELA COMPLEMENTAR DADOS ESSA OPCAO PRECISA SER COLOCADA"): impeditivo "Informe a Situação Especial N na Complementação de
      // Dados" → regrava o Complementar com a N (voltando a etapa) → Valores → checklist. Uma vez a cada 20 min por situação (não entra em laço).
      if (c.passo === 'validacaoProposta' && c.complementar?.dados) {
        const falta = impeditivosDaValidacao(b.resultado).map((t) => (t.match(/Situa[çc][ãa]o Especial\s*(\d+)\s*na Complementa/i) || [])[1]).filter(Boolean) as string[];
        const auto = (c.complementar.autoSituacoes || {}) as Record<string, string>;
        const novas = falta.filter((n) => !auto[n] || Date.now() - Date.parse(auto[n]) > 20 * 60000);
        if (novas.length) {
          const sit = Array.from(new Set([...((c.complementar.dados.situacoes || []) as string[]).map(String), ...novas]));
          c.status = 'FILA'; c.passo = 'complementar'; c.pedidoEm = agora; c.tentativas = 0; delete c.inicio;
          c.complementar = { ...c.complementar, salvar: true, alterarEtapa: true, depoisValores: true, por: 'CRM (validação pediu a situação especial)', autoSituacoes: { ...auto, ...Object.fromEntries(novas.map((n) => [n, agora])) }, dados: { ...c.complementar.dados, situacoes: sit } };
          c.autoComplementar = novas;
        }
      }
    }
    else if (b.passo === 'checklist' && ok && ['validar', 'reincluir'].includes(String(c.fluxoSicli?.fase))) {
      if (c.fluxoSicli.fase === 'reincluir') c.fluxoSicli = { ...c.fluxoSicli, fase: 'pronto', at: agora };
      c.status = 'FILA'; c.passo = 'validacaoProposta'; c.pedidoEm = agora; c.tentativas = 0; delete c.inicio;
      c.validacaoProposta = { ...(c.validacaoProposta || {}), salvar: true, pedidoEm: agora, por: 'CRM (fluxo do convênio × SICLI)' };
    }
    else if (b.passo === 'checklist' && ok && e.depoisDossie) {
      delete c.checklist.depoisDossie;
      c.status = 'FILA'; c.passo = 'validacaoProposta'; c.pedidoEm = agora; c.tentativas = 0; delete c.inicio;
      c.validacaoProposta = { ...(c.validacaoProposta || {}), salvar: true, pedidoEm: agora, por: 'CRM (Dossiê Digital incluído → validação antes da conformidade)' };
    }
  });
  const r = b.resultado || {}; const av = ((b.avisos || []) as string[]).length ? `\nAvisos do SIOPI: ${(b.avisos as string[]).join(' | ')}` : '';
  let txt = ''; let curto = '';
  if (b.passo === 'documentos') {
    const pl = (x.documentos?.plano || []) as ItemPlano[]; const n = (k: string) => pl.filter((i) => i.resultado === k).length;
    const ds = x.documentos?.dossie as { nome: string; paginas: number; kb: number; link: string | null } | undefined;
    curto = etapa === 'DOCUMENTOS_SALVOS' ? `${n('SALVO') + n('JA_TINHA')} de ${pl.length} documentos na proposta` : `${n('CONFERIDO') + n('JA_TINHA')} de ${pl.length} documentos conferidos (nada gravado)`;
    if (ds) curto = `Dossiê Digital (${ds.paginas} páginas, ${ds.kb} KB) ${etapa === 'DOCUMENTOS_SALVOS' ? (n('JA_TINHA') ? 'já estava na proposta' : 'incluído na proposta') : 'conferido na tela (nada gravado)'}`;
    if (!ok) curto = `documentos: parou — ${b.erro || 'erro'}`;
    const { textoDaLista } = require('./siopi-documentos.service') as typeof import('./siopi-documentos.service');
    const dentro = (x.documentos?.dentro || []) as ItemPlano[];
    const status = ds ? (chaves: string[]) => { const is = dentro.filter((i) => chaves.includes(i.chave)); const al = [...new Set(is.flatMap((i) => i.alertas))].join('; '); return is.length ? (al ? ` ⚠️ ${al}` : '') : ' — tirado pela equipe'; } : statusDoArquivo(pl);
    const alDs = ds ? [...new Set(pl.flatMap((i) => [...i.alertas, ...(i.erro ? [i.erro] : [])]))] : [];
    txt = `${curto}.${ds ? `\n📄 ${ds.nome}${ds.link ? ` — ${ds.link}` : ''}${alDs.length ? `\n⚠️ ${alDs.join('; ')}` : ''}` : ''}\n\n${textoDaLista(x.documentos?.lista || [], x.documentos?.antigos || 0, status)}${(x.documentos?.faltando || []).length ? `\n\nFalta na pasta: ${x.documentos.faltando.join('; ')}` : ''}${etapa === 'DOCUMENTOS_CONFERIDOS' ? '\n\nPra gravar, a equipe escolhe a autenticidade: "Conferido com o original" ou "Cliente se responsabiliza (MO30595)".' : ''}`;
  } else if (!ok) { curto = `${b.passo}: parou — ${b.erro || 'erro'}`; txt = `PAROU — ${b.erro || 'erro'}${av}${tela?.texto ? `\n\n${tela.texto.slice(0, 1500)}` : ''}`; }
  else if (b.passo === 'situacao') {
    const f = (r.fluxo || []) as { etapa: string; estado: string }[]; const de = (k: string) => f.filter((y) => y.estado === k).map((y) => y.etapa).join(', ') || '—';
    const venceu = /^\d{2}\/\d{2}\/\d{4}$/.test(r.agendamento || '') && r.agendamento.split('/').reverse().join('') < new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' }).replace(/-/g, '');
    curto = `etapa ${r.etapa || '?'}${venceu ? ` — a data da assinatura (${r.agendamento}) já passou` : ''}`;
    txt = `${r.situacao || ''} / ${r.etapa || '?'}. Assinatura ${r.agendamento || '?'}${venceu ? ' ⚠️ JÁ PASSOU (precisa de nova data)' : ''} (limite ${r.limite || '?'}), 1º encargo ${r.primeiroEncargo || '?'}.\n✅ Prontas: ${de('finalizada')}\n▶️ Abertas: ${de('aberta')}\n🔒 Travadas: ${de('bloqueada')}${(r.documentos || []).length ? `\n📎 Documentos: ${(r.documentos as any[]).map((d) => `${String(d.nome).split(' ').slice(0, 2).join(' ')} ${d.docs.length}`).join(', ')}` : ''}`;
  } else if (b.passo === 'dadosAdicionais') { curto = `dados adicionais do imóvel ${r.salvo ? 'salvos' : 'conferidos'}`; txt = `Dados Adicionais do imóvel ${r.salvo ? 'SALVOS' : 'preenchidos (sem salvar)'}: ${Object.entries(r.feito || {}).map(([k, v]) => `${k} ${v}`).join('; ')}.${x.passo === 'complementar' && x.status === 'FILA' ? ' Agora a nova data de assinatura e os Valores de novo.' : ''}${av}`; }
  else if (b.passo === 'dadosParticipantes') {
    const fs = (r.feitos || []) as any[];
    const pend = fs.filter((y) => (y.pendentes || []).length);
    curto = `dados dos participantes ${r.salvo ? 'gravados' : 'preenchidos, sem gravar'}${pend.length ? ` — falta: ${pend.map((y) => String(y.nome || '').split(' ')[0]).join(', ')}` : ''}`;
    txt = `Dados dos participantes ${r.salvo ? 'GRAVADOS' : 'preenchidos (sem gravar)'}:\n${fs.map((y) => `• ${y.nome} (${y.papel}): ${Object.entries(y.campos || {}).map(([k, v]) => `${k} ${v}`).join('; ') || '—'}${(y.pendentes || []).length ? `\n   ⚠️ ${y.pendentes.join('; ')}` : ''}${(y.vazios || []).length ? `\n   campos obrigatórios vazios: ${y.vazios.join(', ')}` : ''}${y.salvo ? ' ✅ gravado' : ''}`).join('\n')}${av}`;
  }
  else if (b.passo === 'financiamentosAtivos') { curto = r.salvo ? 'Financiamentos Ativos pesquisados' : r.naoFeita ? 'Financiamentos Ativos: pesquisa ainda não feita' : 'Financiamentos Ativos lidos'; txt = `${curto}.${av}${tela?.texto ? `\n\n${tela.texto.slice(0, 2500)}` : ''}`; }
  else if (b.passo === 'pesquisaCadastral') { curto = r.salvo ? `pesquisa cadastral automática feita${(r.incompletas || []).length ? ` — mas ainda "Incompleta": ${(r.incompletas as string[]).join(' | ')}` : ''}` : 'pesquisa cadastral lida (nada feito)'; txt = `${curto}.${av}${tela?.texto ? `\n\n${tela.texto.slice(0, 2500)}` : ''}`; }
  else if (b.passo === 'pesquisaManual') {
    const f = (r.feito || {}) as { linhas?: any[]; pendentes?: string[] };
    curto = `pesquisa cadastral manual ${r.salvo ? 'GRAVADA' : 'preenchida, sem gravar'}${(f.pendentes || []).length ? ` — ${f.pendentes!.length} pendência(s)` : ''}`;
    txt = `Pesquisa cadastral manual (SICOW) ${r.salvo ? 'GRAVADA' : 'preenchida (sem gravar)'}:\n${(f.linhas || []).map((y) => `• ${y.linha}: ${y.situacao}, ${y.data}`).join('\n')}${(f.pendentes || []).length ? `\n⚠️ ${f.pendentes!.join('; ')}` : ''}${av}${tela?.texto ? `\n\n${tela.texto.slice(0, 1500)}` : ''}`;
  }
  else if (b.passo === 'validacaoProposta') {
    curto = r.parouNaPergunta ? `Validação da Proposta: parou na pergunta do SIOPI` : `Validação da Proposta ${r.salvo ? 'revalidada' : 'lida'}${r.erroDaPagina ? ` — ${String(r.erroDaPagina).slice(0, 100)}` : ''}`;
    txt = `${curto}.${r.parouNaPergunta ? `\nPergunta: ${r.parouNaPergunta}` : ''}${r.erroDaPagina ? `\nSIOPI: ${r.erroDaPagina}` : ''}${av}${tela?.texto ? `\n\n${tela.texto.slice(0, 3500)}` : ''}`;
  }
  else if (b.passo === 'reservaOrcamentaria') {
    curto = r.parouNaPergunta ? 'Reserva Orçamentária: parou na pergunta do SIOPI' : `Reserva Orçamentária ${r.salvo ? `solicitada (${r.botao || 'botão'})` : 'lida'}`;
    txt = `${curto}.${r.parouNaPergunta ? `\nPergunta: ${r.parouNaPergunta}` : ''}${av}${tela?.texto ? `\n\n${tela.texto.slice(0, 3000)}` : ''}`;
  }
  else if (b.passo === 'encaminhamento') {
    curto = 'Encaminhamento lido (nada enviado)';
    if (r.clicou) curto = `Encaminhamento: cliquei o link da Validação${r.erroDaPagina ? ' — o SIOPI recusou' : r.formulario ? ' — formulário aberto, nada enviado' : ''}`;
    if (r.encaminhado) curto = `ENCAMINHADA pra conformidade: ${(r.feito || {}).destino || ''} / ${(r.feito || {}).motivo || ''}`;
    txt = `${curto}${r.via ? ` — ${r.via}` : ''}.${r.erroDaPagina ? `\nO SIOPI respondeu: ${r.erroDaPagina}` : ''}${r.dialogo ? `\nJanela: ${r.dialogo}` : ''}${av}${tela?.texto ? `\n\n${tela.texto.slice(0, 2500)}` : ''}`;
  }
  else if (b.passo === 'convenio') {
    const f = (r.feito || {}) as { campos?: Record<string, string>; pendentes?: string[] };
    curto = `Convênio ${r.excluido ? 'EXCLUÍDO' : r.semConvenio ? 'não estava na proposta' : r.salvo ? 'GRAVADO' : r.jaGravado ? (r.autorizacao ? 'já gravado — Autorização Gerencial lida' : 'já gravado (lido)') : 'preenchido, sem gravar'}${(f.pendentes || []).length ? ` — falta: ${f.pendentes!.join('; ')}` : ''}`;
    txt = `${curto}: ${Object.entries(f.campos || {}).map(([k, v]) => `${k} ${v}`).join('; ')}.${av}${tela?.texto ? `\n\n${tela.texto.slice(0, 2500)}` : ''}`;
  }
  else if (b.passo === 'sictd') {
    const f = (r.feito || {}) as Record<string, string>;
    curto = r.salvo ? `SICTD: apertei Próximo — ${r.mudou ? `abriu "${r.titulo || 'a tela seguinte'}"` : 'a tela não mudou'}` : 'SICTD: dossiê preenchido e conferido (nada criado)';
    txt = `${curto}: ${Object.entries(f).map(([k, v]) => `${k} ${v}`).join('; ')}.${r.dialogo ? `\nJanela: ${r.dialogo}` : ''}${r.toast ? `\nAviso do SICTD: ${r.toast}` : ''}${av}${tela?.texto ? `\n\n${tela.texto.slice(0, 3500)}` : ''}`;
  }
  else if (b.passo === 'sictdDocs') {
    const cli = (r.cliente?.feito || {}) as Record<string, string>;
    const its = (Array.isArray(r.itens) ? r.itens : []) as any[];
    const rot: Record<string, string> = { ANEXADO: '✅ anexado', JA_TINHA: '✅ já estava', CONFERIDO: '☑️ tipo existe', ERRO: '❌' };
    curto = r.salvo ? 'SICTD: DOSSIÊ SALVO — continuar a transmissão em Pendências' : ok ? 'SICTD: Dados do Cliente e documentos conferidos (nada subiu)' : `SICTD: parou — ${b.erro || 'erro'}`;
    txt = `${curto}.\nDados do Cliente: ${Object.entries(cli).map(([k, v]) => `${k} ${v}`).join('; ') || '—'}${r.cliente?.erro ? ` ⚠️ ${r.cliente.erro}` : ''}\n${its.map((i) => `• ${i.nome}${i.quem ? ` (${i.quem})` : ''}: ${rot[i.resultado] || i.resultado}${i.paginas ? ` (${i.paginas} pág.)` : ''}${i.erro ? ` ${i.erro}` : ''}`).join('\n')}${r.popup ? `\n\nSICTD: ${r.popup}` : ''}${r.toast ? `\nAviso do SICTD: ${r.toast}` : ''}${av}${tela?.texto && !r.salvo ? `\n\n${tela.texto.slice(0, 2000)}` : ''}`;
  }
  else if (b.passo === 'checklist') { curto = r.salvo ? 'checklist validado — veja o resultado no card' : r.nunca ? 'checklist ainda não validado' : 'checklist lido'; txt = `Checklist de documentos ${r.salvo ? 'VALIDADO' : r.nunca ? 'ainda sem nenhuma validação' : 'lido (já tem validação)'}.${av}${tela?.texto && !r.nunca ? `\n\n${tela.texto.slice(0, 3000)}` : ''}`; }
  else { curto = r.existe ? 'avaliação da operação (PF3) na proposta' : 'ainda sem a avaliação da operação (PF3)'; txt = r.existe ? `Avaliação da Operação (PF3) ${r.recuperada ? 'RECUPERADA do SIRIC' : 'já está na proposta'}.${tela?.texto ? `\n\n${tela.texto.slice(0, 2500)}` : ''}` : 'a proposta ainda não tem a Avaliação da Operação (PF3). Ela é feita no SIRIC; depois o CRM recupera.'; }
  if (b.passo === 'validacaoProposta' && x.passo === 'complementar' && x.pedidoEm === agora && Array.isArray(x.autoComplementar)) {
    const fx = `a validação pediu a Situação Especial ${x.autoComplementar.join(', ')} → regravando o Complementar com ela (depois Valores e checklist)`;
    curto = `${curto} → ${fx}`; txt = `${txt}\n\n🔁 ${fx}`;
  }
  const fsx = (x.fluxoSicli || {}) as Cf;
  if (['convenio', 'checklist', 'validacaoProposta'].includes(b.passo) && fsx.at === agora) {
    const fx = fsx.fase === 'excluir' ? 'SICLI "CPF não localizado" depois do convênio → excluindo o convênio pra sanear as pendências (regra do Fabio 10/12)'
      : fsx.fase === 'validar' ? 'convênio excluído → Valores, checklist e revalidação sem ele'
      : fsx.fase === 'pendencias' ? `sem o convênio, faltam (impeditivo): ${((fsx.pendencias || []) as string[]).join(' | ')} — sanear e depois incluir o convênio de novo`
      : fsx.fase === 'reincluir' ? 'sem impeditivos → incluindo o convênio de novo (depois Complementar com a 132, Valores e checklist)'
      : fsx.fase === 'pronto' ? 'convênio de volta → revalidando'
      : fsx.fase === 'fim' ? (((fsx.impeditivos || []) as string[]).length ? `convênio de volta; ainda impeditivo: ${(fsx.impeditivos as string[]).join(' | ')}` : `convênio de volta${fsx.sicliNoFim ? '; o SICLI voltou a acusar (não impede)' : ''} — pronta pra encaminhar à conformidade`) : '';
    if (fx) { curto = `${curto} → ${fx}`; txt = `${txt}\n\n🔁 ${fx}`; }
  }
  if (b.passo === 'checklist' && ok && x.passo === 'validacaoProposta' && x.pedidoEm === agora) txt = `${txt}\n\n🔁 Dossiê Digital incluído → Validação da Proposta (depois: encaminhar à conformidade, só com o OK do Fabio).`;
  if (b.passo === 'validacaoProposta' && ok) {
    // Ícone ico-erro-x (legenda do SIOPI: "impeditivo"); o do parecer de conformidade e a própria legenda não contam (Windson 11/12).
    const imp = (((b.resultado || {}).icones || []) as { img?: string; texto?: string }[]).filter((i) => /ico-erro-x/.test(String(i.img)) && !/parecer de conformidade|impeditivas para encaminhamento|^Item de verifica/i.test(String(i.texto || ''))).map((i) => String(i.texto || '').trim().slice(0, 160));
    // Fabio 14/12 (Windson): na prática o que TRAVA o encaminhamento é a RESERVA ORÇAMENTÁRIA (inexistente ou com valor divergente); a pesquisa cadastral
    // (CADIN) é do roteiro e se faz antes. E-mail, conta no SICLI, cadastro no SICAQ etc. o SIOPI marca com o mesmo ícone, mas não travam.
    const trava = imp.filter((y) => /reserva or[çc]ament|RESERVADO NO OR[ÇC]AMENTO/i.test(y));
    const roteiro = imp.filter((y) => /Pesquisa Cadastral/i.test(y));
    const resto = imp.filter((y) => !trava.includes(y) && !roteiro.includes(y));
    const bl = (t: string, l: string[]) => (l.length ? `${t}\n${l.map((y) => `• ${y}`).join('\n')}` : '');
    txt = `${txt}\n\n${[
      trava.length ? bl('Trava o encaminhamento à conformidade ("finalizar o SIOPI", Fabio 11/12):', trava) : 'Reserva orçamentária OK — nada trava o encaminhamento à conformidade (só com o OK do Fabio).',
      bl('Fazer antes (roteiro): pesquisa cadastral automática (CADIN) e a manual:', roteiro),
      bl('O SIOPI também aponta (não trava, Fabio 14/12):', resto),
    ].filter(Boolean).join('\n\n')}`;
  }
  await note(leadId, `🏠 SIOPI — proposta ${x.escolhida || ''} (${b.passo}): ${txt}`);
  // Checklist PENDENTE pelo "DOSSIE DIGITAL HABITACIONAL – Inexistente" (Fabio 11/12): falta CRIAR o Dossiê Digital. O CRM monta o PDF na pasta principal e confere na tela;
  // gravar na proposta pede a autenticidade da equipe (ORIGINAL ou MO30595).
  if (b.passo === 'checklist' && ok && (b.resultado || {}).salvo && /PENDENTE\s*-\s*Inexistente[^\n]{0,60}DOSSIE DIGITAL HABITACIONAL/i.test(String(tela?.texto || '')) && x.status !== 'FILA'
    && !['DOCUMENTOS_SALVOS', 'DOCUMENTOS_CONFERIDOS'].includes(String(x.documentos?.resultado))) {
    pedirDocumentosSiopi(accountId, leadId, 'CRM (o checklist pede o Dossiê Digital)', {}).then((er) => (er ? note(leadId, `🏠 SIOPI — o checklist pede o Dossiê Digital, mas não montei: ${er}`) : undefined)).catch(() => {});
  }
  // SICTD com documentos (Fabio 10/12: "avisar por pop up ao colaborador"): o aviso vai pra quem pediu (o push aparece na tela do CRM e fica em Notificações).
  const porId = b.passo === 'sictdDocs' ? String((x.sictdDocs || {}).porId || '') : '';
  const titulo = b.passo === 'sictdDocs' ? `📁 ${leadName}: ${(b.resultado || {}).salvo ? 'dossiê SALVO no SICTD' : ok ? 'SICTD conferido' : 'SICTD parou'}` : `🏠 ${leadName}: proposta no SIOPI`;
  try { (require('./push.service') as typeof import('./push.service')).sendPushToAccount(accountId, { title: titulo, body: curto.slice(0, 160), leadId }, porId ? [porId] : undefined).catch(() => {}); } catch { /* só aviso */ }
}

const ocupada = (st: Cf) => (st.status === 'RODANDO' && st.inicio && Date.now() - Date.parse(st.inicio) < leaseDe(st)) || (st.status === 'FILA' && Date.now() - Date.parse(st.pedidoEm || '') < LEASE_MS);

/** Conta CAIXA "agência.operação.conta-dv" (Caixa Aqui). NSGD = operação de 4 dígitos (3701 conta corrente PF); SIDEC = 3 (001). Poupança: 013 / 1288. Pura. */
export function numeroDaConta(n: string): { agencia: string; operacao: string; conta: string; dv: string; tipo: 'SIDEC' | 'NSGD'; poupanca: boolean } | null {
  const m = String(n || '').trim().match(/^(\d{4})\.(\d{3,4})\.([\d.]+)-(\d)$/);
  if (!m) return null;
  return { agencia: m[1], operacao: m[2], conta: m[3].replace(/\D/g, ''), dv: m[4], tipo: m[2].length === 4 ? 'NSGD' : 'SIDEC', poupanca: ['013', '1288'].includes(m[2]) };
}
/** "Utilizar até a data definida" (Fabio 09/12): dia 01 do mês/ano da ÚLTIMA prestação = 1º encargo + (prazo − 1) meses. Pura. */
export function fimDoFinanciamento(primeiroEncargo: string, prazo: number): string | null {
  const m = String(primeiroEncargo || '').match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!m || !(prazo > 0)) return null;
  const k = Number(m[3]) * 12 + Number(m[2]) - 1 + Math.round(prazo) - 1;
  return `01/${String((k % 12) + 1).padStart(2, '0')}/${Math.floor(k / 12)}`;
}
const contaMascarada = (c: NonNullable<ReturnType<typeof numeroDaConta>>) => `ag. ${c.agencia}, op. ${c.operacao} (${c.tipo}), final ${c.conta.slice(-3)}-${c.dv}`;

/** Conta pra RECEBER do vendedor (Fabio 09/12: "PRECISA ALTERAR PARA SIM E INSERIR A CONTA PARA O BENEFICIARIO"): lida pela IA no print/comprovante da pasta VENDEDOR.
 *  Só arquivos da pasta VENDEDOR com cara de dado bancário (nome) ou, sem nenhum assim, as imagens soltas de lá. null = não achou. */
async function contaDoVendedor(accountId: string, arquivos: { id: string; name: string; mimeType: string; path: string; createdTime: string }[]): Promise<{ banco: string; agencia: string; agenciaDv: string; conta: string; dv: string; tipo: string; titulares: string[]; arquivo: string } | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return null;
  const n = (x: string) => String(x || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase();
  const daPasta = arquivos.filter((a) => /VENDEDOR/.test(n(a.path)) && !/ANTIGO|DESNECESSARIO/.test(n(a.path)) && /^image\/|pdf/i.test(a.mimeType)).sort((a, b) => String(b.createdTime).localeCompare(String(a.createdTime)));
  const porNome = daPasta.filter((a) => /BANC|CONTA|PIX|DADOS|TED|DEPOSITO|PAGAMENTO/.test(n(a.name)) && !/CERTIDAO|MATRICULA|IPTU|ONUS/.test(n(a.name)));
  const ID = /^(CNH|RG|CIN|IDENTIDADE|CERTIDAO|CPF|COMPROVANTE DE (RESIDENCIA|ENDERECO)|MATRICULA|IPTU|ESCRITURA|PACTO|DECLARACAO|AVERBACAO)/;
  const cand = (porNome.length ? porNome : daPasta.filter((a) => /^image\//.test(a.mimeType) && !ID.test(n(a.name)))).slice(0, 6);
  const { downloadDriveFile } = await import('./google.service');
  const SYS = 'Você lê UM arquivo e diz se ele traz os dados de uma conta bancária pra receber dinheiro (print do app do banco, comprovante, cartão, contrato de conta). Devolva só JSON: {"temConta":true|false,"banco":"código de 3 dígitos","nomeBanco":"","agencia":"só dígitos, sem o dígito verificador","agenciaDv":"dígito da agência ou vazio","conta":"só dígitos, sem o dígito verificador","contaDv":"dígito da conta ou vazio (X vale)","tipo":"corrente|poupanca|pagamento|","titulares":["NOME COMPLETO"]}. Não invente: o que não estiver escrito fica vazio.';
  for (const f of cand) {
    try {
      const data = (await downloadDriveFile(accountId, f.id, f.mimeType)).toString('base64');
      const bloco = /pdf/i.test(f.mimeType) ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } } : { type: 'image', source: { type: 'base64', media_type: f.mimeType, data } };
      const res = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }, body: JSON.stringify({ model: 'claude-sonnet-5', max_tokens: 600, system: SYS, messages: [{ role: 'user', content: [bloco, { type: 'text', text: 'Leia o arquivo e devolva o JSON.' }] }] }) });
      if (!res.ok) continue;
      const j = (await res.json()) as { content: { type: string; text?: string }[] };
      const o = JSON.parse((j.content?.find((b) => b.type === 'text')?.text || '').match(/\{[\s\S]*\}/)?.[0] || '{}');
      const so = (v: unknown) => String(v ?? '').replace(/\D/g, '');
      if (!o.temConta || !so(o.agencia) || !so(o.conta)) continue;
      return { banco: so(o.banco).padStart(3, '0').slice(-3), agencia: so(o.agencia), agenciaDv: String(o.agenciaDv || '').replace(/[^0-9Xx]/g, '').toUpperCase().slice(0, 1), conta: so(o.conta), dv: String(o.contaDv || '').replace(/[^0-9Xx]/g, '').toUpperCase().slice(0, 1), tipo: String(o.tipo || ''), titulares: Array.isArray(o.titulares) ? o.titulares.map(String).slice(0, 3) : [], arquivo: f.name };
    } catch { /* próximo arquivo */ }
  }
  return null;
}

/** Dados de cada participante pro SIOPI (roteiro do Fabio 09/12). Compradores: subsídio FGTS Não, conta FGTS +3 anos Sim, IR = tem declaração na pasta. Titular da conta
 *  CAIXA: débito "até a data definida" (débito em conta e crédito rotativo) até 01/mês/ano do fim do financiamento; a conta vem do nº do Caixa Aqui no card ou da
 *  "Proposta de Abertura de Conta" na pasta; fora da lista do SIOPI a extensão inclui como conta nova (Fabio 09/12: "SE A CONTA ESTIVER NA PASTA, O CRM DEVE INSERIR").
 *  Vendedor titular da conta da pasta VENDEDOR: beneficiário do crédito SIM com essa conta. */
export async function dadosDosParticipantes(accountId: string, cf: Cf, st: Cf, fgts3: Record<string, string> = {}): Promise<{ dados: { pessoas: any[]; ate: string }; resumo: string[] } | string> {
  const docs = await import('./siopi-documentos.service');
  const pessoas = docs.pessoasDosDocumentos(cf);
  if (!pessoas.some((p) => p.papel === 'COMPRADOR')) return 'Sem os compradores com CPF na ficha';
  const ate = fimDoFinanciamento(String(st.complementar?.dados?.vencimento || ''), Number(st.valores?.dados?.prazo || 0));
  if (!ate) return 'Sem o 1º encargo (Complementar Dados) ou o prazo (Valores) pra calcular o fim do financiamento';
  if (!String(cf.link_pasta_drive || '').trim()) return 'O card não tem a pasta do Drive';
  const { extractFolderId, downloadDriveFile } = await import('./google.service');
  const { listar } = await import('./drive-de-fora.service');
  const arquivos = await listar(accountId, extractFolderId(String(cf.link_pasta_drive)));
  const plano = docs.planoDeDocumentos(arquivos as any, pessoas);
  const temIr = (cpf: string) => plano.itens.some((i) => i.grupo === 'ir' && i.cpf === cpf);
  const resumo: string[] = [];
  let conta = numeroDaConta(String(cf._caixaProdutos?.numeroConta || ''));
  let cpfConta = '';
  let corrente = true;
  if (!conta) {
    const f = arquivos.filter((a) => /^PROPOSTA ABERTURA DE CONTA CAIXA/i.test(a.name) && !/ANTIGOS/i.test(a.path) && /pdf/i.test(a.mimeType)).sort((a, b) => String(b.createdTime).localeCompare(String(a.createdTime)))[0];
    if (f) {
      const { paginasDoPdf } = await import('./caixa-assinaturas.service');
      const t = (await paginasDoPdf(await downloadDriveFile(accountId, f.id, f.mimeType))).join(' ').replace(/\s+/g, ' ');
      conta = numeroDaConta((t.match(/N[úu]mero da Conta:\s*(\d{4}\.\d{3,4}\.[\d.]+-\d)/i) || [])[1] || '');
      cpfConta = ((t.match(/CPF do Cliente:\s*([\d.\-]{11,14})/i) || [])[1] || '').replace(/\D/g, '');
      corrente = !/Tipo de Conta:\s*Poupan/i.test(t);
      if (conta) resumo.push(`• conta CAIXA lida na "${f.name}"`);
    }
  }
  if (!cpfConta) { const { titularDosProdutos } = await import('./caixa-produtos.service'); const t = titularDosProdutos(cf, cf._caixaProdutos?.ordem); if (!('erro' in t)) cpfConta = t.cpf; }
  if (conta && (conta.poupanca || !corrente)) return `A conta CAIXA do comprador é POUPANÇA (${contaMascarada(conta)}) — o roteiro não aceita poupança pro débito`;
  const titular = pessoas.find((p) => p.cpf === cpfConta && p.papel === 'COMPRADOR');
  if (conta && !titular) return 'A conta CAIXA não é de nenhum comprador da proposta';
  if (!conta) resumo.push('• ⚠️ sem a conta CAIXA do comprador (nº do Caixa Aqui no card ou a Proposta de Abertura de Conta na pasta)');
  // Vendedor beneficiário do crédito = o 1º titular da conta da pasta VENDEDOR (Fabio 09/12).
  const cv = pessoas.some((p) => p.papel === 'VENDEDOR') ? await contaDoVendedor(accountId, arquivos as any) : null;
  const nn = (x: string) => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
  const vend = pessoas.filter((p) => p.papel === 'VENDEDOR');
  const benef = cv ? (cv.titulares.map((t) => vend.find((v) => nn(v.nome) === nn(t) || (nn(t).split(' ')[0] === nn(v.nome).split(' ')[0] && nn(t).split(' ').slice(-1)[0] === nn(v.nome).split(' ').slice(-1)[0]))).find(Boolean) || null) : null;
  if (cv && !benef) resumo.push(`• ⚠️ a conta da pasta VENDEDOR ("${cv.arquivo}") é de ${cv.titulares.join(' e ') || 'titular não identificado'} — não bate com nenhum vendedor`);
  if (cv && /poupan/i.test(cv.tipo)) resumo.push('• ⚠️ a conta do vendedor é POUPANÇA');
  if (!cv && vend.length) resumo.push('• ⚠️ não achei a conta do vendedor na pasta VENDEDOR (print/comprovante com banco, agência e conta)');
  const out = pessoas.map((p) => ({
    cpf: p.cpf, nome: p.nome, papel: p.papel,
    ...(cv && benef && p.cpf === benef.cpf ? { credito: { banco: cv.banco, agencia: cv.agencia, agenciaDv: cv.agenciaDv, conta: cv.conta, dv: cv.dv, tipo: cv.tipo, inserir: true } } : {}),
    ir: temIr(p.cpf) ? 'S' : 'N', // a pergunta do IR aparece também pro vendedor (SIOPI 09/12)
    // FGTS +3 anos: Sim por padrão; a equipe marca Não por CPF (Fabio 09/12, João: o SIOPI recusa o Sim sem o PIS no cadastro CAIXA).
    ...(p.papel === 'COMPRADOR' ? { subsidio: 'N', fgts3: fgts3[p.cpf] === 'N' ? 'N' : 'S' } : {}),
    ...(conta && titular && p.cpf === titular.cpf ? { debito: { ate, agencia: conta.agencia, operacao: conta.operacao, conta: conta.conta, dv: conta.dv, tipo: conta.tipo, inserir: true } } : {}),
  }));
  for (const p of out) {
    const n = p.nome.split(' ')[0];
    resumo.push(p.papel === 'COMPRADOR'
      ? `• ${n} (comprador): subsídio FGTS Não; FGTS +3 anos ${(p as any).fgts3 === 'N' ? 'Não (marcado pela equipe)' : 'Sim'}; IR ${p.ir === 'S' ? 'Sim (tem a declaração na pasta)' : 'Não (sem declaração na pasta)'}${p.debito ? `; débito da prestação e crédito rotativo "até a data" ${ate}, conta ${contaMascarada(conta!)} (da lista do SIOPI ou incluída como conta nova)` : ''}`
      : `• ${n} (vendedor): IR ${p.ir === 'S' ? 'Sim' : 'Não'}; ${(p as any).credito ? `beneficiário do crédito SIM, conta banco ${cv!.banco} ag. ${cv!.agencia}${cv!.agenciaDv ? `-${cv!.agenciaDv}` : ''} ${cv!.tipo || ''} final ${cv!.conta.slice(-3)}${cv!.dv ? `-${cv!.dv}` : ''} (lida em "${cv!.arquivo}")` : 'beneficiário do crédito Não'}`);
  }
  return { dados: { pessoas: out, ate }, resumo };
}

/** Pede uma etapa de um passo só. Dados adicionais: as duas respostas são da EQUIPE; `novaData` refaz a data da assinatura e os Valores depois. Erro em texto. */
export async function pedirEtapaSiopi(accountId: string, leadId: string, por: string, passo: string, d: { porId?: string; salvar?: boolean; alterarEtapa?: boolean; pendenciaJudicial?: string; imovelFinanciado?: string; novaData?: boolean; fgts3?: Record<string, string>; convenio?: { codigo?: string; empresa?: string; ler?: string; trocar?: boolean; excluir?: boolean }; via?: string; abrir?: boolean; confirmar?: boolean; destino?: string; motivo?: string; atestos?: boolean; observacao?: string; modalidade?: string } = {}): Promise<string | null> {
  if (!ETAPAS_SIMPLES.includes(passo)) return 'Etapa desconhecida';
  const l = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { customFields: true } });
  if (!l) return 'Lead não encontrado';
  const st = (((l.customFields || {}) as Cf)._siopiProposta || {}) as Cf;
  if (!st.escolhida) return 'O card ainda não tem a proposta do SIOPI escolhida';
  if (ocupada(st)) return 'A extensão já está com a proposta deste card';
  // Encaminhamento pra conformidade: por ora SÓ LEITURA (enviar só com o OK do Fabio, e ainda não montado).
  const e: Cf = { salvar: !['situacao', 'encaminhamento'].includes(passo) && d.salvar === true, pedidoEm: new Date().toISOString(), por };
  if (passo === 'encaminhamento') {
    e.dados = { via: ['rapido', 'validacao'].includes(String(d.via)) ? d.via : 'menu', abrir: d.abrir === true, confirmar: d.confirmar === true,
      ...(d.confirmar ? { destino: String(d.destino || '').replace(/\D/g, '').slice(0, 6), motivo: String(d.motivo || '').replace(/\D/g, '').slice(0, 2), atestos: d.atestos === true, observacao: String(d.observacao || '').slice(0, 400) } : {}) };
    if (d.confirmar && (!e.dados.destino || !e.dados.motivo || !e.dados.atestos)) return 'Pra encaminhar: destino, motivo e as duas declarações do CCA (atestos) com o OK do Fabio';
    if (d.confirmar) await note(leadId, `🏠 SIOPI — proposta ${st.escolhida}: ENCAMINHAR pra conformidade pelo link da Validação da Proposta (${por}, com o OK do Fabio).`);
  }
  if (passo === 'sictd' || passo === 'sictdDocs') {
    // Dossiê já salvo no SICTD (vai pra Pendências): outro pedido com salvar criaria um 2º dossiê — continua na Pendência do SICTD.
    if (passo === 'sictdDocs' && e.salvar && (st.sictdDocs?.resultado?.salvo || st.sictdDocs?.loteId)) return `O dossiê deste card já foi salvo no SICTD${st.sictdDocs?.loteId ? ` (lote ${st.sictdDocs.loteId})` : ''} — continue pela Pendência do SICTD`;
    // SICTD (Fabio 10/12: "a extensão que irá digitar, já cria a extensão para criar"): depois do SIOPI encaminhado, a Captura de Dossiê no SICTD — convênio
    // 77001-9, "Dossiê CCA - Habitacional" / "Carta de Crédito SBPE", CPF do PROPONENTE da proposta + "Contrato Habitacional e DV" (o N° do Contrato do SIOPI,
    // 13 dígitos). Sem `salvar` a extensão só preenche e confere; com `salvar` aperta Próximo (cria o dossiê) e traz a tela seguinte.
    const contrato = String(st.situacao?.resultado?.contrato || '').replace(/\D/g, '');
    if (contrato.length !== 13) return 'Sem o N° do Contrato da proposta (13 dígitos) — rode a Situação da proposta antes';
    const sem = (s: unknown) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim().toUpperCase();
    const prop = ((st.participantes?.lista || []) as any[]).find((p) => /^Proponente/i.test(String(p?.papel || '')));
    const comp = ((st.dadosParticipantes?.dados?.pessoas || []) as any[]).filter((p) => p.papel === 'COMPRADOR' && String(p.cpf || '').replace(/\D/g, '').length === 11);
    const quem = (prop && comp.find((p) => sem(p.nome) === sem(prop.nome))) || (prop && comp.find((p) => String(p.cpf).replace(/\D/g, '').slice(-2) === String(prop.cpf || '').replace(/\D/g, '').slice(-2))) || comp.find((p) => p.debito) || null;
    const cpf = String(quem?.cpf || cpfsDaProposta((l.customFields || {}) as Cf)[0] || '').replace(/\D/g, '');
    if (cpf.length !== 11) return 'Sem o CPF do proponente da proposta';
    // Fabio 10/12: "antes de iniciar o CRM precisa conferir se há todos os documentos no drive" — falta algo da lista dele → não começa e diz o que falta.
    const { conferirSictd } = await import('./sictd-documentos.service');
    const conf = await conferirSictd(accountId, leadId, por);
    if (typeof conf === 'string') return conf;
    if (conf.faltando.length) return `Falta no Drive (${conf.faltando.length}): ${conf.faltando.join('; ')}`;
    // Dados do Cliente (2º passo do dossiê): agência da proposta, dossiê comercial (conta/cartão assinados), Feirão não, valor da operação, imóvel novo/usado do SIOPI.
    const agencia = String(st.complementar?.dados?.unidadeCobranca?.pv || String(st.escolhida || '').split('.')[1] || '').replace(/\D/g, '');
    const valor = String(st.valores?.calculo?.valorOperacao || st.valores?.calculo?.financiamento || '');
    const vNum = typeof (st.valores?.calculo?.valorOperacao ?? st.valores?.calculo?.financiamento) === 'number' ? Number(st.valores.calculo.valorOperacao ?? st.valores.calculo.financiamento)
      : Number(valor.replace(/[^\d,.-]/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.'));
    const valorCentavos = Number.isFinite(vNum) && vNum > 0 ? String(Math.round(vNum * 100)) : '';
    if (passo === 'sictdDocs' && !valorCentavos) return 'Sem o valor da operação da proposta (rode os Valores no SIOPI antes)';
    const novo = /Residencial Novo|Im[óo]vel Novo/i.test(JSON.stringify(st.imovel || {})) ? 'sim' : 'não';
    // Modalidade do SICTD: SBPE por padrão; MCMV/FGTS/FS (Windson 14/12, NPMCMV - FS) vem da equipe (`modalidade`, o texto da opção na tela).
    e.dados = { convenio: '77001-9', processo: 'Dossiê CCA - Habitacional', modalidade: String(d.modalidade || '').trim() || 'Carta de Crédito SBPE', cpf, nome: quem?.nome || prop?.nome || '', contrato,
      cliente: { agencia, propostaComercial: conf.propostaComercial, feirao: 'Não', valor, valorCentavos, imovelNovo: novo } };
    e.porId = d.porId || null;
    e.itens = conf.itens.map((i) => ({ chave: i.chave, categoria: i.categoria, nome: i.nome, quem: i.quem, arquivos: i.arquivos.length }));
    if (e.salvar && passo === 'sictdDocs') await note(leadId, `🏠 SICTD — proposta ${st.escolhida}: Dados do Cliente + ${e.itens.length} tipos de documento → anexar e SALVAR O DOSSIÊ (Fabio 10/12) — ${por}.`);
    else if (e.salvar) await note(leadId, `🏠 SICTD — proposta ${st.escolhida}: criar o dossiê (Dossiê CCA - Habitacional / ${e.dados.modalidade}, proponente ${String(e.dados.nome).split(' ')[0] || '?'} CPF final ${cpf.slice(-2)}, contrato ${contrato}) — ${por}.`);
  }
  // "Atualizar Avaliação de Risco" no participante (Fabio 11/12, Marcos: "pode usar a existente, só atualiza a avaliação de risco nessa proposta lá em participante"):
  // a proposta do SIOPI ficou presa à avaliação de 12/11 (cancelada) e a válida é a de 24/11. Sem `salvar` só abre o detalhe do proponente e mapeia; com `salvar` clica.
  if (passo === 'atualizarAvaliacao') {
    const cf = (l.customFields || {}) as Cf;
    const cpf = cpfsDaProposta(cf)[0] || '';
    if (cpf.replace(/\D/g, '').length !== 11) return 'Sem o CPF do proponente';
    // `abrir` (11/12, Windson): abre a janela da avaliação só pra LER os valores da PF2 e fecha, sem atualizar.
    e.dados = { cpf: cpf.replace(/\D/g, ''), sicaq: String(cf.num_proposta || '').replace(/\D/g, ''), ...(d.abrir === true ? { ler: true } : {}) };
    if (d.abrir === true) e.salvar = false;
    await note(leadId, `🏠 SIOPI — proposta ${st.escolhida}: Atualizar Avaliação de Risco do proponente na fila (${por}, ${d.abrir === true ? 'só LER os valores da PF2' : e.salvar ? 'ATUALIZAR' : 'só abrir e mapear'})${e.dados.sicaq ? ` — a avaliação válida no card é a ${e.dados.sicaq}` : ''}.`);
  }
  // "Atualizar Cadastro" do proponente no SIOPI (Fabio 11/12, Windson: o PIS entrou no cadastro do Caixa Aqui → "ATUALIZA O CADASTRO NO SIOPI"): traz o SICLI de novo.
  if (passo === 'atualizarCadastro') {
    const cf = (l.customFields || {}) as Cf;
    const cpf = (cpfsDaProposta(cf)[0] || '').replace(/\D/g, '');
    if (cpf.length !== 11) return 'Sem o CPF do proponente';
    e.dados = { cpf };
    await note(leadId, `🏠 SIOPI — proposta ${st.escolhida}: Atualizar Cadastro (SICLI) do proponente na fila (${por}, ${e.salvar ? 'ATUALIZAR' : 'só abrir e mapear'}).`);
  }
  if (passo === 'dadosAdicionais') {
    const sn = (v: unknown) => v === 'S' || v === 'N';
    if (!sn(d.pendenciaJudicial) || !sn(d.imovelFinanciado)) return 'Responda as duas: existe pendência judicial no imóvel? O imóvel está financiado (ou quita contrato anterior)?';
    if (d.alterarEtapa && !d.salvar) return 'Voltar a etapa já altera a proposta — só com salvar';
    e.respostas = [{ nome: 'pendência judicial', rotulo: 'Pend[êe]ncia Judicial', valor: d.pendenciaJudicial }, { nome: 'imóvel financiado', rotulo: 'Aquisi[çc][ãa]o de Im[óo]vel Financiado', valor: d.imovelFinanciado }];
    e.alterarEtapa = d.alterarEtapa === true;
    if (d.novaData && d.salvar) { if (!st.complementar?.dados || !st.valores?.dados) return 'Sem o Complementar Dados/Valores anteriores pra refazer a data'; e.novaData = assinaturaDaProposta(limiteDaAssinatura(st)); }
  }
  if (passo === 'convenio') {
    // Convênio de redução de taxa no SBPE (Fabio 09/12): tipo 90 Débito em conta, pacote básico do titular da conta CAIXA (quem tem o débito), sem condição especial.
    const dono = ((st.dadosParticipantes?.dados?.pessoas || []) as any[]).find((p) => p.debito);
    const cv = d.convenio || {};
    e.dados = { tipo: '90', titularNome: dono?.nome || '', ...(cv.codigo ? { codigo: String(cv.codigo).replace(/\D/g, '').slice(0, 12) } : {}), ...(cv.empresa ? { empresa: String(cv.empresa).replace(/[^\d-]/g, '').slice(0, 20) } : {}), ...(cv.ler === 'autorizacao' ? { ler: 'autorizacao' } : {}), ...(cv.trocar === true ? { trocar: true } : {}), ...(cv.excluir === true ? { excluir: true } : {}) };
    if (cv.excluir && !e.salvar) return 'Excluir o convênio só com salvar';
    // Mexer no convênio gravado pede a proposta "Em Negociação" (10/12): com salvar, a extensão volta a etapa antes; os Valores de depois a levam de volta pra "Negociada".
    e.alterarEtapa = e.salvar === true;
  }
  if (passo === 'dadosParticipantes') {
    // A escolha do FGTS +3 anos fica no card: vale pras próximas rodadas.
    const fg: Record<string, string> = { ...(st.dadosParticipantes?.fgts3 || {}) };
    for (const [c, v] of Object.entries(d.fgts3 || {})) { const k = String(c).replace(/\D/g, ''); if (k.length === 11 && ['S', 'N'].includes(String(v))) fg[k] = String(v); }
    e.fgts3 = fg;
    const r = await dadosDosParticipantes(accountId, (l.customFields || {}) as Cf, st, fg);
    if (typeof r === 'string') return r;
    if (e.salvar && !r.dados.pessoas.some((p: any) => p.debito)) return `Sem a conta CAIXA do comprador pro débito — ${r.resumo.find((x) => /conta/i.test(x)) || 'abra a conta no Caixa Aqui primeiro'}`;
    e.dados = r.dados; e.resumo = r.resumo;
    // Proposta "Negociada" recusa o "Alterar" do participante (14/12, Windson): gravando, a extensão volta pra "Em Negociação"; os Valores de depois a levam de volta.
    e.alterarEtapa = e.salvar === true;
    await note(leadId, `🏠 SIOPI — proposta ${st.escolhida}: dados dos participantes na fila (${por}, ${e.salvar ? 'GRAVAR' : 'só conferir'}):\n${r.resumo.join('\n')}`);
  }
  await salvarP(leadId, (x) => { x.status = 'FILA'; x.passo = passo; x.pedidoEm = new Date().toISOString(); x.por = por; x.tentativas = 0; x[passo] = e; delete x.inicio; });
  if (e.salvar && passo !== 'sictd') await note(leadId, `🏠 SIOPI — proposta ${st.escolhida}: ${passo} na fila (${por}, GRAVAR)${e.novaData ? `; nova assinatura ${e.novaData}, 1º encargo ${mais30(e.novaData)}, e os Valores de novo` : ''}.`);
  return null;
}

/** Documentos da proposta. Sem `salvar`: lê a pasta, monta o plano e a extensão confere tudo sem gravar. Com `salvar`: grava o plano JÁ conferido, com a autenticidade da equipe. */
export async function pedirDocumentosSiopi(accountId: string, leadId: string, por: string, d: { salvar?: boolean; autenticidade?: string; emissoes?: Record<string, string>; tirar?: string[]; opcionais?: string[] } = {}): Promise<string | null> {
  const l = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { customFields: true } });
  if (!l) return 'Lead não encontrado';
  const cf = (l.customFields || {}) as Cf;
  const st = (cf._siopiProposta || {}) as Cf;
  if (!st.escolhida) return 'O card ainda não tem a proposta do SIOPI escolhida';
  if (ocupada(st)) return 'A extensão já está com a proposta deste card';
  if (d.salvar) {
    const dc = st.documentos || {};
    if (!['ORIGINAL', 'MO30595'].includes(String(d.autenticidade))) return 'Escolha a autenticidade: ORIGINAL (conferido com o original) ou MO30595 (cliente se responsabiliza)';
    const plano = ((dc.plano || []) as ItemPlano[]).filter((i) => !(d.tirar || []).includes(i.chave));
    if (!['DOCUMENTOS_CONFERIDOS', 'DOCUMENTOS_SALVOS'].includes(String(dc.resultado)) || !plano.length) return 'Confira os documentos antes (sem gravar)';
    const semData = plano.filter((i) => !i.emissao);
    if (semData.length) return `Sem a data de emissão: ${semData.map((i) => `${i.noTipo} de ${i.pessoa.split(' ')[0]}`).join('; ')}`;
    await salvarP(leadId, (x) => { x.status = 'FILA'; x.passo = 'documentos'; x.pedidoEm = new Date().toISOString(); x.por = por; x.tentativas = 0; x.documentos = { ...x.documentos, plano, salvar: true, autenticidade: d.autenticidade }; delete x.inicio; });
    await note(leadId, `🏠 SIOPI — proposta ${st.escolhida}: ${plano.length} documentos na fila pra GRAVAR (${por}), autenticidade: ${d.autenticidade === 'ORIGINAL' ? 'conferido com o original' : 'cliente se responsabiliza (MO30595)'}.`);
    return null;
  }
  if (!String(cf.link_pasta_drive || '').trim()) return 'O card não tem a pasta do Drive';
  if (st.complementar?.dados?.natoDigital !== 'S') return 'Só mapeei os tipos de documento da proposta Nato Digital';
  await salvarP(leadId, (x) => { x.status = 'LENDO'; x.passo = 'documentos'; x.pedidoEm = new Date().toISOString(); x.por = por; delete x.inicio; });
  (async () => {
    const { montarPlano, montarDossie } = await import('./siopi-documentos.service');
    const p = await montarPlano(accountId, cf, d.emissoes || {}, d.opcionais || []);
    const itens = p.itens.filter((i) => !(d.tirar || []).includes(i.chave));
    if (!itens.length) { await salvarP(leadId, (x) => { x.status = 'ERRO'; x.erro = 'não achei documento na pasta'; x.fim = new Date().toISOString(); }); return; }
    // Fabio 09/12: a fase Documentos é SÓ o Dossiê Digital — um PDF com tudo, salvo na pasta principal do cliente, anexado na Operação.
    const ds = await montarDossie(accountId, cf, itens, st.escolhida);
    await salvarP(leadId, (x) => { x.status = 'FILA'; x.pedidoEm = new Date().toISOString(); x.tentativas = 0; x.documentos = { plano: [ds.item], dentro: ds.dentro, dossie: { nome: ds.nome, paginas: ds.paginas, kb: ds.kb, link: ds.link }, faltando: p.faltando, lista: p.lista, antigos: p.antigos, salvar: false, pedidoEm: new Date().toISOString(), por }; });
  })().catch(async (e) => { await salvarP(leadId, (x) => { x.status = 'ERRO'; x.erro = `plano dos documentos: ${e?.message || e}`; }); });
  return null;
}
