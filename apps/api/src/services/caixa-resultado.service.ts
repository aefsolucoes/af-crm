import { prisma } from '../lib/prisma';
import { templateAtualizacaoDoLead } from './template-atualizacao';

/* Resultado da Avaliação de Risco da CAIXA. A tela do envio só dá o número da proposta (Fabio 01/11: "O RESULTADO NÃO SAI NESSA TELA, PRECISA CONSULTAR
 * DEPOIS" e "PARA CONSULTAR O RESULTADO, PRECISA VOLTAR NO MENU E IR EM FORMULÁRIOS ENVIADOS"): Consulta de Formulários Enviados → Buscar por CPF →
 * Consultar. A extensão Cadastro Caixa consulta pelo CPF do tomador e devolve a tela. 1ª fase: só sob pedido, e a tela vira nota pra mapear onde fica o
 * resultado. Fica em _caixaResultado, fora de _caixaCadastro (a fila do cadastro regrava aquela chave inteira). */

type Cf = Record<string, any>;
const LEASE_MS = 10 * 60_000;
// "Avaliação em Processamento" (Fabio 03/11): costuma virar resultado em 3–5 min — reconsulta em 3, 5, 10, 15 e 30 min e depois a cada 2 h; passou de 24 h
// nesse status, push pra equipe (uma vez por envio).
const PROCESSANDO_RE = /em processamento/i;
const RECONSULTA_MIN = [3, 5, 10, 15, 30, 120];

async function salvar(leadId: string, mut: (r: Cf) => void): Promise<void> {
  const l = await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true } });
  const r: Cf = { ...(((l?.customFields || {}) as Cf)._caixaResultado || {}) };
  mut(r);
  await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = jsonb_set(COALESCE("customFields", '{}'::jsonb), '{_caixaResultado}', ${JSON.stringify(r)}::jsonb, true) WHERE id = ${leadId}`;
}

/** `_caixaPropagacao` (fora de `_caixaResultado`, que a consulta regrava): reconsulta da propagação agendada depois da aprovação. */
export async function salvarPropagacao(leadId: string, mut: (r: Cf) => void): Promise<void> {
  const l = await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true } });
  const r: Cf = { ...(((l?.customFields || {}) as Cf)._caixaPropagacao || {}) };
  mut(r);
  await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = jsonb_set(COALESCE("customFields", '{}'::jsonb), '{_caixaPropagacao}', ${JSON.stringify(r)}::jsonb, true) WHERE id = ${leadId}`;
}

/** Tomador da avaliação = 1º participante da ficha de cadastro. */
function tomador(cf: Cf): { nome: string; cpf: string } | null {
  // O tomador da avaliação é quem tem a MAIOR renda (Fabio 02/11) — o mesmo critério do envio (participantesDaAvaliacao), não o 1º da ficha.
  const cc = require('./caixa-cadastro.service') as typeof import('./caixa-cadastro.service');
  const t = cc.participantesDaAvaliacao(cc.participantesDa(cf)).tomador;
  if (t) return { nome: String(t.nome || ''), cpf: String(t.cpf || '').replace(/\D/g, '') };
  const ps: any[] = Array.isArray(cf._fichaCadastral?.participantes) ? cf._fichaCadastral.participantes : [];
  const p = ps.find((x, i) => (Number(x?.ordem) || i + 1) === 1);
  if (p) return { nome: String(p.nome || ''), cpf: String(p.cpf || '').replace(/\D/g, '') };
  // Sem ficha de cadastro (Fabio 14/11, botão "Consultar aprovação na CAIXA" em card que rodou direto no Caixa Aqui): o 1º participante do card.
  const cpf1 = String(cf.cpf_1 || '').replace(/\D/g, '');
  return cpf1.length === 11 ? { nome: String(cf.participante_1 || ''), cpf: cpf1 } : null;
}

/** Botão/pedido "consultar o resultado": só pra avaliação já ENVIADA à CAIXA pelo CRM. Erro em texto quando não dá.
 *  `foraDoCrm` (Fabio 12/11, Marcos: "já rodei o crédito na CAIXA, pede pra extensão fazer a consulta pra registrar as condições"): a avaliação foi rodada
 *  direto no Caixa Aqui, o card não sabe dela — consulta do mesmo jeito (Formulários Enviados pelo CPF) e o resultado SÓ é registrado (nota + card + push):
 *  nada de refazer na PRICE, aviso ao cliente ou Perdidos sozinho, porque o CRM não sabe com que dados ela foi rodada. */
export async function pedirConsultaResultado(accountId: string, leadId: string, por: string, opts: { foraDoCrm?: boolean } = {}): Promise<string | null> {
  const l = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { customFields: true, pipeline: { select: { department: { select: { name: true } } } } } });
  if (!l) return 'Lead não encontrado';
  const cf = (l.customFields || {}) as Cf;
  if (!opts.foraDoCrm && !/^ENVIADA/i.test(String(cf._caixaCadastro?.avaliacao?.status || ''))) return 'A Avaliação de Risco deste card ainda não foi enviada à CAIXA';
  if (tomador(cf)?.cpf.length !== 11) return 'Sem o CPF do tomador na ficha de cadastro';
  // A extensão escolhe a linha pelo produto (garantia → Home Equity; vazio → habitação): sem avaliação no card, vai o do setor.
  const produtoSetor = /home|garantia/i.test(l.pipeline?.department?.name || '') ? '11 - EGI (garantia)' : '';
  await salvar(leadId, (r) => {
    r.status = 'FILA'; r.pedidoEm = new Date().toISOString(); r.por = por; r.tentativas = 0; delete r.inicio;
    if (opts.foraDoCrm) { r.foraDoCrm = true; r.produto = produtoSetor; } else { delete r.foraDoCrm; delete r.produto; }
  });
  return null;
}

/** Avaliação de Risco rodada DE NOVO (Fabio 03/11, Jézer/Fernanda depois da autorização do PV): o resultado da anterior sai de cena — já foi pro histórico da
 *  avaliação (`_caixaCadastro.avaliacao.anteriores`, pedirAvaliacao) — e a consulta de Formulários Enviados volta a rodar depois do novo envio (rota /avaliacao →
 *  pedirConsultaResultado). A chave continua no card (o "crédito já rodado" segue valendo) e o pvAviso fica (histórico do aviso ao cliente). Sem resultado → nada. */
export async function reiniciarResultado(leadId: string): Promise<void> {
  const l = await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true } });
  if (!((l?.customFields || {}) as Cf)._caixaResultado) return;
  await salvar(leadId, (r) => {
    const anterior = r.status && r.status !== 'AGUARDANDO_NOVA_AVALIACAO' ? { status: String(r.status).slice(0, 300), fim: r.fim || null } : r.anterior || null;
    for (const k of Object.keys(r)) if (k !== 'pvAviso') delete r[k];
    r.status = 'AGUARDANDO_NOVA_AVALIACAO';
    r.desde = new Date().toISOString();
    if (anterior) r.anterior = anterior;
  });
}

/** Próxima consulta de resultado pra extensão (a fila da CAIXA chama quando não há consulta/cadastro/avaliação). FILA, RODANDO largada há mais de 10 min
 *  (até 3 tentativas), ou "Em Processamento" com a reconsulta vencida (sem `processando` = de antes da regra: reconsulta já). */
export async function proximaConsultaResultado(accountId: string) {
  const agora = new Date().toISOString();
  const ids = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM "Lead" WHERE "accountId" = ${accountId} AND status = 'OPEN' AND archived = false
      AND ("customFields"->'_caixaResultado'->>'status' IN ('FILA', 'RODANDO')
        OR ("customFields"->'_caixaResultado'->>'status' ILIKE '%em processamento%'
          AND COALESCE("customFields"->'_caixaResultado'->'processando'->>'proximaEm', "customFields"->'_caixaResultado'->>'fim', '') <= ${agora}))
    ORDER BY "customFields"->'_caixaResultado'->>'pedidoEm' ASC LIMIT 10`;
  for (const { id } of ids) {
    const l = await prisma.lead.findUnique({ where: { id }, select: { name: true, customFields: true } });
    const cf = (l?.customFields || {}) as Cf;
    const r = cf._caixaResultado || {};
    if (r.status === 'RODANDO' && !(r.inicio && Date.now() - Date.parse(r.inicio) > LEASE_MS && (r.tentativas || 0) < 3)) continue;
    const t = tomador(cf);
    if (!t || t.cpf.length !== 11) continue;
    await salvar(id, (x) => { x.status = 'RODANDO'; x.inicio = new Date().toISOString(); x.tentativas = (x.tentativas || 0) + 1; });
    return { tipo: 'consultarAvaliacao', leadId: id, leadName: l!.name, ordem: 1, nome: t.nome, cpf: t.cpf, produto: String((r.foraDoCrm ? r.produto : cf._caixaCadastro?.avaliacao?.produto) || ''), ...(r.foraDoCrm ? { foraDoCrm: true } : {}) }; // foraDoCrm: a extensão abre o detalhe também na aprovada (condições); produto: a extensão lê a linha dele (uma avaliação lista vários produtos)
  }
  // Depois: reconsulta só da PROPAGAÇÃO (Fabio 18/11: "pode demorar um pouco para aparecer se realmente continua propagada ou não propagada… uns 10 min após a
  // aprovação do crédito, mas a extensão da caixa não pode ficar travada por conta disso") — trabalho próprio na fila, sem esperar nada.
  const pr = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM "Lead" WHERE "accountId" = ${accountId} AND status = 'OPEN' AND archived = false
      AND (("customFields"->'_caixaPropagacao'->>'status' = 'AGENDADA' AND "customFields"->'_caixaPropagacao'->>'em' <= ${agora})
        OR ("customFields"->'_caixaPropagacao'->>'status' = 'RODANDO' AND "customFields"->'_caixaPropagacao'->>'inicio' <= ${new Date(Date.now() - LEASE_MS).toISOString()}))
    ORDER BY "customFields"->'_caixaPropagacao'->>'em' ASC LIMIT 5`;
  for (const { id } of pr) {
    const l = await prisma.lead.findUnique({ where: { id }, select: { name: true, customFields: true } });
    const cf = (l?.customFields || {}) as Cf;
    if (['FILA', 'RODANDO'].includes(String(cf._caixaResultado?.status || ''))) continue; // a consulta normal vem antes
    const t = tomador(cf);
    const pg = (cf._caixaPropagacao || {}) as Cf;
    if (!t || t.cpf.length !== 11 || (pg.tentativas || 0) >= 4) { await salvarPropagacao(id, (x) => { x.status = 'PAROU'; x.fim = new Date().toISOString(); }); continue; }
    await salvarPropagacao(id, (x) => { x.status = 'RODANDO'; x.inicio = new Date().toISOString(); x.tentativas = (x.tentativas || 0) + 1; });
    return { tipo: 'consultarAvaliacao', leadId: id, leadName: l!.name, ordem: 1, nome: t.nome, cpf: t.cpf, produto: String(cf._caixaCadastro?.avaliacao?.produto || ''), soPropagacao: true };
  }
  return null;
}

/** Tela da Consulta de Formulários Enviados que a extensão devolveu: guarda, anota no card e avisa por push. */
export async function gravarConsultaResultado(accountId: string, leadId: string, bruto: { status: string; texto: string }): Promise<void> {
  // "Aprovada e Não Propagada" é só "Aprovada" (Fabio 03/11: "não é para mandar aprovada e não propagada, apenas aprovada") — no card, na nota, no push e nos avisos.
  const soAprovada = (t: string) => String(t || '').replace(/aprovada e n[aã]o propagada/gi, 'Aprovada');
  const r = { status: soAprovada(bruto.status), texto: soAprovada(bruto.texto) };
  // Propagada? (Fabio 18/11: "aprovada e propagada" = o SIOPI já criou a proposta; "não propagada" = não criou — "ele pode verificar isso quando aprovar o crédito").
  // Lido do texto ORIGINAL (o `soAprovada` apaga o "não propagada").
  const brutoTxt = `${bruto.status}\n${bruto.texto}`;
  const propagada = /aprovad[ao]\s+e\s+n[aã]o\s+propagad/i.test(brutoTxt) ? false : /aprovad[ao]\s+e\s+propagad/i.test(brutoTxt) ? true : null;
  const l = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { name: true, customFields: true } });
  if (!l) return;
  // Resultado da reconsulta só da PROPAGAÇÃO (a consulta normal não está rodando): grava a propagação e mais nada — nada de aviso, PRICE, Perdidos.
  const cf0 = (l.customFields || {}) as Cf;
  if (cf0._caixaPropagacao?.status === 'RODANDO' && !['FILA', 'RODANDO'].includes(String(cf0._caixaResultado?.status || ''))) {
    const ainda = propagada !== true && (cf0._caixaPropagacao.tentativas || 0) < 4; // não leu (null) também tenta de novo
    const proxima = new Date(Date.now() + (cf0._caixaPropagacao.tentativas >= 2 ? 30 : 15) * 60_000).toISOString();
    await salvarPropagacao(leadId, (x) => { x.ultima = { at: new Date().toISOString(), propagada, status: String(bruto.status || '').slice(0, 200) }; if (propagada === true || !ainda) { x.status = 'FEITA'; x.fim = new Date().toISOString(); } else { x.status = 'AGENDADA'; x.em = proxima; } delete x.inicio; });
    if (propagada === true) {
      await salvar(leadId, (x) => { x.propagada = true; });
      await (require('./siopi-proposta.service') as typeof import('./siopi-proposta.service')).aoAprovarCaixa(accountId, leadId, true).catch((e) => console.error('[CAIXA propagação → SIOPI]', e?.message));
    } else if (!ainda) await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `🏠 SIOPI: reconferi o Caixa Aqui ${cf0._caixaPropagacao.tentativas || 0} vezes depois da aprovação e a avaliação continua "${propagada === false ? 'Aprovada e NÃO Propagada' : String(bruto.status || '').slice(0, 120)}" — a proposta não foi criada no SIOPI pelo Caixa Aqui.` } }).catch(() => {});
    return;
  }
  const { sendPushToAccount } = require('./push.service') as typeof import('./push.service');
  if (PROCESSANDO_RE.test(r.status)) { await gravarProcessando(accountId, leadId, l.name, (l.customFields || {}) as Cf, r); return; }
  const foraDoCrm = ((l.customFields || {}) as Cf)._caixaResultado?.foraDoCrm === true;
  await salvar(leadId, (x) => { x.status = r.status; x.fim = new Date().toISOString(); x.ultimaTela = String(r.texto || '').slice(0, 3000); delete x.processando; if (propagada !== null) x.propagada = propagada; });
  await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `🏦 Resultado da Avaliação de Risco CAIXA (Formulários Enviados): ${r.status}${foraDoCrm ? '\n(avaliação rodada direto no Caixa Aqui, fora do CRM: só registrei aqui — o cliente NÃO foi avisado e nada foi refeito sozinho)' : ''}\n\n${String(r.texto || '').slice(0, 3500)}` } }).catch(() => {});
  await propostaValidaNoCard(leadId, r).catch((e) => console.error('[CAIXA proposta válida → card]', e?.message));
  if (foraDoCrm) {
    const { userId } = (await prisma.lead.findUnique({ where: { id: leadId }, select: { userId: true } })) || {};
    sendPushToAccount(accountId, { title: `🏦 ${l.name}: resultado da avaliação CAIXA`, body: r.status.slice(0, 120), leadId }, userId ? [userId] : undefined).catch(() => {});
    return;
  }
  // "TR/PRICE - Prazo superior ao máximo permitido" (Fabio 12/11, Isidro: "SAC e PRICE 420, se retornar com o erro, faz em 360"): refaz a mesma proposta só com o
  // prazo em 360, uma vez por proposta, com envio.
  if (/prazo superior ao m[aá]ximo permitido/i.test(`${r.status}\n${r.texto}`)) {
    const cfp = ((await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true } }))?.customFields || {}) as Cf;
    const proposta = propostaDa(String(r.texto || '')) || '?';
    const av = cfp._caixaCadastro?.avaliacao as Cf | undefined;
    if (cfp._caixaResultado?.prazo360 !== proposta && !(av?.ajuste?.prazo && Number(av.ajuste.prazo) <= 360)) {
      await salvar(leadId, (x) => { x.prazo360 = proposta; });
      const { pedirAvaliacao } = require('./caixa-cadastro.service') as typeof import('./caixa-cadastro.service');
      const amort = String(av?.amortizacao || '').toUpperCase();
      const erro = await pedirAvaliacao(accountId, leadId, 'automático (prazo recusado → 360)', { enviar: true, denovo: true, construcaoConferida: true, ajuste: { prazo: 360, ...(amort === 'SAC' || amort === 'PRICE' ? { amortizacao: amort } : {}) } }).catch((e: any) => e?.message || 'erro');
      await prisma.note.create({ data: { leadId, type: 'COMMENT', content: erro ? `⚠️ A CAIXA recusou o prazo (proposta ${proposta}) e não consegui pedir de novo em 360 meses: ${erro}` : `🔁 A CAIXA recusou o prazo da proposta ${proposta} ("Prazo superior ao máximo permitido"): o CRM refaz a mesma proposta em 360 meses.` } }).catch(() => {});
      if (!erro) return;
    }
  }
  if (CONDICIONADA_RE.test(r.status)) await tratarCondicionada(accountId, leadId, l.name, String(r.texto || '')).catch((e) => console.error('[CAIXA condicionada]', e?.message));
  else if (APROVADA_RE.test(r.status) && !/n[aã]o aprovad/i.test(r.status)) {
    await tratarAprovadaNaPrice(accountId, leadId, l.name, String(r.texto || '')).catch((e) => console.error('[CAIXA aprovada na PRICE]', e?.message));
    await marcarAvisoAprovada(accountId, leadId, l.name, String(r.texto || '')).catch((e) => console.error('[CAIXA aprovada → simulação]', e?.message));
    if (propagada !== null) await (require('./siopi-proposta.service') as typeof import('./siopi-proposta.service')).aoAprovarCaixa(accountId, leadId, propagada).catch((e) => console.error('[CAIXA aprovada → SIOPI]', e?.message));
  }
  // "2ª autorização do PV" (Fabio 01/11): o cliente rodou crédito mais de uma vez, com correspondentes diferentes — o colaborador pede a autorização à agência.
  if (PV_RE.test(`${r.status}\n${r.texto}`)) {
    // 1ª ou 2ª autorização, com o motivo da CAIXA ("Grupo Fam. Alt.", "Renda Alterada" — Fabio 02/11: a renda/o grupo familiar mudou desde a avaliação em outro correspondente).
    const motivoPv = ((/([^\n]*autoriza[cç][aã]o do PV[^\n]*)/i.exec(`${r.status}\n${r.texto}`) || [])[1] || '').replace(/^.*?(RESULTADO:[^—]*—\s*)/, '').trim();
    // Fabio 02/11: com autorização do PV NÃO se avisa mais o cliente — só push pro COLABORADOR responsável pelo card (sem responsável, pra conta), uma vez por proposta.
    const proposta = (/C[oó]digo Proposta\s*\t?\s*(\d{5,})/i.exec(r.texto) || /Proposta\s+(\d{5,})/i.exec(r.texto) || [])[1] || '?';
    const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { userId: true, customFields: true } });
    if ((lead?.customFields as Cf | null)?._caixaResultado?.pvAviso?.proposta === proposta) return;
    await salvar(leadId, (x) => { x.pvAviso = { status: 'SO_EQUIPE', proposta, at: new Date().toISOString() }; });
    await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `⚠️ A CAIXA pede AUTORIZAÇÃO DO PV (agência)${motivoPv ? ` — "${motivoPv}"` : ''} na proposta ${proposta}: o cliente já rodou crédito em outro correspondente e os dados mudaram desde então (renda/grupo familiar) — não é nome sujo. Solicite a autorização à agência para seguir com a avaliação. O cliente NÃO é avisado (Fabio 02/11).` } }).catch(() => {});
    sendPushToAccount(accountId, { title: `⚠️ ${l.name}: pedir autorização à agência (PV)`, body: (motivoPv || 'A CAIXA pede a autorização do PV').slice(0, 120), leadId }, lead?.userId ? [lead.userId] : undefined).catch(() => {});
    return;
  }
  sendPushToAccount(accountId, { title: `🏦 ${l.name}: resultado da avaliação CAIXA`, body: r.status.slice(0, 120), leadId }).catch(() => {});
}

/** Nº da proposta APROVADA lida em Formulários Enviados → card (Fabio 11/12, Marcos: "era só pedir ao CRM para consultar a proposta válida" + "adiciona essa
 *  função"). O card seguia com a de 12/11 (cancelada) e a válida era a de 24/11, rodada à mão. Só com o card seguindo pela CAIXA; cancelada/erro/não aprovada não troca. */
export function propostaValidaDaConsulta(r: { status: string; texto: string }): string {
  if (!APROVADA_RE.test(r.status) || /n[aã]o aprovad|cancelad|condicionad/i.test(r.status)) return '';
  return propostaDa(String(r.texto || ''));
}
async function propostaValidaNoCard(leadId: string, r: { status: string; texto: string }): Promise<void> {
  const proposta = propostaValidaDaConsulta(r);
  if (!proposta) return;
  const l = await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true } });
  const cf = (l?.customFields || {}) as Cf;
  if (cf._fhChosen?.bank !== 'CAIXA' && !/caixa/i.test(String(cf.instituicao || ''))) return;
  const antes = String(cf.num_proposta || '').replace(/\D/g, '');
  if (antes === proposta) return;
  const fh = cf._fhChosen?.bank === 'CAIXA' ? { ...cf._fhChosen, proposta } : null;
  await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = COALESCE("customFields", '{}'::jsonb) || ${JSON.stringify({ num_proposta: proposta, ...(fh ? { _fhChosen: fh } : {}) })}::jsonb, "updatedAt" = NOW() WHERE id = ${leadId}`;
  await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `🏦 Nº da proposta CAIXA no card: ${proposta} (a avaliação aprovada em Formulários Enviados)${antes ? ` — antes ${antes}` : ''}.` } });
}

// ─── "Avaliação Condicionada" (Fabio 03/11) ───
// A CAIXA aprova só uma parcela menor ("Valor da prestação Possível"). O CRM calcula o crédito máximo com essa parcela pela conta do simulador do site
// (HE: taxa da CAIXA por faixa — 20,75% a.a. até R$ 150 mil, 16,2012% acima — com o IOF de 3,4813% somado à base; FH: 10,92% a.a., sem IOF), na Price no
// prazo máximo (240 meses no HE, 360 no FH, sem olhar a idade).
// - Abaixo do mínimo (HE R$ 50 mil, FH R$ 100 mil): avisa o cliente que a parcela aprovada não dá o mínimo (mesmo caminho do aviso do PV: 07h–21h, conversa
//   fechada → template e o texto quando ele responder). Sem outra aprovação → Perdidos. Com aprovação em outro banco (Fabio 03/11, Jézer: "primeiro pergunta
//   se ele deseja seguir com as outras aprovações; se ele não quiser, aí move para perdido") → o aviso termina com "Você deseja seguir com o crédito aprovado?"
//   e o "não" dele leva pra Perdidos (IA da conversa).
// - No mínimo ou acima: "SEMPRE QUE RETORNAR CONDICIONADA … RODE NA PRICE … ALTERAR APENAS O VALOR DA PARCELA E DEPOIS COLOCA PARA APROVAR" — a extensão
//   reabre a proposta, troca a prestação pela possível e a amortização pra PRICE e envia; a consulta do resultado roda sozinha. Aprovou → avisa o cliente só
//   do valor liberado ("NÃO ENTRO EM DETALHES, APENAS SE O CLIENTE QUESTIONAR"). Voltou condicionada de novo → equipe.
const CONDICIONADA_RE = /condicionad/i;
const APROVADA_RE = /aprovad/i;
const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const numeroBr = (v: unknown) => { const t = String(v ?? '').replace(/[^\d.,]/g, ''); return Number(t.includes(',') ? t.replace(/\./g, '').replace(',', '.') : t) || 0; };
const propostaDa = (texto: string) => (/C[oó]digo Proposta\s*\t?\s*(\d{5,})/i.exec(texto) || /Proposta\s+(\d{5,})/i.exec(texto) || [])[1] || '';
const AVISO_NO_CARD: Record<string, string> = { SEGURADO: 'aviso ao cliente segurado até a simulação', PENDING: 'aviso ao cliente na fila', TEMPLATE: 'template enviado, o aviso sai quando ele responder', ENVIADO: 'cliente avisado', FALHOU: 'aviso não saiu, texto pronto nas anotações' };

/** Crédito (líquido) que a parcela paga na Price — prazo da tela da CAIXA quando houver, senão o máximo. Pura. */
export function creditoMaximoPelaParcela(parcela: number, he: boolean, prazo?: number | null): number {
  const n = Math.min(prazo && prazo > 0 ? prazo : 999, he ? 240 : 360);
  const price = (taxaAnual: number) => { const i = taxaAnual / 12 / 100; return (parcela * (1 - Math.pow(1 + i, -n))) / i; };
  if (!he) return price(10.92);
  const liquido = (taxaAnual: number) => price(taxaAnual) / (1 + 3.4813 / 100);
  const faixaCheia = liquido(20.75);
  return faixaCheia > 150_000 ? liquido(16.2012) : faixaCheia;
}

export function textoCondicionada(saudacao: string, c: { parcela: number; minimo: number; he: boolean; motivo: boolean; seguir?: boolean }): string {
  const { SEGUIR_APROVADO_Q } = require('./ai-auto-reply.service') as typeof import('./ai-auto-reply.service');
  return `Oi${saudacao ? ` ${saudacao}` : ''}, tudo bem? Saiu a resposta da CAIXA: ela aprovou uma parcela de no máximo ${brl(c.parcela)} por mês${c.motivo ? ', por causa de outros compromissos financeiros no seu nome (na CAIXA ou em outros bancos)' : ''}. Com essa parcela, o ${c.he ? 'crédito' : 'financiamento'} ficaria bem abaixo do mínimo de R$ ${c.minimo / 1000} mil, então não conseguimos seguir pela CAIXA neste momento.${c.seguir ? `\n\nMas as outras aprovações que conseguimos pra você continuam valendo. ${SEGUIR_APROVADO_Q}` : ''}`;
}

export function textoLiberado(saudacao: string, c: { valor: number; he: boolean }): string {
  return `Oi${saudacao ? ` ${saudacao}` : ''}, tudo bem? Boa notícia: a CAIXA aprovou o seu ${c.he ? 'crédito' : 'financiamento'} no valor de ${brl(c.valor)}.`;
}

/** Condições pelo simulador do site pra um valor (líquido no Home Equity): taxa da CAIXA da faixa, PRICE, IOF somado à base no HE — a mesma conta de
 *  creditoMaximoPelaParcela, ao contrário (Fabio 11/11: "o CRM faz a simulação no site e coloca os dados naquela frase de aprovação que já temos"). Pura. */
export function simulacaoSiteCaixa(valor: number, he: boolean, prazo: number): { taxaAnual: number; parcela: number } {
  const taxaAnual = !he ? 10.92 : valor > 150_000 ? 16.2012 : 20.75;
  const i = taxaAnual / 12 / 100;
  const n = Math.min(prazo > 0 ? prazo : 999, he ? 240 : 360);
  const base = he ? valor * (1 + 3.4813 / 100) : valor;
  return { taxaAnual, parcela: Math.round(((base * i) / (1 - Math.pow(1 + i, -n))) * 100) / 100 };
}

/** Aviso da CAIXA aprovada na PRICE no formato do aviso de aprovação de sempre ("✅ Crédito aprovado!" + "📋 Resumo da proposta" — renderApprovalText), com os
 *  números do simulador do site. Sem dizer que é estimativa (Fabio 11/11: "não é uma simulação oficial e também não precisa informar isso ao cliente"). */
export function textoAprovadoCaixa(c: { valor: number; he: boolean; prazo: number; desejado?: number | null; nome?: string | null }): string {
  const { renderApprovalText } = require('./approval-notice.service') as typeof import('./approval-notice.service');
  const sim = simulacaoSiteCaixa(c.valor, c.he, c.prazo);
  const taxa = `${sim.taxaAnual.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}% a.a. + TR`;
  return renderApprovalText([{
    instituicao: 'CAIXA', valor: brl(c.valor), liquido: c.he, prazo: `${Math.min(c.prazo, c.he ? 240 : 360)} meses`, taxa, primeiraParcela: brl(sim.parcela),
    ...(c.desejado && c.desejado > c.valor ? { pedido: brl(c.desejado) } : {}), ...(c.nome ? { nome: c.nome } : {}),
  }]);
}

async function tratarCondicionada(accountId: string, leadId: string, nome: string, texto: string): Promise<void> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { userId: true, status: true, customFields: true, pipeline: { select: { departmentId: true } } } });
  const cf = (lead?.customFields || {}) as Cf;
  const proposta = propostaDa(texto) || '?';
  const nota = (content: string) => prisma.note.create({ data: { leadId, type: 'COMMENT', content } }).catch(() => {});
  const { sendPushToAccount } = require('./push.service') as typeof import('./push.service');
  const pushEquipe = (title: string, body: string) => sendPushToAccount(accountId, { title, body, leadId }, lead?.userId ? [lead.userId] : undefined).catch(() => {});
  const m = /presta[cç][aã]o\s+poss[ií]vel\s*\t?\s*(?:R\$\s*)?([\d.]+,\d{2})/i.exec(texto);
  if (!m) {
    await nota(`🟡 CAIXA condicionada (proposta ${proposta}), mas não achei o "Valor da prestação Possível" na tela. Confira no Caixa Aqui. O cliente NÃO foi avisado.`);
    return;
  }
  const parcela = Number(m[1].replace(/\./g, '').replace(',', '.'));
  const ant = cf._caixaResultado?.condicionada as Cf | undefined;
  if (ant?.proposta === proposta && ant?.parcela === parcela && ant?.status !== 'SO_EQUIPE') return; // a mesma resposta já foi tratada (consulta repetida)
  // Fabio 18/11: "o CRM deve gravar a parcela condicionada no card do cliente também" — Primeira e Última parcela do card (Price: parcela fixa).
  { const nao = await gravarParcelaNoCard(leadId, cf, parcela).catch((e) => e?.message || 'erro'); if (nao) await nota(`🟡 CAIXA condicionada: a parcela de ${brl(parcela)} NÃO foi gravada no card — ${nao}.`); }
  const av = (cf._caixaCadastro?.avaliacao || {}) as Cf;
  const he = /garantia|EGI/i.test(`${av.produto || ''} ${texto}`);
  const minimo = he ? 50_000 : 100_000;
  const credito = creditoMaximoPelaParcela(parcela, he);
  const conta = `a parcela possível de ${brl(parcela)} paga no máximo uns ${brl(Math.floor(credito / 100) * 100)} de ${he ? 'crédito' : 'financiamento'} (Price em ${he ? 240 : 360} meses, com a taxa da CAIXA do simulador do site${he ? ' e o IOF' : ''}; sem contar o limite de idade)`;
  const base = { proposta, parcela, credito: Math.round(credito), minimo, he, motivo: /compromissos financeiros/i.test(texto), at: new Date().toISOString() };
  if (credito < minimo) {
    const { temAprovacao } = require('./caixa-screening.service') as typeof import('./caixa-screening.service');
    const seguir = await temAprovacao(leadId, cf);
    await salvar(leadId, (x) => { x.condicionada = { ...base, status: 'PENDING', ...(seguir ? { seguir: true } : {}) }; });
    await nota(`🟡 CAIXA condicionada (proposta ${proposta}): ${conta}, abaixo do mínimo de R$ ${minimo / 1000} mil. O CRM avisa o cliente que a parcela aprovada não dá o mínimo${seguir ? ' e, como ele tem aprovação em outro banco, pergunta se deseja seguir com o crédito aprovado (o "não" leva pra Perdidos)' : ' e o card vai pra Perdidos'}.`);
    if (seguir || lead?.status !== 'OPEN') return;
    const motivo = `CAIXA condicionada: a parcela aprovada (${brl(parcela)}) não alcança o mínimo de R$ ${minimo / 1000} mil`;
    const { updateLead } = require('./lead.service') as typeof import('./lead.service');
    const { moveLeadToPerdidos } = require('./named-pipeline.service') as typeof import('./named-pipeline.service');
    await updateLead(leadId, accountId, { status: 'LOST', lostReason: motivo });
    await moveLeadToPerdidos({ accountId, leadId, departmentId: lead.pipeline?.departmentId, byName: 'Assistente IA', userId: null, motivo });
    return;
  }
  // Já refeita na PRICE pra esta proposta: só conta se a extensão confirmou a troca (ajuste.aplicado); sem a confirmação, refaz mais 1 vez e depois é com a equipe.
  const mesmaProposta = !!av.ajuste && String(av.ajuste.de || '') === proposta;
  const tentativa = mesmaProposta ? Number(av.ajuste.tentativa) || 1 : 0;
  if (mesmaProposta && (av.ajuste.aplicado || tentativa >= 2)) {
    await salvar(leadId, (x) => { x.condicionada = { ...base, status: 'SO_EQUIPE' }; });
    await nota(av.ajuste.aplicado
      ? `🟡 CAIXA voltou CONDICIONADA de novo (proposta ${proposta}), mesmo refeita na PRICE com a prestação de ${brl(Number(av.ajuste.prestacao))}: agora a parcela possível é ${brl(parcela)}. O CRM não refaz de novo sozinho — veja com a agência. O cliente NÃO foi avisado.`
      : `🟡 CAIXA condicionada (proposta ${proposta}): pedi 2 vezes pra extensão refazer na PRICE com a prestação de ${brl(Number(av.ajuste.prestacao))} e ela não confirmou a troca na tela. Refaça você no Caixa Aqui. O cliente NÃO foi avisado.`);
    pushEquipe(`🟡 ${nome}: CAIXA condicionada de novo`, av.ajuste.aplicado ? `Mesmo na PRICE: parcela possível ${brl(parcela)}. Ver com a agência.` : 'A extensão não trocou a prestação: refazer à mão.');
    return;
  }
  const { pedirAvaliacao } = require('./caixa-cadastro.service') as typeof import('./caixa-cadastro.service');
  const em = new Date().toISOString();
  const via = 'regra do Fabio 03/11: condicionada → refaz na PRICE com a prestação possível';
  const erro = await pedirAvaliacao(accountId, leadId, 'automático (condicionada → PRICE)', { enviar: true, denovo: true, ajuste: { prestacao: parcela, amortizacao: 'PRICE', de: proposta, credito: Math.round(credito), tentativa: tentativa + 1 }, autorizacao: { por: 'automático', em, enviar: true, denovo: true, via } });
  if (erro) {
    await salvar(leadId, (x) => { x.condicionada = { ...base, status: 'SO_EQUIPE' }; });
    await nota(`🟡 CAIXA condicionada (proposta ${proposta}): ${conta}. Não consegui pedir a avaliação de novo na PRICE: ${erro}. O cliente NÃO foi avisado.`);
    pushEquipe(`🟡 ${nome}: CAIXA condicionada`, `Parcela ${brl(parcela)}: não consegui refazer na PRICE sozinho.`);
    return;
  }
  await nota(`🟡 CAIXA condicionada (proposta ${proposta}): ${conta}. Refazendo na PRICE com essa prestação pra aprovar; o resultado sai na consulta.`);
}

/** Parcela da CAIXA nos campos do card (Primeira/Última parcela — Price, parcela fixa). Proposta de OUTRO banco escolhida no card (instituição) fica com as
 *  parcelas dela: devolve o motivo e não grava. Só as duas chaves, por SQL (customfields-write-race). */
async function gravarParcelaNoCard(leadId: string, cf: Cf, parcela: number): Promise<string | null> {
  if (!(parcela > 0)) return 'parcela vazia';
  const inst = String(cf.instituicao || '').trim();
  if (inst && !/caixa/i.test(inst)) return `a proposta escolhida no card é do ${inst}, e as parcelas do card são as dela`;
  const v = String(Math.round(parcela * 100) / 100);
  await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = jsonb_set(jsonb_set(COALESCE("customFields", '{}'::jsonb), '{primeira_parcela}', to_jsonb(${v}::text), true), '{ultima_parcela}', to_jsonb(${v}::text), true) WHERE id = ${leadId}`;
  return null;
}

/** Aprovada depois de refeita na PRICE com a prestação possível: guarda o valor liberado (simulação da Price com o prazo da tela, até o valor pedido) e o
 *  aviso ao cliente vai pra fila — só o valor, sem detalhes (Fabio 03/11). */
async function tratarAprovadaNaPrice(accountId: string, leadId: string, nome: string, texto: string): Promise<void> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { userId: true, customFields: true } });
  const cf = (lead?.customFields || {}) as Cf;
  const aj = cf._caixaCadastro?.avaliacao?.ajuste as Cf | undefined;
  if (!aj) return;
  const proposta = propostaDa(texto) || String(aj.de || '?');
  const ant = cf._caixaResultado?.condicionada as Cf | undefined;
  if (ant?.tipo === 'liberado' && ant?.proposta === proposta) return;
  const he = /garantia|EGI/i.test(`${cf._caixaCadastro?.avaliacao?.produto || ''} ${texto}`);
  const prazoTela = Number((/Prazo\s*\(Meses\)\s*\t?\s*(\d+)/i.exec(texto) || [])[1]) || null;
  const prazo = Math.min(prazoTela || 999, he ? 240 : 360);
  const parcela = Number(aj.prestacao);
  const desejado = numeroBr(cf.valor_credito);
  const estimado = creditoMaximoPelaParcela(parcela, he, prazo);
  const valor = Math.floor(Math.min(estimado, desejado > 0 ? desejado : Infinity) / 1000) * 1000;
  // Fabio 11/11 (substitui o "PRECISAMOS DA SIMULAÇÃO ANTES DE PASSAR O RESULTADO" de 03/11): "Pode encaminhar a aprovação para o cliente de acordo com o
  // simulador do nosso site. Não é uma simulação oficial e também não precisa informar isso ao cliente." — o aviso vai pra fila (avisarCondicionadaCliente) com o
  // valor da conta do simulador do site, sem dizer que é estimativa.
  await salvar(leadId, (x) => { x.condicionada = { tipo: 'liberado', status: 'PENDING', proposta, parcela, valor, prazo, he, desejado: desejado || null, at: new Date().toISOString() }; });
  if (parcela > 0) await gravarParcelaNoCard(leadId, cf, parcela).catch(() => null); // a mesma parcela, agora aprovada na Price (Fabio 18/11)
  await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `✅ CAIXA APROVOU na PRICE com a prestação de ${brl(parcela)} (proposta ${proposta}). Pela conta do simulador do site (Price em ${prazo} meses, taxa da CAIXA${he ? ' e IOF' : ''}), libera uns ${brl(valor)}${desejado > valor ? ` — o pedido era ${brl(desejado)}` : ''}. O aviso de aprovação vai ao cliente com o PDF da simulação oficial da CAIXA e os números dela (Fabio 13/11); se a simulação não sair, vai só o resumo com os números do simulador do site (Fabio 11/11, sem dizer que é estimativa). Se ele disser que simulou no site e deu valor ou parcela maior, a IA não responde e você recebe um push.` } }).catch(() => {});
  const { sendPushToAccount } = require('./push.service') as typeof import('./push.service');
  sendPushToAccount(accountId, { title: `✅ ${nome}: CAIXA aprovou na PRICE`, body: `Uns ${brl(valor)} pelo simulador do site · aviso ao cliente na fila`, leadId }, lead?.userId ? [lead.userId] : undefined).catch(() => {});
}

/** Linha do resultado no bloco CAIXA do card (Fabio 03/11: "registrar no card, colocar condicionado e o valor da parcela"): a parcela possível, se dá o
 *  mínimo, o valor liberado depois da PRICE e como está o aviso ao cliente. Condicionada é resultado final: não volta pra fila de consulta. Pura. */
export function resultadoNoCard(res: Cf | null | undefined): string | null {
  if (!res?.status) return null;
  res = { ...res, status: String(res.status).replace(/aprovada e n[aã]o propagada/gi, 'Aprovada') };
  const c = res.condicionada as Cf | undefined;
  const aviso = c ? AVISO_NO_CARD[c.status] : '';
  if (c?.tipo === 'liberado') return `Aprovada na PRICE (parcela de ${brl(Number(c.parcela))}): libera uns ${brl(Number(c.valor))}${aviso ? ` · ${aviso}` : ''}`;
  if (!c || !CONDICIONADA_RE.test(String(res.status))) return String(res.status).slice(0, 200);
  if (c.credito >= c.minimo) return `Condicionada: parcela de ${brl(Number(c.parcela))} (dá até uns ${brl(Math.floor(c.credito / 1000) * 1000)})`;
  return `Condicionada: parcela de ${brl(Number(c.parcela))}, não dá o mínimo de R$ ${Number(c.minimo) / 1000} mil${aviso ? ` · ${aviso}` : ''}`;
}

/** Aviso ao cliente da condicionada (não dá o mínimo) ou do valor liberado na PRICE (poller de 1 min, junto do aviso do PV). STOP total → texto pronto pra equipe. */
export async function avisarCondicionadaCliente(accountId: string, leadId: string, io?: any): Promise<void> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { name: true, customFields: true } });
  const cf = (lead?.customFields || {}) as Cf;
  const c = cf._caixaResultado?.condicionada as Cf | undefined;
  if (!lead || !c || (c.status !== 'PENDING' && c.status !== 'TEMPLATE')) return;
  const { callableFirstName } = require('../lib/text') as typeof import('../lib/text');
  const saudacao = callableFirstName(cf.falando_com, cf.nome_social_1, cf.participante_1, lead.name) || '';
  const liberado = c.tipo === 'liberado';
  // Aprovada na PRICE (Fabio 11/11): o aviso de aprovação de sempre com os números do simulador do site; "Aprovado no nome de" só quando o tomador não é o 1º.
  const tomadorCx = liberado ? (() => { const cc = require('./caixa-cadastro.service') as typeof import('./caixa-cadastro.service'); return cc.participantesDaAvaliacao(cc.participantesDa(cf)).tomador; })() : null;
  const construcaoCx = liberado && !c.he && (require('./construcao-fh.service') as typeof import('./construcao-fh.service')).ehConstrucaoFh('', cf);
  const texto = (liberado ? textoAprovadoCaixa({ valor: Number(c.valor), he: !!c.he, prazo: Number(c.prazo) || (c.he ? 240 : 360), desejado: Number(c.desejado) || null, nome: tomadorCx && Number(tomadorCx.ordem) !== 1 ? String(tomadorCx.nome || '') || null : null }) : textoCondicionada(saudacao, { parcela: Number(c.parcela), minimo: Number(c.minimo), he: !!c.he, motivo: !!c.motivo, seguir: !!c.seguir })) + (construcaoCx ? `\n\n${PERGUNTA_PROJETO_PREFEITURA}` : '');
  const rotulo = liberado ? 'CAIXA aprovada na PRICE' : 'CAIXA condicionada';
  const nota = (content: string) => prisma.note.create({ data: { leadId, type: 'COMMENT', content } }).catch(() => {});
  const { sendPushToAccount } = require('./push.service') as typeof import('./push.service');
  const falhou = async (porque: string) => {
    await salvar(leadId, (x) => { x.condicionada = { ...(x.condicionada || {}), status: 'FALHOU' }; });
    await nota(`⚠️ ${rotulo}: ${porque}. Avise você o cliente. Texto pronto:\n“${texto}”`);
    sendPushToAccount(accountId, { title: `⚠️ ${lead.name}: avisar o cliente (${rotulo})`, body: 'Texto pronto na anotação.', leadId }).catch(() => {});
  };
  if (cf._autoPaused) return falhou('o card está em STOP TOTAL, então o CRM não mandou sozinho');
  // Modo teste da CAIXA no card (Fabio 11/11, gravação do vídeo: "não precisa mandar nenhuma msg para ele ainda, como é um teste"): nada vai ao cliente.
  if (cf._caixaTeste) { await salvar(leadId, (x) => { x.condicionada = { ...(x.condicionada || {}), status: 'TESTE' }; }); await nota(`🧪 ${rotulo}: card em MODO TESTE da CAIXA — o aviso NÃO foi ao cliente. Texto que iria:\n“${texto}”`); return; }
  const { inNoticeWindow, whatsappWindowOpen } = require('./approval-notice.service') as typeof import('./approval-notice.service');
  if (!inNoticeWindow()) return;
  const msg = require('./message.service') as typeof import('./message.service');
  if (await whatsappWindowOpen(leadId)) {
    // Aprovada na PRICE (Fabio 13/11, Isidro: "deveria ter encaminhado a simulação a ele" — saiu só o texto): a mensagem de aprovação vai com o PDF da simulação
    // oficial da CAIXA, pelo caminho do botão "PDF" (números do simulador da CAIXA). Simulação que não sair → o texto de 11/11 (simulador do site), sem PDF.
    if (liberado && !c.semSimulacao && (await avisoComSimulacao(accountId, leadId, c)) === 'ESPERA') return;
    const env = await msg.sendOutboundWhatsApp({ accountId, leadId, content: texto, io });
    if (!env.success) return; // tenta no próximo minuto
    await salvar(leadId, (x) => { x.condicionada = { ...(x.condicionada || {}), status: 'ENVIADO', enviadoAt: new Date().toISOString() }; if (construcaoCx) x.projetoPrefeitura = { perguntadoAt: new Date().toISOString() }; });
    await nota(liberado ? `📨 Avisei o cliente que a CAIXA aprovou ${brl(Number(c.valor))} (sem detalhes).` : '📨 Avisei o cliente que a CAIXA aprovou uma parcela pequena demais, que não dá o mínimo, e que não dá pra seguir pela CAIXA agora.');
    return;
  }
  if (c.status === 'PENDING') {
    const t = await msg.sendOutboundWhatsAppTemplate({ accountId, leadId, ...(await templateAtualizacaoDoLead(leadId, saudacao || 'cliente')), io });
    if (!t.success) return falhou(`a conversa está fechada e o template de atualização não saiu (${t.error})`);
    await salvar(leadId, (x) => { x.condicionada = { ...(x.condicionada || {}), status: 'TEMPLATE', templateAt: new Date().toISOString() }; });
    await nota(`📨 ${rotulo}: conversa fechada, mandei o template de atualização. O aviso ao cliente sai quando ele responder.`);
    return;
  }
  if (c.templateAt && Date.now() - Date.parse(c.templateAt) > 48 * 3600_000) return falhou('o cliente não respondeu ao template em 48 h');
}

/** Aprovada na PRICE com a conversa aberta: pede a simulação oficial (FH_CAIXA, IA) e o PDF sai com a mensagem de aprovação (simulacao-caixa.prontaComPdf marca
 *  ENVIADO). 'ESPERA' = pedida ou rodando (o poller volta no próximo minuto); 'TEXTO' = não deu (QR desconectado, simulador parou, mais de 20 min) → manda o texto. */
async function avisoComSimulacao(accountId: string, leadId: string, c: Cf): Promise<'ESPERA' | 'TEXTO'> {
  const nota = (content: string) => prisma.note.create({ data: { leadId, type: 'COMMENT', content } }).catch(() => {});
  const semPdf = async (porque: string) => {
    await salvar(leadId, (x) => { x.condicionada = { ...(x.condicionada || {}), semSimulacao: true }; });
    await nota(`⚠️ CAIXA aprovada na PRICE: a simulação oficial da CAIXA não saiu (${porque}) — o aviso de aprovação vai sem o PDF, com os números do simulador do site.`);
    return 'TEXTO' as const;
  };
  if (c.simDocId) {
    const r = await prisma.simulationDocRequest.findUnique({ where: { id: String(c.simDocId) }, select: { status: true, createdAt: true, detail: true } });
    if (r?.status === 'DONE') { // o PDF já foi com a mensagem (prontaComPdf grava ENVIADO + os números); garante o status pra o poller largar
      await salvar(leadId, (x) => { if (x.condicionada?.status !== 'ENVIADO') x.condicionada = { ...(x.condicionada || {}), status: 'ENVIADO', enviadoAt: x.condicionada?.enviadoAt || new Date().toISOString() }; });
      return 'ESPERA';
    }
    if (r && ['REQUESTED', 'RUNNING', 'READY'].includes(r.status) && Date.now() - r.createdAt.getTime() < 20 * 60_000) return 'ESPERA';
    return semPdf(r?.status === 'FAILED' ? String(r.detail || 'falhou').slice(0, 200) : 'demorou mais de 20 min');
  }
  const sd = require('./simulation-doc.service') as typeof import('./simulation-doc.service');
  const out = await sd.requestSimulationDocs(prisma as any, { accountId, leadId, institutions: ['FH_CAIXA'], source: 'AI' }).catch((e: any) => ({ created: [] as { id: string }[], erro: e?.message }));
  const docId = out.created[0]?.id;
  if (!docId) return semPdf((out as any).erro || 'já havia um PDF da CAIXA sendo gerado pra este card');
  // Uma gravação só (corrida no customFields): o pedido do aviso + qual pedido é o dele.
  const fresh = ((await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true } }))?.customFields || {}) as Cf;
  const fr = fresh._caixaResultado || {};
  await prisma.lead.update({ where: { id: leadId }, data: { customFields: { ...fresh, _caixaSimulacao: { ...(fresh._caixaSimulacao || {}), avisoAprovacao: String(c.proposta || '?') }, _caixaResultado: { ...fr, condicionada: { ...(fr.condicionada || {}), simDocId: docId } } } as any } });
  const st = (await prisma.simulationDocRequest.findUnique({ where: { id: docId }, select: { status: true, detail: true } }));
  if (st?.status === 'FAILED') return semPdf(String(st.detail || 'falhou').slice(0, 200)); // ex.: WhatsApp do código (QR) desconectado
  await nota(`✅ CAIXA aprovada na PRICE (proposta ${c.proposta || '?'}): pedi a simulação no simulador da CAIXA — a mensagem de aprovação vai ao cliente junto com o PDF.`);
  return 'ESPERA';
}

/** CONSTRUÇÃO NA CAIXA (Fabio 14/11): "sempre que aprovar um cliente na CAIXA para construção o CRM deve perguntar quando ele terá o projeto aprovado pela
 *  prefeitura, pois a contratação só ocorre após esse projeto aprovado; ele fala mais ou menos a data e a IA coloca para Venda Futura falar com ele nessa data".
 *  Vai no fim do aviso de aprovação (PDF da simulação ou texto) e marca `_caixaResultado.projetoPrefeitura.perguntadoAt`. */
export const PERGUNTA_PROJETO_PREFEITURA = '🏗️ Como é uma construção, a CAIXA só faz a contratação depois que o projeto da obra estiver aprovado pela prefeitura. Você tem uma previsão de quando o projeto vai ser aprovado?';
export const MOTIVO_PROJETO_PREFEITURA = 'PROJETO_PREFEITURA';

/** Bloco pra IA: construção aprovada na CAIXA esperando o projeto da prefeitura — a data que o cliente der vira a retomada da Venda Futura; na retomada, pergunta se
 *  o projeto já foi aprovado. '' se não for o caso. Pura. */
export function aiProjetoPrefeituraContext(cf: Cf): string {
  const pp = cf._caixaResultado?.projetoPrefeitura as Cf | undefined;
  const motivo = cf._vendaFuturaMotivo === MOTIVO_PROJETO_PREFEITURA;
  if ((!pp?.perguntadoAt && !motivo) || pp?.aprovadoAt) return '';
  const br = (d: unknown) => String(d || '').slice(0, 10).split('-').reverse().join('/');
  const estado = motivo && cf._vendaFuturaAt
    ? `O card está em Venda Futura esperando o projeto: a retomada está marcada para ${br(cf._vendaFuturaAt)}, quando o CRM pergunta se o projeto já foi aprovado.`
    : motivo && cf._vendaFuturaSentAt
      ? 'O CRM mandou a mensagem de retomada da Venda Futura pra saber se o projeto da obra já foi aprovado pela prefeitura.'
      : `No aviso de aprovação da CAIXA perguntamos ao cliente a previsão de ter o projeto da obra aprovado pela prefeitura${pp?.perguntadoAt ? ` (${br(pp.perguntadoAt)})` : ''}.`;
  return `--- CONSTRUÇÃO NA CAIXA: PROJETO NA PREFEITURA (Fabio 14/11) ---
A CAIXA aprovou o financiamento de construção, mas a contratação só acontece depois que o projeto da obra estiver APROVADO PELA PREFEITURA. ${estado}
- Ele deu a previsão (data, mês ou "mais ou menos daqui a X"): use "moveToStage": "Venda Futura" + "resumeOn" = essa data (só o mês → dia 10; "uns 2 meses" → a data correspondente) e, na "reply", diga curto que vai falar com ele nessa data pra saber do projeto. Previsão vaga ("não sei", "logo"): sugira VOCÊ uma data (uns 30 dias) e já agende. Aqui NÃO vale o limite de 90 dias da Venda Futura: a data é a do projeto.
- Ainda não foi aprovado (na retomada ou antes): pergunte a nova previsão e devolva "resumeOn" com ela (o card continua em Venda Futura).
- O projeto JÁ FOI APROVADO: diga, curto, que ótimo e que a equipe já segue com a contratação, e marque "handoff": true com "handoffReason": "projeto da obra aprovado pela prefeitura — seguir com a contratação na CAIXA". Não peça documento nem o projeto (a equipe pede).
- Não repita a pergunta da previsão se ele já respondeu na conversa.`;
}

/** Números da simulação oficial da CAIXA feita DEPOIS do aviso da aprovada na PRICE, com o mesmo valor (± 1%): o PDF foi ao cliente por fora do aviso (botão "PDF")
 *  antes de o CRM gravar `condicionada.oficial` (Isidro 13/11: aviso com os números do site às 14h59, PDF oficial com a correção às 19h21). Pura. */
function oficialDaSimulacao(cf: Cf, c: Cf): Cf | undefined {
  const s = cf._caixaSimulacao as Cf | undefined;
  const r = s?.resultado as Cf | undefined;
  if (c.semSimulacao || s?.status !== 'PRONTA' || !r?.ok || !s.pdf?.em || !c.enviadoAt || Date.parse(s.pdf.em) <= Date.parse(c.enviadoAt)) return undefined;
  const valor = numeroBr(r.financiamento);
  if (!valor || Math.abs(valor - Number(c.valor)) > Number(c.valor) * 0.01) return undefined;
  const nominal = Number(((/(\d+(?:[.,]\d+)?)/.exec(String(r.jurosNominais || '')) || [])[1] || '').replace(',', '.'));
  // A 1ª parcela do PDF (tabela) pode diferir uns centavos da "primeira" do painel da CAIXA — sem `parcelaPdf` (simulações até 13/11) a IA usa a da conversa.
  const parcela = Number(r.parcelaPdf) || null;
  if (!nominal) return undefined;
  const indexador = (/\/\s*([A-Z]{2,5})\b/.exec(String(r.sistema || '')) || [])[1] || 'TR';
  return { valor, prazo: Number(r.parcelas) || Number(String(r.prazo || '').replace(/\D/g, '')) || null, taxa: `${nominal.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}% a.a. + ${indexador}`, parcela };
}

/** Bloco pra IA da conversa: aviso da condicionada/do valor liberado esperando o template, ou enviado há até 3 dias. '' se não houver. Pura. */
export function aiCondicionadaContext(cf: Cf): string {
  const c = cf._caixaResultado?.condicionada as Cf | undefined;
  if (c?.status === 'TEMPLATE') {
    return `--- CAIXA (aviso ainda não enviado) ---
A conversa estava fechada e o CRM chamou o cliente pelo template de atualização: assim que ele responder, o CRM manda SOZINHO, logo em seguida, a resposta da CAIXA. Agora responda só UMA frase curta de retorno (ex.: "Oi, tudo bem? Já te explico aqui embaixo."), sem falar da CAIXA.`;
  }
  if (c?.status !== 'ENVIADO' || !c.enviadoAt) return '';
  const dias = (Date.now() - Date.parse(c.enviadoAt)) / 86_400_000;
  if (c.tipo === 'liberado') {
    if (dias > 30) return ''; // o "simulei no site" pode vir dias depois (Fabio 11/11)
    // Com a simulação oficial (Fabio 13/11): os números que foram ao cliente são os do PDF da CAIXA; sem ela, os do simulador do site (11/11).
    const of = (c.oficial as Cf | undefined) || oficialDaSimulacao(cf, c);
    const site = simulacaoSiteCaixa(Number(c.valor), !!c.he, Number(c.prazo) || 0);
    const valorTxt = brl(Number(of?.valor) || Number(c.valor));
    const prazoTxt = Number(of?.prazo) || Math.min(Number(c.prazo) || 999, c.he ? 240 : 360);
    const taxaTxt = of?.taxa ? String(of.taxa) : `${site.taxaAnual.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}% a.a. + TR`;
    const parcelaTxt = of ? (Number(of.parcela) ? `de ${brl(Number(of.parcela))}` : 'igual à da mensagem que foi junto com o PDF da simulação, na conversa') : `de ${brl(site.parcela)}`;
    return `--- CAIXA APROVOU (aviso enviado ao cliente; Fabio 03/11 e 11/11) ---
O CRM avisou o cliente que a CAIXA aprovou o ${c.he ? 'crédito' : 'financiamento'} no valor de ${valorTxt}, no resumo de aprovação de sempre${of ? ', junto com o PDF da simulação da CAIXA' : ''} (prazo de ${prazoTxt} meses, taxa de ${taxaTxt}, 1ª parcela ${parcelaTxt}). Esses são os números APROVADOS: fale dele assim e NUNCA diga que é estimativa, cálculo, valor aproximado, simulação não oficial ou "do nosso simulador". Só dê detalhes se ele perguntar: a CAIXA limitou a parcela em ${brl(Number(c.parcela))} por mês, por isso foi na tabela PRICE em ${c.prazo} meses${c.desejado && Number(c.desejado) > Number(c.valor) ? ` e o valor ficou abaixo do pedido (${brl(Number(c.desejado))})` : ''}. Não prometa outro valor nem outra condição; dúvida que você não sabe responder → "askTeam".
SIMULOU NO SITE (Fabio 11/11): se o cliente disser que fez uma simulação direto no site (da CAIXA ou outro) e conseguiu um valor MAIOR ou uma parcela MAIOR que a aprovada, NÃO responda NADA a ele ("noReply": true, "reply": "", sem "askTeam") e preencha "pushColaborador" com o que ele disse (o valor/a parcela que ele citou, entre aspas) — o CRM avisa o colaborador do card, que fala com ele.`;
  }
  if (dias > 3) return '';
  return `--- CAIXA CONDICIONADA (aviso enviado ao cliente; Fabio 03/11) ---
O CRM avisou o cliente que a CAIXA aprovou uma parcela de no máximo ${brl(Number(c.parcela))} por mês${c.motivo ? ' (por outros compromissos financeiros no nome dele)' : ''} e que, com essa parcela, o ${c.he ? 'crédito' : 'financiamento'} ficaria abaixo do mínimo de R$ ${Number(c.minimo) / 1000} mil, então não dá pra seguir pela CAIXA agora. NÃO é restrição no nome: nunca diga isso.
${c.seguir ? `O aviso terminou perguntando se ele deseja seguir com o crédito aprovado em outro banco (as outras aprovações continuam valendo).
- Respondeu que NÃO quer seguir: agradeça em 1 frase e marque "markLost": "Não quis seguir com as outras aprovações (CAIXA condicionada não alcançou o mínimo)".
- Respondeu que SIM: diga em 1 frase que vamos seguir com o crédito aprovado e que a equipe já dá sequência (sem prometer prazo).
` : ''}Quando ele responder: tire dúvidas sobre o que foi dito em 1–2 frases. Se ele perguntar o que dá pra fazer (quitar dívidas, nova análise, outro banco, outro valor), não prometa nada e use "askTeam" com a pergunta dele.`;
}

/** "Em Processamento": agenda a próxima reconsulta (RECONSULTA_MIN) e, passadas 24 h do envio nesse status, avisa a equipe por push. Só a 1ª vez de cada
 *  envio vira anotação — as reconsultas são silenciosas. O ciclo é por envio (`_caixaCadastro.avaliacao.fim`): rodar de novo recomeça a contagem. */
async function gravarProcessando(accountId: string, leadId: string, nome: string, cf: Cf, r: { status: string; texto: string }): Promise<void> {
  const agora = new Date().toISOString();
  const envio = String(cf._caixaCadastro?.avaliacao?.fim || '');
  const ant = cf._caixaResultado?.processando as Cf | undefined;
  const mesmo = !!ant && ant.envio === envio;
  const consultas = mesmo ? (Number(ant!.consultas) || 1) + 1 : 1;
  const desde = mesmo && ant!.desde ? String(ant!.desde) : envio || agora;
  const espera = RECONSULTA_MIN[Math.min(consultas - 1, RECONSULTA_MIN.length - 1)];
  const avisar = !(mesmo && ant!.avisado24h) && Date.now() - Date.parse(desde) > 24 * 3600_000;
  const proc = { envio, desde, consultas, proximaEm: new Date(Date.now() + espera * 60_000).toISOString(), avisado24h: avisar ? agora : (mesmo && ant!.avisado24h) || null };
  await salvar(leadId, (x) => { x.status = r.status; x.fim = agora; x.ultimaTela = String(r.texto || '').slice(0, 3000); x.tentativas = 0; x.processando = proc; });
  const proposta = (/C[oó]digo Proposta\s*\t?\s*(\d{5,})/i.exec(r.texto) || /Proposta\s+(\d{5,})/i.exec(r.texto) || [])[1];
  if (consultas === 1) await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `⏳ Avaliação de Risco CAIXA em processamento${proposta ? ` (proposta ${proposta})` : ''}. O CRM consulta de novo sozinho em 3, 5, 10, 15 e 30 min e depois a cada 2 h; se passar de 24 h assim, avisa a equipe.` } }).catch(() => {});
  if (!avisar) return;
  await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `⚠️ A Avaliação de Risco CAIXA${proposta ? ` (proposta ${proposta})` : ''} está "em processamento" há mais de 24 h. Vale olhar no Caixa Aqui ou falar com a agência. O CRM segue consultando a cada 2 h.` } }).catch(() => {});
  const { sendPushToAccount } = require('./push.service') as typeof import('./push.service');
  sendPushToAccount(accountId, { title: `⚠️ ${nome}: CAIXA em processamento há +24 h`, body: 'A avaliação de risco não saiu. Vale olhar no Caixa Aqui ou falar com a agência.', leadId }).catch(() => {});
}

// ─── 2ª autorização do PV → aviso ao cliente (Fabio 01/11, Jézer: "o dele não foi reprovado por nome sujo, foi apenas uma alteração no cadastro. Precisa
// perguntar a ele se ele encaminhou essa documentação a outro correspondente — essa informação é apenas informativa para nós — explica a ele também que o
// cadastro dele bloqueou porque ele rodou em outro correspondente e isso impacta na aprovação e pode acabar bloqueando o cadastro dele na CAIXA"; depois
// "Sim, mandar sozinho"). 07h–21h; conversa fechada → template de atualização e o texto sai quando ele responder (poller); 48 h sem resposta → equipe.
const PV_RE = /autoriza[cç][aã]o do PV/i;

export function textoPv(saudacao: string): string {
  return `Oi${saudacao ? ` ${saudacao}` : ''}, tudo bem? Uma atualização sobre a CAIXA: o seu cadastro lá ficou bloqueado porque consta que o seu crédito também foi rodado por outro correspondente. Isso impacta na aprovação e pode acabar bloqueando o seu cadastro na CAIXA. Só pra nossa informação: você chegou a encaminhar a sua documentação pra outro correspondente?`;
}

export async function avisarPvCliente(accountId: string, leadId: string, io?: any): Promise<void> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { name: true, customFields: true } });
  const cf = (lead?.customFields || {}) as Cf;
  const pv = cf._caixaResultado?.pvAviso as { status?: string; templateAt?: string } | undefined;
  if (!lead || !pv || (pv.status !== 'PENDING' && pv.status !== 'TEMPLATE') || cf._autoPaused || cf._caixaTeste) return; // _caixaTeste: modo teste (Fabio 11/11)
  const { callableFirstName } = require('../lib/text') as typeof import('../lib/text');
  const saudacao = callableFirstName(cf.falando_com, cf.nome_social_1, cf.participante_1, lead.name) || '';
  const texto = textoPv(saudacao);
  const nota = (content: string) => prisma.note.create({ data: { leadId, type: 'COMMENT', content } }).catch(() => {});
  const { sendPushToAccount } = require('./push.service') as typeof import('./push.service');
  const { inNoticeWindow, whatsappWindowOpen } = require('./approval-notice.service') as typeof import('./approval-notice.service');
  if (!inNoticeWindow()) return;
  const msg = require('./message.service') as typeof import('./message.service');
  if (await whatsappWindowOpen(leadId)) {
    const env = await msg.sendOutboundWhatsApp({ accountId, leadId, content: texto, io });
    if (!env.success) return; // tenta no próximo minuto
    await salvar(leadId, (x) => { x.pvAviso = { ...(x.pvAviso || {}), status: 'ENVIADO', enviadoAt: new Date().toISOString() }; });
    await nota('📨 Avisei o cliente que o cadastro na CAIXA bloqueou porque o crédito também foi rodado por outro correspondente (impacta a aprovação e pode bloquear o cadastro) e perguntei, só pra nossa informação, se ele encaminhou a documentação a outro correspondente.');
    return;
  }
  if (pv.status === 'PENDING') {
    const t = await msg.sendOutboundWhatsAppTemplate({ accountId, leadId, ...(await templateAtualizacaoDoLead(leadId, saudacao || 'cliente')), io });
    if (!t.success) {
      await salvar(leadId, (x) => { x.pvAviso = { ...(x.pvAviso || {}), status: 'FALHOU' }; });
      await nota(`⚠️ Autorização do PV: a conversa está fechada e o template de atualização não saiu (${t.error}). Avise você o cliente. Texto pronto:\n“${texto}”`);
      sendPushToAccount(accountId, { title: `⚠️ ${lead.name}: avisar o cliente (PV)`, body: 'Conversa fechada e o template não saiu: texto pronto na anotação.', leadId }).catch(() => {});
      return;
    }
    await salvar(leadId, (x) => { x.pvAviso = { ...(x.pvAviso || {}), status: 'TEMPLATE', templateAt: new Date().toISOString() }; });
    await nota('📨 Autorização do PV: conversa fechada — mandei o template de atualização. O aviso ao cliente sai quando ele responder.');
    return;
  }
  if (pv.templateAt && Date.now() - Date.parse(pv.templateAt) > 48 * 3600_000) {
    await salvar(leadId, (x) => { x.pvAviso = { ...(x.pvAviso || {}), status: 'FALHOU' }; });
    await nota(`⚠️ Autorização do PV: o cliente não respondeu ao template em 48 h. Avise você. Texto pronto:\n“${texto}”`);
    sendPushToAccount(accountId, { title: `⚠️ ${lead.name}: avisar o cliente (PV)`, body: 'Sem resposta em 48 h: texto pronto na anotação.', leadId }).catch(() => {});
  }
}

/** Poller (vai junto do das ocorrências, a cada minuto): aviso de PV ou da condicionada que ficou pra depois. */
export async function processPvAvisos(accountId: string, io?: any): Promise<void> {
  const ids = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM "Lead" WHERE "accountId" = ${accountId} AND archived = false
      AND ((status = 'OPEN' AND "customFields"->'_caixaResultado'->'pvAviso'->>'status' IN ('PENDING', 'TEMPLATE'))
        OR (status IN ('OPEN', 'LOST') AND "customFields"->'_caixaResultado'->'condicionada'->>'status' IN ('PENDING', 'TEMPLATE'))
        OR (status = 'OPEN' AND "customFields"->'_caixaResultado'->'aprovadaAviso'->>'status' IN ('PENDING', 'TEMPLATE'))) LIMIT 20`; // condicionada que não dá o mínimo vai pra Perdidos: o aviso ainda sai
  for (const { id } of ids) {
    await avisarPvCliente(accountId, id, io).catch((e) => console.error('[CAIXA PV]', e?.message));
    await avisarCondicionadaCliente(accountId, id, io).catch((e) => console.error('[CAIXA condicionada]', e?.message));
    await avisarAprovadaCaixa(accountId, id, io).catch((e) => console.error('[CAIXA aprovada → simulação]', e?.message));
  }
}

// ─── Aprovada (Fabio 12/11): "sempre que aprovar o crédito, encaminha a simulação na SAC para o cliente" ───
// Financiamento de imóvel, construção e Home Equity (mapeados 12/11): o aviso de aprovação padrão (renderApprovalText com os
// números do simulador oficial da CAIXA) vai junto com o PDF da simulação no nosso modelo. Mesmas travas do aviso de sempre: IA do card ligada, 07h–21h, conversa
// fechada → template de atualização e o aviso sai quando o cliente responder. A condicionada (PRICE com a parcela possível) segue pelo caminho dela.
async function marcarAvisoAprovada(accountId: string, leadId: string, nome: string, texto: string): Promise<void> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { userId: true, customFields: true, pipeline: { select: { department: { select: { name: true } } } } } });
  const cf = (lead?.customFields || {}) as Cf;
  if (cf._caixaCadastro?.avaliacao?.ajuste?.prestacao) return; // condicionada refeita na PRICE: tratarAprovadaNaPrice cuida
  const proposta = propostaDa(texto) || '?';
  if (cf._caixaResultado?.aprovadaAviso?.proposta === proposta) return;
  const he = /home|garantia/i.test(lead?.pipeline?.department?.name || '') || /garantia|EGI/i.test(String(cf._caixaCadastro?.avaliacao?.produto || ''));
  const construcao = !he && (require('./construcao-fh.service') as typeof import('./construcao-fh.service')).ehConstrucaoFh('', cf);
  const { sendPushToAccount } = require('./push.service') as typeof import('./push.service');
  // Construção e Home Equity mapeados no simulador (Fabio 12/11: "mapeia e pode encaminhar a simulação após a aprovação") — seguem o mesmo aviso.
  void he; void construcao; void sendPushToAccount; void nome;
  await salvar(leadId, (x) => { x.aprovadaAviso = { status: 'PENDING', proposta, at: new Date().toISOString() }; });
}

export async function avisarAprovadaCaixa(accountId: string, leadId: string, io?: any): Promise<void> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { name: true, userId: true, aiAutoReplyActive: true, customFields: true } });
  const cf = (lead?.customFields || {}) as Cf;
  const a = cf._caixaResultado?.aprovadaAviso as Cf | undefined;
  if (!lead || !a || (a.status !== 'PENDING' && a.status !== 'TEMPLATE')) return;
  const nota = (content: string) => prisma.note.create({ data: { leadId, type: 'COMMENT', content } }).catch(() => {});
  const { sendPushToAccount } = require('./push.service') as typeof import('./push.service');
  const segura = async (status: string, porque: string) => {
    await salvar(leadId, (x) => { x.aprovadaAviso = { ...(x.aprovadaAviso || {}), status }; });
    await nota(`✋ CAIXA aprovada (proposta ${a.proposta}), mas o aviso com a simulação NÃO saiu sozinho: ${porque}. Use o botão "PDF" da CAIXA na aba Financiamento do card.`);
    sendPushToAccount(accountId, { title: `✅ ${lead.name}: CAIXA aprovou`, body: `Aviso não saiu sozinho: ${porque}`.slice(0, 120), leadId }, lead.userId ? [lead.userId] : undefined).catch(() => {});
  };
  if (cf._autoPaused) return segura('SEGURADO', 'o card está em STOP TOTAL');
  if (cf._caixaTeste) return segura('TESTE', 'o card está em MODO TESTE da CAIXA');
  if (!lead.aiAutoReplyActive) return segura('SEGURADO', 'a IA do card está desligada (alguém da equipe assumiu a conversa)');
  const { inNoticeWindow, whatsappWindowOpen } = require('./approval-notice.service') as typeof import('./approval-notice.service');
  if (!inNoticeWindow()) return;
  if (!(await whatsappWindowOpen(leadId))) {
    if (a.status === 'TEMPLATE') {
      if (a.templateAt && Date.now() - Date.parse(a.templateAt) > 48 * 3600_000) return segura('SEGURADO', 'o cliente não respondeu ao template em 48 h');
      return;
    }
    const { callableFirstName } = require('../lib/text') as typeof import('../lib/text');
    const saudacao = callableFirstName(cf.falando_com, cf.nome_social_1, cf.participante_1, lead.name) || 'cliente';
    const msg = require('./message.service') as typeof import('./message.service');
    const t = await msg.sendOutboundWhatsAppTemplate({ accountId, leadId, ...(await templateAtualizacaoDoLead(leadId, saudacao)), io });
    if (!t.success) return segura('SEGURADO', `a conversa está fechada e o template de atualização não saiu (${t.error})`);
    await salvar(leadId, (x) => { x.aprovadaAviso = { ...(x.aprovadaAviso || {}), status: 'TEMPLATE', templateAt: new Date().toISOString() }; });
    await nota(`📨 CAIXA aprovada: conversa fechada, mandei o template de atualização. A aprovação com a simulação em SAC sai quando o cliente responder.`);
    return;
  }
  // Conversa aberta: pede a simulação (SAC) pelo mesmo caminho do botão "PDF" — o PDF sai com a mensagem de aprovação na legenda.
  const sd = require('./simulation-doc.service') as typeof import('./simulation-doc.service');
  await salvar(leadId, (x) => { x.aprovadaAviso = { ...(x.aprovadaAviso || {}), status: 'SIMULANDO', simuladoEm: new Date().toISOString() }; });
  const out = await sd.requestSimulationDocs(prisma as any, { accountId, leadId, institutions: ['FH_CAIXA'], source: 'AI', caption: undefined });
  const cfNovo = ((await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true } }))?.customFields || {}) as Cf;
  if (out.created.length) await prisma.lead.update({ where: { id: leadId }, data: { customFields: { ...cfNovo, _caixaSimulacao: { ...(cfNovo._caixaSimulacao || {}), avisoAprovacao: a.proposta } } as any } });
  await nota(`✅ CAIXA aprovada (proposta ${a.proposta}): pedi a simulação em SAC no simulador da CAIXA — a mensagem de aprovação vai ao cliente junto com o PDF.`);
}

/** A equipe põe o aviso do PV no fluxo automático (Fabio 01/11, Jézer: a mensagem manual falhou com a conversa fechada) — template agora, texto quando
 *  ele responder. Devolve o erro, ou null. */
export async function pedirAvisoPv(accountId: string, leadId: string, io?: any): Promise<string | null> {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { customFields: true } });
  if (!lead) return 'Lead não encontrado';
  const cr = ((lead.customFields || {}) as Cf)._caixaResultado || {};
  if (!PV_RE.test(`${cr.status || ''}\n${cr.ultimaTela || ''}`)) return 'O último resultado da CAIXA não pede a autorização do PV';
  if (['ENVIADO', 'TEMPLATE'].includes(cr.pvAviso?.status)) return `O aviso já está ${cr.pvAviso.status === 'ENVIADO' ? 'enviado' : 'esperando a resposta do template'}`;
  const proposta = (/C[oó]digo Proposta\s*\t?\s*(\d{5,})/i.exec(cr.ultimaTela || '') || [])[1] || cr.pvAviso?.proposta || '?';
  await salvar(leadId, (x) => { x.pvAviso = { status: 'PENDING', proposta, at: new Date().toISOString() }; });
  await avisarPvCliente(accountId, leadId, io);
  return null;
}

/** Bloco pra IA da conversa enquanto o aviso do PV está em aberto (3 dias depois do envio). '' se não houver. Pura. */
export function aiPvContext(cf: Cf): string {
  const pv = cf._caixaResultado?.pvAviso as { status?: string; enviadoAt?: string } | undefined;
  if (pv?.status === 'TEMPLATE') {
    return `--- CADASTRO DA CAIXA BLOQUEADO (aviso ainda não enviado) ---
A conversa estava fechada e o CRM chamou o cliente pelo template de atualização: assim que ele responder, o CRM manda SOZINHO, logo em seguida, a atualização sobre a CAIXA. Agora responda só UMA frase curta de retorno (ex.: "Oi, tudo bem? Já te explico aqui embaixo."), sem falar da CAIXA.`;
  }
  if (pv?.status !== 'ENVIADO' || !pv.enviadoAt || Date.now() - Date.parse(pv.enviadoAt) > 3 * 86_400_000) return '';
  return `--- CADASTRO DA CAIXA BLOQUEADO (aviso enviado ao cliente; Fabio 01/11) ---
O CRM avisou o cliente que o cadastro na CAIXA ficou bloqueado porque o crédito também foi rodado por outro correspondente (a CAIXA pede a autorização da agência), que isso impacta na aprovação e pode bloquear o cadastro, e perguntou — só pra nossa informação — se ele encaminhou a documentação a outro correspondente. NÃO é restrição no nome nem reprovação: nunca diga isso.
Quando ele responder a essa pergunta: agradeça em 1 frase e diga que a equipe está cuidando da autorização junto à CAIXA. Não prometa prazo nem aprovação, não peça documento por isso e não critique o outro correspondente.`;
}
