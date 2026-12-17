import { PrismaClient, type CreditAnalysis } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { logActivity } from './activity.service';
import { callableFirstName } from '../lib/text';

/**
 * Aviso de crédito aprovado pra quem nunca falou no WhatsApp (Fabio 09/10,
 * Clarice: preencheu a proposta pelo site, foi aprovada no Inter e a conversa
 * estava fechada — texto comum não chega). Duas partes:
 *
 * 1. processApprovalNotices (a cada 2 min): card que entrou em "Aguardando
 *    Documentação" e cujo cliente NUNCA mandou mensagem no WhatsApp recebe o
 *    template credito_aprovado_condicoes ("seu crédito foi aprovado na
 *    pré-análise. Quer saber as condições?" + [Sim, quero saber] [Não tenho
 *    interesse]). Uma vez por card, só das 07h às 21h (Fabio 14/10), só com o template aprovado.
 *
 * 2. maybeSendApprovalOnYes: o cliente tocou em "Sim, quero saber" → manda o
 *    texto de aprovação no formato da equipe (✅ … 📋 Resumo da proposta …),
 *    montado com as opções de aprovação que a skill do Fabio grava nas NOTAS
 *    do card (ou, sem nota, com a aba Financiamento). Nunca inventa número:
 *    todo valor tem que estar escrito no card; se faltar, avisa a equipe pra
 *    mandar à mão (a conversa já está aberta nessa hora).
 */

import { parseDocumentosExigidos, whichParticipant, chooseAnalysis } from './credit-analysis.service';


// ─── Horário dos avisos ao cliente (Fabio 14/10): só das 07:00 às 21:00, horário de Brasília (UTC-3, sem horário de verão) ───
export const NOTICE_START_HOUR = 7;
export const NOTICE_END_HOUR = 21;
const BRT_MS = -3 * 3_600_000;
export function inNoticeWindow(d = new Date()): boolean {
  const h = new Date(d.getTime() + BRT_MS).getUTCHours();
  return h >= NOTICE_START_HOUR && h < NOTICE_END_HOUR;
}
/** Agora, se estiver dentro do horário; senão o próximo 07:00 de Brasília. */
export function nextNoticeStart(d = new Date()): Date {
  if (inNoticeWindow(d)) return d;
  const l = new Date(d.getTime() + BRT_MS);
  const dia = Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate() + (l.getUTCHours() >= NOTICE_END_HOUR ? 1 : 0), NOTICE_START_HOUR, 0, 0);
  return new Date(dia - BRT_MS);
}


export const APPROVAL_TEMPLATE = 'credito_aprovado_condicoes';
/** Lembrete antigo (Marketing) — só enquanto o de Utilidade da área não estiver aprovado na Meta. */
export const APPROVAL_REMINDER_TEMPLATE = 'credito_aprovado_lembrete';
/** Aviso de aprovação de UTILIDADE, um por área (Fabio 13/11, Adriana: o de Marketing foi bloqueado pela Meta — 131049 —, o card foi pra Aguardando
 *  Documentação, ela recebeu só lembrete de documento e nunca soube as condições). Botões [Ver as condições] [Não tenho interesse]. */
export const APPROVAL_UTILITY_TEMPLATES = { he: 'aprovacao_processo_credito', fh: 'aprovacao_processo_habitacional' } as const;
/** Todo template que avisa a aprovação: depois de qualquer um deles o cliente "deve a resposta". */
export const APPROVAL_TEMPLATE_NAMES: string[] = [APPROVAL_TEMPLATE, APPROVAL_REMINDER_TEMPLATE, APPROVAL_UTILITY_TEMPLATES.he, APPROVAL_UTILITY_TEMPLATES.fh];
/** Reenvio do aviso (Fabio 13/11): "encaminha ao cliente dia sim e dia não até ele responder" — sem limite de vezes; para quando ele responde ou o card sai de Aguardando Documentação. */
const RESEND_EVERY_DAYS = 2;
const MAX_FALHAS_SEGUIDAS = 3;
const DAY_MS = 86_400_000;
const YES_RE = /^(sim,?\s*quero saber|ver as condi[cç][oõ]es)\b/i;
const RECENT_DAYS = 3;

let running = false;
let runningReminders = false;
const tplCache = new Map<string, { at: number; approved: boolean; body: string | null; category: string | null }>();

/** Status/texto de um template na Meta, com cache de 15 min. */
async function metaTemplate(accountId: string, name: string): Promise<{ approved: boolean; body: string | null; category: string | null }> {
  const hit = tplCache.get(name);
  if (hit && Date.now() - hit.at < 15 * 60 * 1000) return hit;
  const { listMetaTemplates } = require('./whatsapp.service') as typeof import('./whatsapp.service');
  const t: any = (await listMetaTemplates(accountId).catch(() => [])).find((x: any) => x.name === name);
  const info = { at: Date.now(), approved: t?.status === 'APPROVED', body: t?.components?.find((c: any) => c.type === 'BODY')?.text || null, category: t?.category || null };
  tplCache.set(name, info);
  return info;
}

/** Template do aviso de aprovação pra conversa fechada: o de UTILIDADE da área do card (Financiamento Habitacional ou Home Equity) quando a Meta já aprovou e
 *  manteve como Utilidade; senão o antigo de Marketing (aviso: credito_aprovado_condicoes; reenvio: credito_aprovado_lembrete). null = nenhum aprovado. */
export async function approvalTemplateFor(accountId: string, leadId: string, nome: string, reenvio = false): Promise<{ templateName: string; language: string; bodyParams: string[]; previewText: string } | null> {
  const l = await prisma.lead.findUnique({ where: { id: leadId }, select: { pipeline: { select: { department: { select: { name: true } } } } } });
  const util = /habita/i.test(l?.pipeline?.department?.name || '') ? APPROVAL_UTILITY_TEMPLATES.fh : APPROVAL_UTILITY_TEMPLATES.he;
  const u = await metaTemplate(accountId, util);
  const usaUtil = u.approved && u.category === 'UTILITY';
  const templateName = usaUtil ? util : reenvio ? APPROVAL_REMINDER_TEMPLATE : APPROVAL_TEMPLATE;
  const t = usaUtil ? u : await metaTemplate(accountId, templateName);
  if (!t.approved) return null;
  const botoes = usaUtil ? '[Ver as condições]  [Não tenho interesse]' : '[Sim, quero saber]  [Não tenho interesse]';
  return { templateName, language: 'pt_BR', bodyParams: [nome], previewText: `${(t.body || '').replace(/\{\{1\}\}/g, nome)}\n\n${botoes}` };
}
/** Roda a cada 2 min (index.ts). */
export async function processApprovalNotices(io: any): Promise<void> {
  if (!inNoticeWindow()) return; // aviso ao cliente só das 07h às 21h
  if (running) return;
  running = true;
  try {
    const leads = await prisma.lead.findMany({
      where: {
        status: 'OPEN', archived: false, isGroup: false,
        stageEnteredAt: { gte: new Date(Date.now() - RECENT_DAYS * 86_400_000) },
        stage: { name: { startsWith: 'Aguardando Document', mode: 'insensitive' } },
      },
      select: { id: true, accountId: true, name: true, customFields: true, contact: { select: { name: true } } },
    });
    for (const l of leads) {
      const cf = (l.customFields || {}) as Record<string, any>;
      if (cf._aprovTemplateAt) continue;
      // Cliente que já falou no WhatsApp segue pelo atendimento normal.
      const spoke = await prisma.message.count({ where: { leadId: l.id, direction: 'INBOUND', channel: 'WHATSAPP' } });
      if (spoke > 0) continue;
      // A equipe (Andreia) também manda esse template à mão: se já foi enviado
      // com sucesso pra esse cliente, por qualquer um, não manda de novo.
      const already = await prisma.message.count({ where: { leadId: l.id, direction: 'OUTBOUND', templateName: { in: APPROVAL_TEMPLATE_NAMES }, status: { not: 'FAILED' } } });
      if (already > 0) continue;
      const nome = callableFirstName(cf.falando_com, cf.nome_social_1, cf.participante_1, l.name, l.contact?.name) || 'cliente';
      const tpl = await approvalTemplateFor(l.accountId, l.id, nome);
      if (!tpl) return; // ainda em análise na Meta — tenta na próxima rodada
      const { sendOutboundWhatsAppTemplate } = require('./message.service') as typeof import('./message.service');
      const r = await sendOutboundWhatsAppTemplate({ accountId: l.accountId, leadId: l.id, ...tpl, io });
      const fresh = (await prisma.lead.findUnique({ where: { id: l.id }, select: { customFields: true } }))?.customFields as Record<string, any> || {};
      if (r.success) {
        await prisma.lead.update({ where: { id: l.id }, data: { aiAutoReplyActive: true, customFields: { ...fresh, _aprovTemplateAt: new Date().toISOString() } } });
        console.log(`[Aprovação] ${l.name}: template "${tpl.templateName}" enviado (cliente nunca falou no WhatsApp)`);
      } else {
        const fails = Number(fresh._aprovTemplateFails || 0) + 1;
        await prisma.lead.update({ where: { id: l.id }, data: { customFields: { ...fresh, _aprovTemplateFails: fails, ...(fails >= 3 ? { _aprovTemplateAt: 'falhou' } : {}) } } });
        console.error(`[Aprovação] ${l.name}: falha ao enviar o template (${fails}/3): ${r.error}`);
      }
    }
  } finally {
    running = false;
  }
}

export interface ReminderPlanItem { leadId: string; accountId: string; name: string; action: 'remind' | 'travado'; ultimoAt: string }

/** Dia do calendário em Brasília (pra "dia sim, dia não"). */
const diaBrt = (t: number) => Math.floor((t + BRT_MS) / DAY_MS);

/** Os 3 últimos avisos de aprovação do card (mais novo primeiro). travado = os 3 falharam (número sem WhatsApp, bloqueio da Meta…): o reenvio para,
 *  os lembretes de documentação não ficam mais segurados por ele e a equipe é avisada uma vez. */
async function ultimosAvisos(leadId: string): Promise<{ ultimo: { createdAt: Date } | null; travado: boolean }> {
  const envios = await prisma.message.findMany({
    where: { leadId, direction: 'OUTBOUND', templateName: { in: APPROVAL_TEMPLATE_NAMES } },
    orderBy: { createdAt: 'desc' }, select: { createdAt: true, status: true }, take: MAX_FALHAS_SEGUIDAS,
  });
  return { ultimo: envios[0] || null, travado: envios.length >= MAX_FALHAS_SEGUIDAS && envios.every((e) => e.status === 'FAILED') };
}

/** Quem precisa do reenvio do aviso de aprovação agora (Fabio 13/11: "dia sim e dia não até ele responder"). Só leitura — o envio é em processApprovalReminders.
 *  Card em Aguardando Documentação que recebeu um template de aprovação (QUALQUER status: o que a Meta bloqueou também conta — Adriana, 27/10) e não respondeu nada
 *  no WhatsApp depois do último: reenvia 2 dias depois (no calendário) do último, sem limite de vezes. Para quando ele responde, o card sai da etapa ou 3 avisos seguidos falham. */
export async function planApprovalReminders(): Promise<ReminderPlanItem[]> {
  const leadsDocs = await prisma.lead.findMany({
    where: { status: 'OPEN', archived: false, isGroup: false, stage: { name: { startsWith: 'Aguardando Document', mode: 'insensitive' } }, NOT: { tags: { has: 'Pediu pra parar lembretes' } } },
    select: { id: true, accountId: true, name: true, customFields: true },
  });
  // Financiamento avisado por template com a conversa fechada e ainda sem as propostas (Fabio 13/11): também reenvia dia sim, dia não até ele responder.
  const idsFh = await prisma.$queryRaw<{ id: string }[]>`SELECT id FROM "Lead" WHERE status = 'OPEN' AND archived = false AND "isGroup" = false
    AND jsonb_exists(COALESCE("customFields", '{}'::jsonb), '_fhNoticeTemplateAt') AND COALESCE("customFields"->'_fhNotice'->>'sentAt', '') = '' AND NOT ('Pediu pra parar lembretes' = ANY(tags))`;
  const leadsFh = idsFh.length ? await prisma.lead.findMany({ where: { id: { in: idsFh.map((x) => x.id) } }, select: { id: true, accountId: true, name: true, customFields: true } }) : [];
  const leads = [...leadsDocs, ...leadsFh.filter((f) => !leadsDocs.some((d) => d.id === f.id))];
  const plan: ReminderPlanItem[] = [];
  const now = Date.now();
  for (const l of leads) {
    const cf = (l.customFields || {}) as Record<string, any>;
    if (cf._optouCaixa?.banco) continue; // optou pela CAIXA/BRB: não lembra das outras aprovações (Fabio 29/10)
    if (cf._autoPaused) continue; // Stop total
    if (cf._aprovReenvioDia === String(diaBrt(now))) continue; // já tentou hoje
    const { ultimo, travado } = await ultimosAvisos(l.id);
    if (!ultimo) continue;
    const replied = await prisma.message.count({ where: { leadId: l.id, direction: 'INBOUND', channel: 'WHATSAPP', createdAt: { gt: ultimo.createdAt } } });
    if (replied > 0) continue; // respondeu: o fluxo normal assume
    const ultimoAt = ultimo.createdAt.toISOString();
    if (travado) { if (cf._aprovReenvioParou !== ultimoAt) plan.push({ leadId: l.id, accountId: l.accountId, name: l.name, action: 'travado', ultimoAt }); continue; }
    if (diaBrt(now) - diaBrt(ultimo.createdAt.getTime()) < RESEND_EVERY_DAYS) continue;
    plan.push({ leadId: l.id, accountId: l.accountId, name: l.name, action: 'remind', ultimoAt });
  }
  return plan;
}

/** Roda a cada 2 min (index.ts): reenvia o aviso de aprovação de quem ainda não respondeu (dia sim, dia não). */
export async function processApprovalReminders(io: any): Promise<void> {
  if (!inNoticeWindow()) return; // lembrete ao cliente só das 07h às 21h
  if (runningReminders) return;
  runningReminders = true;
  try {
    const plan = await planApprovalReminders();
    if (!plan.length) return;
    for (const item of plan) {
      const lead = await prisma.lead.findUnique({ where: { id: item.leadId }, select: { id: true, name: true, userId: true, customFields: true, contact: { select: { name: true } } } });
      if (!lead) continue;
      const cf = (lead.customFields || {}) as Record<string, any>;
      if (cf._autoPaused) continue; // Stop total do cliente
      if (item.action === 'travado') {
        // Pega a vez (dois servidores no ar durante um deploy) e avisa a equipe uma vez por travamento.
        const pegou = await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = jsonb_set(COALESCE("customFields", '{}'::jsonb), '{_aprovReenvioParou}', to_jsonb(${item.ultimoAt}::text), true) WHERE id = ${lead.id} AND COALESCE("customFields"->>'_aprovReenvioParou', '') <> ${item.ultimoAt}`;
        if (!pegou) continue;
        await prisma.note.create({ data: { leadId: lead.id, type: 'COMMENT', content: `⚠️ Aviso da pré-análise: os ${MAX_FALHAS_SEGUIDAS} últimos envios do template falharam no WhatsApp (veja o erro na mensagem). O reenvio dia sim, dia não parou e os lembretes de documentação voltam a valer. Fale com o cliente por outro meio (ligação ou e-mail).` } }).catch(() => {});
        const { sendPushToAccount } = require('./push.service') as typeof import('./push.service');
        sendPushToAccount(item.accountId, { title: `⚠️ ${lead.name}: aviso de aprovação não chega`, body: `${MAX_FALHAS_SEGUIDAS} envios seguidos falharam no WhatsApp — ligue ou mande e-mail.`, leadId: lead.id }, lead.userId ? [lead.userId] : undefined).catch(() => {});
        continue;
      }
      const nome = callableFirstName(cf.falando_com, cf.nome_social_1, cf.participante_1, lead.name, lead.contact?.name) || 'cliente';
      const tpl = await approvalTemplateFor(item.accountId, lead.id, nome, true);
      if (!tpl) continue; // ainda em análise na Meta — tenta na próxima rodada
      // Uma tentativa por dia (e um servidor só durante um deploy): marca o dia antes de mandar. Falhou na hora → tenta de novo amanhã.
      const dia = String(diaBrt(Date.now()));
      const pegou = await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = jsonb_set(COALESCE("customFields", '{}'::jsonb), '{_aprovReenvioDia}', to_jsonb(${dia}::text), true) WHERE id = ${lead.id} AND COALESCE("customFields"->>'_aprovReenvioDia', '') <> ${dia}`;
      if (!pegou) continue;
      const { sendOutboundWhatsAppTemplate } = require('./message.service') as typeof import('./message.service');
      const r = await sendOutboundWhatsAppTemplate({ accountId: item.accountId, leadId: lead.id, ...tpl, io });
      if (r.success) {
        await prisma.lead.update({ where: { id: lead.id }, data: { aiAutoReplyActive: true } }).catch(() => {});
        console.log(`[Aprovação] ${lead.name}: aviso de aprovação reenviado ("${tpl.templateName}"; o anterior foi em ${item.ultimoAt.slice(0, 10)})`);
      } else {
        console.error(`[Aprovação] ${lead.name}: falha no reenvio do aviso de aprovação (tenta amanhã): ${r.error}`);
      }
    }
  } finally {
    runningReminders = false;
  }
}

/** true = o cliente recebeu um template de aprovação ("sua pré-análise foi aprovada, quer ver as
 *  condições?") e AINDA NÃO respondeu nada no WhatsApp depois do último. O lembrete de documentação
 *  espera isso (Fabio 13/10): sem resposta o cliente nunca viu as condições nem a lista de documentos.
 *  comFalha: conta também o template que a Meta bloqueou (Fabio 13/11, Adriana: o aviso falhou, os lembretes de documento
 *  saíram e ela nunca soube que tinha aprovado) — é o que os lembretes de documentação usam; o reenvio dia sim, dia não cuida dela.
 *  Com 3 avisos seguidos falhando (travado), não segura mais: o reenvio parou e a equipe foi avisada. */
export async function isWaitingApprovalReply(leadId: string, opts?: { comFalha?: boolean }): Promise<boolean> {
  let tpl: { createdAt: Date } | null;
  if (opts?.comFalha) {
    // Financiamento (Fabio 14/11: "o mesmo fluxo do HE" — o card vai pra Aguardando Documentação quando as condições chegam ao cliente): recebeu as propostas, mas ainda NÃO
    // escolheu o banco. A lista de documentos do FH depende do banco escolhido e só sai na escolha — até lá os lembretes de documentação não cobram documento nenhum.
    const l = await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true, pipeline: { select: { department: { select: { name: true } } } } } });
    const c = (l?.customFields || {}) as Record<string, any>;
    if (/habita/i.test(l?.pipeline?.department?.name || '') && c._fhNotice?.sentAt && !c._fhDocsAt && !c._fhChosen) return true;
    const u = await ultimosAvisos(leadId);
    if (u.travado) return false;
    tpl = u.ultimo;
  } else {
    tpl = await prisma.message.findFirst({
      where: { leadId, direction: 'OUTBOUND', templateName: { in: APPROVAL_TEMPLATE_NAMES }, status: { not: 'FAILED' } },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
  }
  if (!tpl) return false;
  const replied = await prisma.message.count({ where: { leadId, direction: 'INBOUND', channel: 'WHATSAPP', createdAt: { gt: tpl.createdAt } } });
  return replied === 0;
}

/** Prazo máximo do Inter (meses): o simulador vai de 60 a 240. */
export const INTER_MAX_TERM = 240;

interface ApprovalOption { /** análise de crédito de onde a opção veio (botão "Seguir com esta") */ analysisId?: string; /** aprovado a menor sem parcelas: por que a extensão não conseguiu simular o valor aprovado (o portal recusou) */ semSimulacao?: string; condicionalSemNumeros?: boolean; docsImovelExtra?: string[]; interCondicional?: boolean; quitacao?: string; troco?: string; /** Creditas: dívidas que o crédito quita ("Valor das Dívidas à quitar" do e-mail de pré-aprovação — Fabio 03/11) */ dividas?: string; aMenor?: boolean; documentos?: { perfil: string; itens: string[] }; instituicao: string; valor: string; liquido?: boolean; prazo?: string; taxa?: string; primeiraParcela?: string; ultimaParcela?: string; nome?: string; pedido?: string; incompleta?: boolean; prazoTodo?: string }

/** Os dígitos de um valor ("R$ 6.289,96" → "628996") aparecem no texto de onde ele veio? */
function appearsIn(value: string | undefined, source: string): boolean {
  if (!value) return true;
  const d = value.replace(/\D/g, '');
  if (!d) return true;
  return source.replace(/\D/g, ' ').split(/\s+/).some((tok) => tok.includes(d)) || source.replace(/[^\d]/g, '').includes(d);
}

/** Lê as opções aprovadas nas notas (Claude extrai; o código confere cada número). */
async function optionsFromNotes(leadId: string): Promise<ApprovalOption[] | null> {
  const notes = await prisma.note.findMany({
    where: { leadId, createdAt: { gte: new Date(Date.now() - 45 * 86_400_000) } },
    orderBy: { createdAt: 'asc' },
    select: { content: true },
  });
  const relevant = notes.map((n) => n.content).filter((c) => /aprov/i.test(c) && /R\$\s?\d/.test(c) && !/^(Estágio:|🤖|Lead migrado|📁|Resposta automática|Movido)/.test(c));
  if (!relevant.length) return null;
  const source = relevant.join('\n\n---\n\n');
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return null;
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: 'claude-sonnet-5',
      max_tokens: 4096,
      system: `Você lê notas internas de um correspondente bancário sobre a análise de crédito de um cliente e extrai as opções de crédito APROVADAS (ignore bancos reprovados, em análise ou pré-qualificados). Copie os valores EXATAMENTE como estão escritos nas notas (não calcule, não arredonde, não invente). Se a nota mais recente corrigir uma anterior, vale a mais recente. Responda SÓ com JSON: {"options":[{"instituicao":"Banco Inter","valor":"R$ 400.000,00","prazo":"240 meses","taxa":"1,19% a.m. + IPCA","primeiraParcela":"R$ 6.289,96","ultimaParcela":"R$ 5.508,12"}]} — o campo "taxa" é CURTO: só a taxa principal, sem CET e sem explicação, MAS SEMPRE com o indexador quando a nota citar um (IPCA, TR etc.) — ex.: "1,19% a.m. + IPCA" ou "21,70% a.a. (≈1,65% a.m.)"; nunca omita "+ IPCA" quando a nota diz que a taxa é indexada; campo sem informação na nota: omita. Nenhuma opção aprovada: {"options":[]}.`,
      messages: [{ role: 'user', content: source.slice(0, 12000) }],
    }),
  }).catch(() => null);
  if (!res?.ok) return null;
  const data: any = await res.json().catch(() => null);
  const raw = String(data?.content?.find((b: any) => b.type === 'text')?.text || '');
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) return null;
  let parsed: any;
  try { parsed = JSON.parse(m[0]); } catch { return null; }
  const options: ApprovalOption[] = (parsed.options || []).filter((o: any) => o?.instituicao && o?.valor);
  // Trava contra número inventado: todo valor tem que estar escrito nas notas.
  for (const o of options) {
    for (const v of [o.valor, o.prazo, o.taxa, o.primeiraParcela, o.ultimaParcela]) {
      if (!appearsIn(v, source)) return null;
    }
  }
  return options.length ? options : null;
}

function money(v: unknown): string | undefined {
  const n = Number(String(v ?? '').replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }) : undefined;
}

/** Sem nota de aprovação: usa a aba Financiamento do card (o que a skill preenche). */
async function optionFromCard(leadId: string): Promise<ApprovalOption[] | null> {
  const l = await prisma.lead.findUnique({ where: { id: leadId }, select: { value: true, customFields: true } });
  const cf = (l?.customFields || {}) as Record<string, any>;
  const valor = money(cf.valor_aprovado) || money(cf.valor_credito) || money(l?.value);
  if (!cf.instituicao || !valor || !cf.primeira_parcela) return null;
  return [{
    instituicao: String(cf.instituicao),
    valor,
    prazo: cf.prazo_financ ? String(cf.prazo_financ) : undefined,
    taxa: cf.taxa_efetiva ? String(cf.taxa_efetiva) : undefined,
    primeiraParcela: money(cf.primeira_parcela),
    ultimaParcela: money(cf.ultima_parcela),
  }];
}

export function renderApprovalText(options: ApprovalOption[], pendentes: string[] = []): string {
  // Inter aprovou CONDICIONADO ao envio de documentos e é o único resultado positivo (sem valor/parcela até receber os documentos — Fabio 23/10, Jeane): avisa que aprovou e que as condições finais saem depois dos documentos.
  if (options.length && options.every((o) => o.condicionalSemNumeros)) {
    const blocos = options.map((o) => [
      '📋 Resumo da proposta:',
      `🏦 Instituição: ${o.instituicao}`,
      o.nome && `👤 Aprovado no nome de: ${o.nome} (2º participante da proposta)`,
      '✅ Situação: aprovado, condicionado ao envio de documentos',
      'ℹ️ Assim que o banco receber os documentos, ele libera as condições finais (valor, prazo e parcela) e eu te passo por aqui.',
    ].filter(Boolean).join('\n')).join('\n\n');
    const notaPendC = pendentes.length ? `\n\n⏳ Ainda em análise: ${pendentes.join(' e ')}. Se sair uma condição melhor, te aviso por aqui.` : '';
    return `✅ O ${options[0].instituicao} aprovou o seu crédito, condicionado ao envio de documentos!\n\n${blocos}${notaPendC}`;
  }
  const head = options.length > 1 ? `✅ Consegui ${options.length} opções de aprovação pra você escolher!` : '✅ Crédito aprovado!';
  const tail = options.length > 1 ? '\n\n👉 Qual dessas opções você prefere? É só me responder por aqui que eu sigo com a que você escolher.' : ''; // opção única: a mensagem acaba no resumo (Fabio 14/10)
  const { notaInter, notaPend } = approvalNotes(options, pendentes);
  return `${head}\n\n${options.map(approvalBlock).join('\n\n')}${notaInter}${notaPend}${tail}`;
}

/** Notas do fim do aviso: Inter condicional (Fabio 17/10, Luzia) e bancos que ainda estão analisando (Fabio 20/10). */
function approvalNotes(options: ApprovalOption[], pendentes: string[]): { notaInter: string; notaPend: string } {
  // Inter aprovou CONDICIONADO ao envio de documentos (sem números ainda): o aviso não espera por ele — informa a(s) aprovação(ões) que já saiu(ram) e diz que, com os documentos que o Inter pede, dá pra conseguir condição melhor lá (Fabio 17/10, Luzia).
  const notaInter = options.some((o) => o.interCondicional) ? '\n\nℹ️ O Inter também aprovou o seu crédito, condicionado ao envio de documentos. Depois que você enviar os documentos que ele pede, podemos conseguir uma condição ainda melhor lá.' : '';
  // Bancos que ainda estão analisando (Fabio 20/10: "dizer que está em análise na Creditas"): o cliente sabe que pode vir outra opção.
  const notaPend = pendentes.length ? `\n\n⏳ Ainda em análise: ${pendentes.join(' e ')}. Se sair uma condição melhor, te aviso por aqui.` : '';
  return { notaInter, notaPend };
}

/** Botão de cada proposta do aviso (Fabio 27/10: "separar as propostas com um botão: seguir com esta"). Título ≤ 20 caracteres (limite da Meta). */
export const CHOOSE_BUTTON = 'Seguir com esta';

/** O aviso com o botão "Seguir com esta" em cada proposta (Fabio 27/10, print da Fernanda: "separar as propostas com um botão: seguir com esta").
 *  1 opção: uma mensagem só (abertura + resumo + notas) com o botão. 2+ opções: a abertura, UMA mensagem por proposta com o botão e as notas do fim.
 *  Só com opções vindas das análises de crédito (cada uma sabe de qual análise veio) e dentro do limite da Meta pro texto com botão; senão null e vai o texto único de sempre. */
export function renderApprovalParts(options: ApprovalOption[], pendentes: string[] = [], prefixo = ''): { intro: string; blocks: { text: string; analysisId: string }[]; outro: string } | null {
  if (!options.length || options.some((o) => o.condicionalSemNumeros || !o.analysisId)) return null;
  const { notaInter, notaPend } = approvalNotes(options, pendentes);
  const parts = options.length === 1
    ? { intro: '', blocks: [{ text: `${prefixo}✅ Crédito aprovado!\n\n${approvalBlock(options[0])}${notaInter}${notaPend}`, analysisId: options[0].analysisId as string }], outro: '' }
    : {
      intro: `${prefixo}✅ Consegui ${options.length} opções de aprovação pra você escolher! Seguem abaixo, uma em cada mensagem — toque em *${CHOOSE_BUTTON}* na que você preferir.`,
      blocks: options.map((o) => ({ text: approvalBlock(o), analysisId: o.analysisId as string })),
      outro: `${notaInter}${notaPend}`.trim(),
    };
  return parts.blocks.every((b) => b.text.length <= INTERACTIVE_BODY_MAX) ? parts : null;
}
const INTERACTIVE_BODY_MAX = 1024; // limite da Meta pro texto de mensagem com botões

function approvalBlock(o: ApprovalOption): string {
  return [
    '📋 Resumo da proposta:',
    `🏦 Instituição: ${o.instituicao}`,
    o.nome && `👤 Aprovado no nome de: ${o.nome} (2º participante da proposta)`,
    // Creditas com dívidas a quitar (Fabio 03/11, Lucas: o aviso mostrou só "R$ 18 mil líquidos" e não disse que R$ 45 mil iam pra quitar as dívidas).
    o.dividas && `💳 Quitação das dívidas: ${o.dividas} (o banco paga direto)`,
    o.liquido ? `💰 Valor líquido${o.dividas ? ' pra você (depois de quitar as dívidas)' : ''}: ${o.valor}` : `💰 Valor aprovado: ${o.valor}`, // Fabio 15/10: sem o "(já descontados IOF, tarifa de cadastro e custas)"
    o.pedido && `ℹ️ Valor menor que o solicitado (você pediu ${o.pedido})`,
    // Qualquer banco: diz EM QUE PRAZO veio a menor (Fabio 19/10); no Inter, com prazo menor que o máximo, aconselha o prazo todo.
    o.aMenor && o.prazo && `💡 No prazo de ${o.prazo} a aprovação veio a menor.${o.prazoTodo ? ` Aconselho pegar o prazo todo (${o.prazoTodo}) para conseguir uma aprovação melhor.` : ''}`,
    o.quitacao && `🏠 Quitação do financiamento do imóvel: ${o.quitacao}`,
    o.troco && `💸 Troco pra você: ${o.troco}`,
    o.prazo && `📅 Prazo: ${o.prazo}`,
    o.taxa && `📈 Taxa de juros: ${o.taxa}`,
    o.primeiraParcela && `💵 1ª parcela: ${o.primeiraParcela}`,
    o.ultimaParcela && `💵 Última parcela: ${o.ultimaParcela}`,
    // Inter aprovado a menor: as parcelas exatas só saem depois do aceite no portal.
    o.aMenor && !o.primeiraParcela && `🧾 As parcelas exatas são confirmadas na formalização, conforme o valor e o prazo aprovados.`,
  ].filter(Boolean).join('\n');
}

// Texto da mensagem 2 (Fabio 14/10): cabeçalho único, "Documentos pessoais" + Imóvel, e os documentos do cônjuge/2º participante quando houver.
const DOCS_HEADER = 'Para seguir com a contratação do crédito encaminhar os seguintes documentos:';
const DOCS_MARK = 'encaminhar os seguintes documentos';
const DOCS_MARK_OLD = 'o banco pede os seguintes documentos';
// Fabio 27/10: nos bancos privados só RG/CNH e comprovante de residência (+ o imóvel); a documentação completa (estado civil, CPF, contracheque…) só na CAIXA (regra em ai-shared).
const FALLBACK_PESSOAIS = ['Documento de identificação (RG ou CNH)', 'Comprovante de residência'];
// Renda: em 17/10 (Luzia) ia SEMPRE na lista; em 27/10 o Fabio voltou à regra: SÓ quando o banco pede (buildDocsText). A equipe edita os itens na Resposta rápida "Documentos Home Equity" (seção "*Renda:*").
// Sempre com o NÚMERO (Fabio 19/10: "3 últimos extratos bancários" pra autônomo e "3 últimos contracheques, quando for o caso" pra assalariado).
const FALLBACK_RENDA = ['Comprovante de renda: 3 últimos contracheques (se for assalariado) ou 3 últimos extratos bancários (se for autônomo)', 'Declaração do Imposto de Renda (IRPF) completa, com o recibo de entrega (se declara)'];
// Fabio 27/10: inscrição e capa viram UM item (IPTU isento: manda a inscrição; sem a capa, a inscrição basta).
const FALLBACK_IMOVEL = ['Certidão de ônus reais/ Matrícula do imóvel', 'Inscrição Imobiliária/IPTU ou Capa do IPTU com as metragens'];

/** Linhas "• ..." de cada seção ("*Proponente:*" / "*Imóvel:*") da Resposta rápida "Documentos Home Equity" — a equipe edita lá. */
function parseDocsTemplate(body: string | null | undefined): { pessoais: string[]; imovel: string[]; renda: string[] } {
  const out = { pessoais: [] as string[], imovel: [] as string[], renda: [] as string[] };
  let cur: 'pessoais' | 'imovel' | 'renda' | null = null;
  for (const raw of String(body || '').split('\n')) {
    const l = raw.trim();
    if (/^\*?\s*(comprova[cç][aã]o de )?renda/i.test(l)) { cur = 'renda'; continue; }
    if (/^\*?\s*proponente/i.test(l)) { cur = 'pessoais'; continue; }
    if (/^\*?\s*im[oó]vel/i.test(l)) { cur = 'imovel'; continue; }
    const m = /^[•\-*]\s*(.+)$/.exec(l);
    if (cur && m) out[cur].push(m[1].trim());
  }
  return out;
}

/** Mensagem 2 do aviso de aprovação: documentos pessoais (+ os de renda SÓ se o banco pediu comprovação de renda) + os do CÔNJUGE/2º PARTICIPANTE quando houver + os do imóvel. */
export async function buildDocsText(accountId: string, options: ApprovalOption[], leadId?: string): Promise<string> {
  const tpl = await docsTemplate(accountId);
  const parsed = parseDocsTemplate(tpl?.body);
  const pessoais = parsed.pessoais.length ? parsed.pessoais : FALLBACK_PESSOAIS;
  const imovel = parsed.imovel.length ? parsed.imovel : FALLBACK_IMOVEL;
  // Cliente disse no formulário que NÃO possui a certidão de ônus/matrícula (ou não sabe): ela é ESSENCIAL (sem ela a contratação não conclui) — a lista continua pedindo e ele é convidado a contar o que tem do imóvel (Fabio 15/10).
  let semCertidao = false;
  if (leadId) {
    const l0 = await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true } });
    semCertidao = /^nao/.test(String(((l0?.customFields || {}) as Record<string, any>).possui_certidao || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim());
  }
  // RENDA SÓ QUANDO O BANCO PEDE (Fabio 27/10 — revoga o "renda SEMPRE na lista" de 17/10): a seção só entra se a resposta de um banco aprovado pediu documento de renda
  // (ou a equipe marcou `_rendaExigida` no card). Aí vão os itens que o banco pediu + a lista padrão de renda.
  // Fabio 14/11: a mesma regra de toda a documentação (`rendaExigida`: CAIXA/BRB ou a aprovação pediu; `_rendaExigida`/`_rendaDispensada` da equipe).
  const { bancoPediuRenda, bancosEmJogo } = require('./credit-analysis.service') as typeof import('./credit-analysis.service');
  const itensBanco = options.flatMap((o) => o.documentos?.itens || []);
  let pediuRenda = bancoPediuRenda(itensBanco);
  if (!pediuRenda && leadId) pediuRenda = (await bancosEmJogo(prisma, leadId).catch(() => null))?.rendaNecessaria === true;
  const renda: string[] = pediuRenda ? [...(parsed.renda.length ? parsed.renda : FALLBACK_RENDA)] : [];
  if (pediuRenda) for (const d of itensBanco) if (!renda.some((x) => normN(x) === normN(d))) renda.push(d); // + o que o banco pediu de renda (aprovado a menor)
  const lista = pessoais.map((d) => `• ${d}`).join('\n');
  const listaRenda = renda.map((d) => `• ${d}`).join('\n');
  let conjuge = '';
  if (leadId) {
    const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true } });
    const p2 = String(((lead?.customFields || {}) as Record<string, any>).participante_2 || '').trim();
    if (p2) conjuge = `\n\n*Documentos pessoais do cônjuge / 2º participante (${p2}):*\n${pessoais.map((d) => `• ${d}`).join('\n')}\n_Se moram juntos, o comprovante de residência pode ser o mesmo._`;
  }
  const imovelFinal = [...imovel];
  for (const o of options) for (const d of o.docsImovelExtra || []) if (!imovelFinal.some((x) => normN(x) === normN(d))) imovelFinal.push(d); // + o que o Inter pediu do imóvel e a lista padrão não cobre (ex.: quitação do condomínio)
  // Dívidas que o crédito vai quitar (Creditas, Fabio 03/11): o banco precisa do saldo atualizado de cada uma.
  const dividasTxt = options.some((o) => o.dividas) ? '\n\n*Dívidas que serão quitadas:*\n• Print ou descritivo do saldo devedor atualizado de cada dívida (com o nome do credor e o valor pra quitação)' : '';
  return `${DOCS_HEADER}\n\n*Documentos pessoais*\n${lista}${renda.length ? `\n\n*Comprovação de renda*\n${listaRenda}` : ''}${conjuge}${dividasTxt}\n\n*Imóvel:*\n${imovelFinal.map((d) => `• ${d}`).join('\n')}${semCertidao ? '\n_Se você não tiver a certidão de ônus/matrícula, me conta o que você tem do imóvel (escritura, matrícula, IPTU ou qualquer documento com o número da matrícula) que eu te ajudo._' : ''}`;
}

/** Texto de aprovação montado pro card (notas primeiro, aba Financiamento
 *  depois); null se faltar dado. Usado no envio e pra conferir sem enviar. */
/** Quando a análise foi feita no nome do 2º participante (ex.: titular invertido), o aviso ao cliente tem que dizer em nome de quem
 *  saiu a aprovação. Devolve, por instituição do texto, o nome (ou null quando é o titular normal). */
async function holderResolver(leadId: string): Promise<(instituicao: string) => string | null> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { name: true, customFields: true } });
  const cf = (lead?.customFields || {}) as Record<string, any>;
  const main = String(cf.participante_1 || lead?.name || '');
  const p2 = String(cf.participante_2 || '').trim();
  const norm = (s: string) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
  const analyses = await prisma.creditAnalysis.findMany({
    where: { leadId, status: { in: ['APPROVED', 'CONDITIONAL'] }, dryRun: false },
    orderBy: { createdAt: 'asc' }, select: { bank: true, holderName: true },
  });
  const overrides = await prisma.creditOverride.findMany({ where: { leadId }, select: { bank: true, data: true } });
  const byBank = new Map<string, string>();
  for (const a of analyses) if (a.holderName) byBank.set(a.bank, a.holderName);
  const inverted = new Set(overrides.filter((o) => (o.data as any)?.inverter === true).map((o) => o.bank));
  const bankOf = (inst: string) => (/inter/i.test(inst) ? 'INTER' : /creditas/i.test(inst) ? 'CREDITAS' : /santander|credimorar/i.test(inst) ? 'CREDIMORAR' : '');
  return (inst: string) => {
    const bank = bankOf(inst);
    const holder = (bank && byBank.get(bank)) || (bank && inverted.has(bank) && p2 ? p2 : '') || '';
    // O banco devolve o nome de REGISTRO; o cliente lê o nome social (Fabio 07/11).
    return holder && norm(holder) !== norm(main) ? (require('../lib/text') as typeof import('../lib/text')).paraNomeSocial(cf, holder) : null;
  };
}

async function withHolders(leadId: string, options: ApprovalOption[]): Promise<ApprovalOption[]> {
  const holder = await holderResolver(leadId).catch(() => null);
  return holder ? options.map((o) => ({ ...o, nome: holder(o.instituicao) || undefined })) : options;
}

/** Imóvel com financiamento (Fabio 15/10): na aprovação, diz quanto do valor vai QUITAR o imóvel e quanto sobra de TROCO pro cliente. O saldo vem do card ("Saldo devedor", que o print
 *  atualiza) ou, sem ele, do que a proposta informou em "Valor que falta para quitação". Só aparece quando o valor aprovado cobre a quitação. */
async function withPayoff(leadId: string, options: ApprovalOption[]): Promise<ApprovalOption[]> {
  try {
    const l = await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true } });
    const cf = (l?.customFields || {}) as Record<string, any>;
    const { parseBrl, proposalFinancing, saldoDevedorDoImovel } = require('./saldo-devedor.service') as typeof import('./saldo-devedor.service');
    // Santander só faz Home Equity com imóvel QUITADO (Fabio 17/12, Adiene: "por que mandou simulação e Santander? Santander não faz imóvel com saldo devedor, o certo seria Creditas"):
    // com saldo devedor, a aprovação do Santander sai do aviso quando há outra opção. Sozinha fica — foi uma pessoa que rodou (a rodada automática nem abre).
    if (options.some((o) => /santander/i.test(o.instituicao)) && (await saldoDevedorDoImovel(leadId, cf)) > 0) {
      const outros = options.filter((o) => !/santander/i.test(o.instituicao));
      if (outros.length) options = outros;
    }
    let saldo = parseBrl(cf.saldo_devedor);
    if (!(saldo > 0)) { const p = await proposalFinancing(leadId); if (p && p.quitado === false) saldo = p.falta; }
    if (!(saldo > 0)) return options;
    const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
    return options.map((o) => {
      const valor = parseBrl(o.valor);
      return valor > saldo ? { ...o, quitacao: brl(saldo), troco: brl(Math.round((valor - saldo) * 100) / 100) } : o;
    });
  } catch { return options; }
}

/** Opções aprovadas que a aba Análise de Crédito já registrou (a mais recente de cada banco, com valor). Números estruturados:
 *  é a fonte preferida; se não houver, cai nas notas e depois no card. */
const normN = (t: string) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
/** 1 = titular, 2 = 2º participante (esposa/segundo proponente): pelo CPF da análise, senão pelo nome mais parecido (ver whichParticipant). */
async function holderBucketer(leadId: string): Promise<(holder?: string | null, holderCpf?: string | null) => 1 | 2> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { name: true, customFields: true } });
  const cf = (lead?.customFields || {}) as Record<string, any>;
  const card = { name1: String(cf.participante_1 || lead?.name || ''), name2: String(cf.participante_2 || ''), cpf1: cf.cpf_1, cpf2: cf.cpf_2 };
  return (holder, holderCpf) => whichParticipant(card, holder, holderCpf);
}

/** "Documentos pendentes: Imóvel: Matrícula Imóvel, IPTU, Comprovante de Quitação Condominiais; NOME: Doc. Identificação, Registro Civil" → só o que o Inter pede do IMÓVEL e a lista padrão não cobre
 *  (matrícula e IPTU já estão nela; os pessoais também). Pura (testável). */
export function docsImovelDoInter(detail?: string | null): string[] {
  const m = /Documentos pendentes:\s*(.+?)(?:\s*$|\s*\))/is.exec(String(detail || ''));
  const seg = (m ? m[1] : '').split(';').map((t) => t.trim()).find((t) => /^im[oó]vel\s*:/i.test(t));
  if (!seg) return [];
  const out: string[] = [];
  for (const raw of seg.replace(/^im[oó]vel\s*:/i, '').split(',').map((t) => t.trim()).filter(Boolean)) {
    const n = normN(raw);
    if (/matricula|certidao|onus|iptu|inscricao/.test(n)) continue;
    out.push(/quita\w*\s+condomin/.test(n) ? 'Comprovante de quitação do condomínio' : raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase());
  }
  return out;
}

/** Uma análise aprovada → a opção do aviso (o texto que o cliente vê). */
function optionFromRow(r: CreditAnalysis, interCondicional: boolean): ApprovalOption {
  const label: Record<string, string> = { INTER: 'Banco Inter', CREDITAS: 'Creditas', CREDIMORAR: 'Santander' };
  return {
    analysisId: r.id,
    interCondicional,
    aMenor: /aprovad[oa] a menor/i.test(r.detail || ''),
    instituicao: label[r.bank] || r.bank,
    // Creditas: o cliente vê só o valor LÍQUIDO (regra do Fabio) — o total (bruto) não aparece no aviso.
    valor: money(r.netValue || r.approvedValue) as string,
    liquido: !!r.netValue,
    prazo: r.termMonths ? `${r.termMonths} meses` : undefined,
    taxa: r.rate ? r.rate.replace(/(\d)\.(\d)/g, '$1,$2') : undefined, // 1.40% → 1,40%
    primeiraParcela: money(r.firstInstallment),
    ultimaParcela: money(r.lastInstallment),
    pedido: /aprovad[oa] a menor/i.test(r.detail || '') ? (/pedido:?\s*(R\$\s*[\d.]+,\d{2})/i.exec(r.detail || '') || [])[1] : undefined,
    // Aprovado a menor SEM parcelas segura o aviso só onde a extensão refaz a simulação (Santander). No INTER as parcelas só existem depois que o cliente aceita a proposta no portal
    // ("Seguir com proposta"): segurar o aviso por isso era um beco sem saída — o cliente nunca ficava sabendo da aprovação (Luiz Fernando e Jézer, 20/10; Fabio: "o CRM deveria dizer que houve aprovação a menor no Inter").
    incompleta: /aprovad[oa] a menor/i.test(r.detail || '') && !r.firstInstallment && r.bank !== 'INTER',
    // A extensão tentou simular o valor aprovado e o portal recusou (Jairo/Carla, 07/11: o simulador do Credimorar só simula a partir de R$ 30 mil financiados — o Santander aprovou R$ 28 mil e R$ 25 mil).
    semSimulacao: (/N[aã]o consegui simular os valores aprovados \(([^)]+)\)/i.exec(r.detail || '') || [])[1],
    // Fabio 19/10 (Jézer): aprovado a menor no Inter num prazo menor que o máximo → o aviso diz que NO PRAZO veio a menor e aconselha o prazo todo (aprovação melhor).
    prazoTodo: r.bank === 'INTER' && /aprovad[oa] a menor/i.test(r.detail || '') && r.termMonths && r.termMonths < INTER_MAX_TERM ? `${INTER_MAX_TERM} meses` : undefined,
    documentos: /aprovad[oa] a menor/i.test(r.detail || '') ? parseDocumentosExigidos(r.detail) || undefined : undefined,
    dividas: (/d[ií]vidas a quitar\s*(R\$\s*[\d.]+,\d{2})/i.exec(r.detail || '') || [])[1],
  };
}

export async function optionsFromAnalyses(leadId: string): Promise<ApprovalOption[] | null> {
  const rows = await prisma.creditAnalysis.findMany({
    // Só os bancos do Home Equity: as linhas do Financiamento (CREDIMORAR_FH, INTER_FH…) têm o aviso próprio (fh-approval) — Pedro Paulo, 29/10.
    where: { leadId, dryRun: false, bank: { in: ['INTER', 'CREDITAS', 'CREDIMORAR'] }, status: { in: ['APPROVED', 'CONDITIONAL', 'REJECTED'] }, createdAt: { gte: new Date(Date.now() - 45 * 86_400_000) } },
    orderBy: { createdAt: 'asc' },
  });
  const bucket = await holderBucketer(leadId);
  const { abaixoDoSimuladorSantander } = require('./credit-auto.service') as typeof import('./credit-auto.service');
  // O veredito MAIS RECENTE de cada banco+PARTICIPANTE vale: se depois de aprovado o banco negou (ex.: Creditas nega a análise seguinte à pré-qualificação), não oferece
  // mais essa opção — mas a negativa do titular não apaga a aprovação do 2º participante (esposa/segundo proponente) no mesmo banco.
  const byKey = new Map<string, (typeof rows)[number]>();
  const ultimo = new Map<string, (typeof rows)[number]>(); // último veredito (qualquer status) de cada banco+participante
  for (const r of rows) {
    const k = `${r.bank}|${bucket(r.holderName, r.holderCpf)}`;
    ultimo.set(k, r);
    // Santander aprovado a menor abaixo de R$ 30 mil conta como reprovação (Fabio 13/11, Alexandre): o simulador do Credimorar não abre, não há parcelas — não vira opção do aviso.
    if (r.status === 'REJECTED' || abaixoDoSimuladorSantander(r)) { if (r.source !== 'AI_CHANGE') byKey.delete(k); } // recusa de outro prazo/valor pedido pelo cliente não desfaz a aprovação anterior
    else if (r.approvedValue != null) byKey.set(k, r);
  }
  // Por banco, a aprovação de MAIOR valor (titular ou 2º participante).
  const byBank = new Map<string, (typeof rows)[number]>();
  for (const r of byKey.values()) {
    const cur = byBank.get(r.bank);
    if (!cur || (r.netValue || r.approvedValue || 0) > (cur.netValue || cur.approvedValue || 0)) byBank.set(r.bank, r);
  }
  const label: Record<string, string> = { INTER: 'Banco Inter', CREDITAS: 'Creditas', CREDIMORAR: 'Santander' };
  const interCondicional = !byBank.has('INTER') && Array.from(ultimo.values()).some((r) => r.bank === 'INTER' && r.status === 'CONDITIONAL' && r.approvedValue == null);
  const options = Array.from(byBank.values())
    .sort((a, b) => (b.netValue || b.approvedValue || 0) - (a.netValue || a.approvedValue || 0))
    .map((r) => optionFromRow(r, interCondicional));
  if (!options.length) {
    // Único resultado positivo é o Inter CONDICIONAL (sem valor até receber os documentos): o cliente é avisado do mesmo jeito (Fabio 23/10, Jeane: "o Inter também tem a mesma coisa que o Santander").
    const cond = Array.from(ultimo.values()).filter((r) => r.bank === 'INTER' && r.status === 'CONDITIONAL' && r.approvedValue == null).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
    if (!cond) return null;
    return [{ condicionalSemNumeros: true, instituicao: label.INTER, valor: '', docsImovelExtra: docsImovelDoInter(cond.detail) }];
  }
  // REGRA DO FABIO (14/10): aprovado no INTER pelo valor TOTAL — no nome do titular, da esposa ou do 2º proponente — é SEMPRE o que vai ao cliente (menor taxa, valor total).
  // Aprovação parcial ("a menor") de outro banco NÃO entra no aviso quando algum banco aprovou o valor total.
  const interTotal = options.find((o) => o.instituicao === 'Banco Inter' && !o.aMenor && !o.incompleta);
  if (interTotal) return [interTotal];
  const totais = options.filter((o) => !o.aMenor);
  return totais.length ? totais : options;
}

/** A aprovação que o cliente recebe é "a menor" (nenhum banco aprovou o valor pedido)? Então NÃO há como aprovar mais (Fabio 26/10, Gabriela: Inter aprovou R$ 125 mil de R$ 145 mil e o CRM refez a análise
 *  com saldo + troco): o saldo devedor passa a ser só informativo — o CRM calcula o troco (valor aprovado − saldo) e avisa o cliente. `valor` = a maior aprovação. */
export async function aprovacaoAMenor(leadId: string): Promise<{ aMenor: boolean; valor: number }> {
  const opts = await optionsFromAnalyses(leadId).catch(() => null);
  if (!opts || !opts.length || opts.some((o) => o.condicionalSemNumeros)) return { aMenor: false, valor: 0 };
  const { parseBrl } = require('./saldo-devedor.service') as typeof import('./saldo-devedor.service');
  return { aMenor: opts.every((o) => o.aMenor), valor: Math.max(...opts.map((o) => parseBrl(o.valor))) };
}

/** O valor APROVADO de onde sai o troco (Fabio 13/11: "quando tem saldo devedor o CRM apenas subtrai o valor aprovado sobre o valor do saldo devedor para obter o troco"): a proposta
 *  ESCOLHIDA (⭐) do Home Equity; sem escolha, a MAIOR do aviso (líquido na Creditas). 0 = não achou aprovação com valor. */
export async function valorAprovadoParaTroco(leadId: string): Promise<{ valor: number; aMenor: boolean }> {
  const esc = await prisma.creditAnalysis.findFirst({
    where: { leadId, chosen: true, dryRun: false, bank: { in: ['INTER', 'CREDITAS', 'CREDIMORAR'] }, status: { in: ['APPROVED', 'CONDITIONAL'] }, approvedValue: { not: null } },
    orderBy: { createdAt: 'desc' }, select: { approvedValue: true, netValue: true, detail: true },
  }).catch(() => null);
  if (esc && (esc.netValue || esc.approvedValue)) return { valor: Number(esc.netValue || esc.approvedValue) || 0, aMenor: /aprovad[oa] a menor/i.test(esc.detail || '') };
  const am = await aprovacaoAMenor(leadId);
  return { valor: am.valor > 0 ? am.valor : 0, aMenor: am.aMenor };
}

/** Bancos que APROVARAM (último veredito de cada banco+participante) mas ainda sem os números gravados — o aviso espera, senão sai só a outra opção (Alexandre/Larissa, 14/10). */
export async function aprovadasSemNumeros(leadId: string): Promise<string[]> {
  const rows = await prisma.creditAnalysis.findMany({
    where: { leadId, dryRun: false, status: { in: ['APPROVED', 'CONDITIONAL', 'REJECTED'] }, createdAt: { gte: new Date(Date.now() - 45 * 86_400_000) } },
    orderBy: { createdAt: 'desc' },
  });
  const bucket = await holderBucketer(leadId);
  const visto = new Set<string>();
  const out = new Set<string>();
  for (const r of rows) {
    const k = `${r.bank}|${bucket(r.holderName, r.holderCpf)}`;
    if (visto.has(k)) continue;
    visto.add(k);
    if (r.status !== 'REJECTED' && r.approvedValue == null && !(r.bank === 'INTER' && r.status === 'CONDITIONAL')) out.add(r.bank); // Inter 'condicional' = pede documentos, sem números até receber: não segura o aviso (Fabio 17/10)
  }
  return Array.from(out);
}

export async function buildApprovalText(leadId: string): Promise<{ text: string; source: 'analises' | 'notas' | 'card'; options: ApprovalOption[] } | null> {
  const fromAnalyses = await optionsFromAnalyses(leadId).catch(() => null);
  if (fromAnalyses) { const o = await withPayoff(leadId, await withHolders(leadId, fromAnalyses)); return { text: renderApprovalText(o), source: 'analises', options: o }; }
  // Duas tentativas nas notas antes de cair na aba Financiamento: a leitura
  // pode variar e a trava de números descarta resposta com valor que não
  // está escrito na nota.
  const fromNotes = (await optionsFromNotes(leadId).catch(() => null)) || (await optionsFromNotes(leadId).catch(() => null));
  if (fromNotes) { const o = await withPayoff(leadId, await withHolders(leadId, fromNotes)); return { text: renderApprovalText(o), source: 'notas', options: o }; }
  const fromCard = await optionFromCard(leadId).catch(() => null);
  if (!fromCard) return null;
  const oc = await withPayoff(leadId, await withHolders(leadId, fromCard));
  return { text: renderApprovalText(oc), source: 'card', options: oc };
}

/** Banco do PDF da simulação (Fabio 14/10): a proposta que o cliente ESCOLHEU ou, sem escolha, a de MENOR TAXA entre as aprovadas
 *  (o veredito mais recente de cada banco vale). Só UM banco por vez. */
async function pickApprovedSimulationInstitution(leadId: string): Promise<{ institution: string; why: string } | null> {
  const rows = await prisma.creditAnalysis.findMany({
    where: { leadId, dryRun: false, status: { in: ['APPROVED', 'CONDITIONAL', 'REJECTED'] }, createdAt: { gte: new Date(Date.now() - 45 * 86_400_000) } },
    orderBy: { createdAt: 'asc' },
  });
  // O PDF TEM que ser da opção que o cliente VÊ no aviso (João Henrique 15/10: o aviso oferecia o Creditas de R$ 274 mil e o PDF foi do Inter "aprovado a menor" de R$ 114 mil).
  const noAviso = await optionsFromAnalyses(leadId).catch(() => null);
  const bancosDoAviso = new Set<string>((noAviso || []).map((o) => (/inter/i.test(o.instituicao) ? 'INTER' : /creditas/i.test(o.instituicao) ? 'CREDITAS' : /santander|credimorar/i.test(o.instituicao) ? 'CREDIMORAR' : '')));
  const byBank = new Map<string, (typeof rows)[number]>();
  for (const r of rows) {
    if (r.status === 'REJECTED') byBank.delete(r.bank);
    else if (r.approvedValue != null && r.bank !== 'CREDITAS' && (!noAviso || bancosDoAviso.has(r.bank))) byBank.set(r.bank, r); // Creditas: sem PDF (o simulador do portal não é a proposta aprovada)
  }
  const { pickSimulationBank } = require('./credit-analysis.service') as typeof import('./credit-analysis.service');
  const pick = pickSimulationBank(Array.from(byBank.values()).map((r) => ({ bank: r.bank, rate: r.rate, chosen: r.chosen, firstInstallment: r.firstInstallment })));
  if (!pick) return null;
  const map: Record<string, string> = { CREDIMORAR: 'SANTANDER', INTER: 'INTER', CREDITAS: 'CREDITAS' };
  return map[pick.bank] ? { institution: map[pick.bank], why: pick.why } : null;
}

/** Logo depois do texto com as condições de aprovação (Fabio 14/10): pede o PDF da simulação (modelo A&F) de UM banco — o que o cliente
 *  escolheu ou o de menor taxa. A extensão do banco lê os dados e o CRM manda o PDF sozinho em ~1-2 min. Nunca derruba o aviso. */
export async function requestSimulationsAfterApproval(p: { accountId: string; leadId: string; userId?: string }): Promise<string[]> {
  try {
    const pick = await pickApprovedSimulationInstitution(p.leadId);
    if (!pick) return [];
    const { requestSimulationDocs } = require('./simulation-doc.service') as typeof import('./simulation-doc.service');
    const r = await requestSimulationDocs(prisma, { accountId: p.accountId, leadId: p.leadId, institutions: [pick.institution], userId: p.userId, source: p.userId ? 'USER' : 'AI', skipIfSentWithinHours: 12 });
    if (r.created.length) {
      console.log(`[Aprovação] simulação em PDF pedida (${pick.institution} — ${pick.why}) logo depois das condições`);
      await prisma.note.create({ data: { leadId: p.leadId, type: 'COMMENT', content: `📄 Simulação em PDF pedida: ${pick.institution} (${pick.why}). Sai pelo WhatsApp assim que a extensão ler no portal.` } }).catch(() => {});
    }
    return r.created.map((c) => c.institution);
  } catch (e: any) {
    console.error('[Aprovação] não consegui pedir o PDF da simulação:', e?.message);
    return [];
  }
}

/** Manda o resumo da aprovação com o botão "Seguir com esta" em cada proposta (Fabio 27/10, Fernanda: "separar as propostas com um botão: seguir com esta"):
 *  2+ propostas = a abertura, UMA mensagem por proposta com o botão e, por fim, as notas (Inter condicional / bancos ainda em análise); 1 proposta = uma mensagem com o botão.
 *  Sem as partes (opção lida das notas/do card, Inter condicional sem números): o texto único de sempre.
 *  Se a 1ª proposta não sair com botão (ex.: falha da Meta), cai no texto único — o cliente nunca fica com o aviso pela metade. */
async function sendApprovalSummary(p: { accountId: string; leadId: string; userId?: string; io?: any }, text: string, parts: ReturnType<typeof renderApprovalParts>): Promise<{ success: boolean; error?: string }> {
  const { sendOutboundWhatsApp } = require('./message.service') as typeof import('./message.service');
  const base = { accountId: p.accountId, leadId: p.leadId, userId: p.userId, io: p.io };
  if (!parts) return sendOutboundWhatsApp({ ...base, content: text });
  const pausa = () => new Promise((resolve) => setTimeout(resolve, 1200)); // na ordem certa no WhatsApp do cliente
  if (parts.intro) {
    const abertura = await sendOutboundWhatsApp({ ...base, content: parts.intro });
    if (!abertura.success) return abertura;
  }
  for (let i = 0; i < parts.blocks.length; i++) {
    if (i || parts.intro) await pausa();
    const r = await sendOutboundWhatsApp({ ...base, content: parts.blocks[i].text, buttons: [CHOOSE_BUTTON] });
    if (!r.success) {
      console.error(`[Aprovação] proposta ${i + 1} com botão não saiu (${r.error}) — mando ${i === 0 ? 'o texto único' : 'o resto em texto'}`);
      const resto = parts.blocks.slice(i).map((b) => b.text).join('\n\n');
      const t = await sendOutboundWhatsApp({ ...base, content: i === 0 ? text : `${resto}${parts.outro ? `\n\n${parts.outro}` : ''}\n\n👉 É só me responder por aqui qual opção você prefere.` });
      return t.success ? { success: true } : t;
    }
  }
  if (parts.outro) { await pausa(); await sendOutboundWhatsApp({ ...base, content: parts.outro }); }
  return { success: true };
}

/** Bancos do Home Equity com aprovação (com valor) no card — o mesmo critério do poller da vistoria pra saber se o CRM segue sozinho (1 banco) ou se o cliente escolhe (2+). */
export async function bancosAprovadosHe(leadId: string): Promise<string[]> {
  const rows = await prisma.creditAnalysis.findMany({ where: { leadId, dryRun: false, bank: { in: ['INTER', 'CREDITAS', 'CREDIMORAR'] }, status: { in: ['APPROVED', 'CONDITIONAL'] }, approvedValue: { not: null } }, select: { bank: true } });
  return Array.from(new Set(rows.map((r) => r.bank)));
}

/** DOCUMENTAÇÃO COMPLETA → AS PROPOSTAS APROVADAS VÃO AO CLIENTE PRA ELE ESCOLHER (Fabio 28/10: "o cliente precisa escolher uma proposta após encaminhar toda a documentação";
 *  12/11: "encaminhe as propostas aprovadas ao cliente para que ele escolha clicando em Seguir com esta. Orientar ele a clicar.").
 *  Uma mensagem por proposta com o botão "Seguir com esta" (o clique marca a ⭐ e a contratação segue por aquele banco), com a orientação de tocar no botão na abertura e no fim.
 *  Só quando o CRM não sabe sozinho por qual banco seguir: nenhuma ⭐ e 2+ bancos aprovados (com 1 banco a contratação já segue por ele). Se o aviso de aprovação mostrou só uma
 *  proposta (Inter pelo valor total), vai essa uma, pra ele confirmar no botão.
 *  `quem` 'auto' (conferência de documentos e poller da vistoria): só com a IA do card ligada, uma vez por card (`_escolhaPedidaAt`), sem rodada de análise em andamento.
 *  `quem` 'equipe' (botão "Mandar propostas pra escolher" do card — Fabio 12/11: com a IA desligada nada sai sozinho, a equipe decide quando mandar): vale com a IA desligada e pode repetir. */
export async function sendProposalChoice(p: { accountId: string; leadId: string; io?: any; userId?: string; quem: 'auto' | 'equipe'; abertura?: string }): Promise<{ ok: boolean; error?: string; propostas?: number; espera?: boolean }> {
  const { accountId, leadId } = p;
  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { name: true, status: true, aiAutoReplyActive: true, customFields: true } });
  if (!lead || lead.status !== 'OPEN') return { ok: false, error: 'Card não encontrado ou já fechado.' };
  const cf = (lead.customFields || {}) as Record<string, any>;
  if (cf._autoPaused) return { ok: false, error: 'O STOP TOTAL deste cliente está ligado.' };
  if (p.quem === 'auto' && !lead.aiAutoReplyActive) return { ok: false, error: 'IA do card desligada' };
  if (p.quem === 'auto' && cf._escolhaPedidaAt) return { ok: false, error: 'As propostas já foram mandadas pra escolher.' };
  if (await prisma.creditAnalysis.findFirst({ where: { leadId, chosen: true }, select: { id: true } })) return { ok: false, error: 'O cliente já tem uma proposta escolhida (⭐).' };
  const bancos = await bancosAprovadosHe(leadId);
  if (p.quem === 'auto' && bancos.length < 2) return { ok: false, error: 'Só um banco aprovado: a contratação segue por ele.' };
  // Rodada nova em andamento (ex.: o print do saldo devedor chegou e o CRM refaz a análise com o valor novo): espera o resultado, senão vão os números velhos.
  if (p.quem === 'auto' && (await prisma.creditAnalysis.findFirst({ where: { leadId, dryRun: false, status: { in: ['REQUESTED', 'RUNNING', 'SENT'] }, createdAt: { gte: new Date(Date.now() - 24 * 3_600_000) } }, select: { id: true } }))) return { ok: false, error: 'Rodada de análise em andamento.', espera: true };
  if (!(await whatsappWindowOpen(leadId))) return { ok: false, error: 'Conversa fechada (mais de 24 h sem mensagem do cliente): o botão só chega com a conversa aberta.' };
  // Só as análises de crédito (cada proposta sabe de qual análise veio — é o que o botão marca). Sem cair na leitura das notas com IA: o poller chama isto a cada minuto.
  const fromAnalyses = await optionsFromAnalyses(leadId).catch(() => null);
  if (!fromAnalyses?.length) return { ok: false, error: 'Não achei proposta aprovada com valor nas análises do card.' };
  const options = await withPayoff(leadId, await withHolders(leadId, fromAnalyses));
  if (options.some((o) => o.condicionalSemNumeros || !o.analysisId)) return { ok: false, error: 'Há proposta sem os números (aprovação condicional): mande à mão.' };
  const blocks = options.map((o) => ({ text: approvalBlock(o), analysisId: o.analysisId as string }));
  if (blocks.some((b) => b.text.length > INTERACTIVE_BODY_MAX)) return { ok: false, error: 'O texto de uma proposta passa do limite do WhatsApp pra mensagem com botão: mande à mão.' };

  const n = blocks.length;
  const abertura = p.abertura || (p.quem === 'equipe' ? 'Sua documentação está completa! ✅' : 'Recebi toda a documentação, obrigada!');
  const intro = n > 1
    ? `${abertura}\n\nAgora falta só você escolher com qual proposta quer seguir. Vou te mandar as ${n} propostas aprovadas, uma em cada mensagem: toque no botão *${CHOOSE_BUTTON}* embaixo da que você preferir. 👇`
    : `${abertura}\n\nPra eu seguir com o banco, confirme a proposta abaixo tocando no botão *${CHOOSE_BUTTON}* embaixo dela. 👇`;
  const { notaInter, notaPend } = approvalNotes(options, []);
  const lembrete = n > 1
    ? `👆 É só tocar em *${CHOOSE_BUTTON}* na proposta que você escolher (ou me responder aqui o nome do banco). Se ficar com dúvida entre elas, me chama que eu te ajudo a comparar.`
    : `👆 É só tocar em *${CHOOSE_BUTTON}* pra confirmar.`;
  const outro = [`${notaInter}${notaPend}`.trim(), lembrete].filter(Boolean).join('\n\n');
  // Se a 1ª proposta não sair com o botão, vai tudo num texto só, pedindo a resposta por escrito.
  const textoUnico = `${abertura}\n\nAgora falta só você escolher com qual proposta quer seguir:\n\n${blocks.map((b) => b.text).join('\n\n')}${notaInter}${notaPend}\n\n👉 É só me responder por aqui qual opção você prefere.`;
  // Só a chave (jsonb_set): regravar o card inteiro apaga o que outro processo gravou no meio (corrida no customFields, 29/10).
  // No automático a marca é RESERVADA antes de enviar: a conferência de documentos e o poller da vistoria podem chegar aqui no mesmo minuto — só um manda.
  const marca = JSON.stringify(new Date().toISOString());
  if (p.quem === 'auto') {
    const reservou = await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = jsonb_set(COALESCE("customFields", '{}'::jsonb), '{_escolhaPedidaAt}', ${marca}::jsonb, true) WHERE id = ${leadId} AND NOT jsonb_exists(COALESCE("customFields", '{}'::jsonb), '_escolhaPedidaAt')`;
    if (!reservou) return { ok: false, error: 'As propostas já foram mandadas pra escolher.' };
  }
  const sent = await sendApprovalSummary({ accountId, leadId, io: p.io, userId: p.userId }, textoUnico, { intro, blocks, outro });
  if (!sent.success) {
    if (p.quem === 'auto') await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = "customFields" - '_escolhaPedidaAt' WHERE id = ${leadId}`; // não saiu nada: o poller tenta de novo
    return { ok: false, error: sent.error || 'O WhatsApp não aceitou a mensagem.' };
  }
  if (p.quem === 'equipe') await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = jsonb_set(COALESCE("customFields", '{}'::jsonb), '{_escolhaPedidaAt}', ${marca}::jsonb, true) WHERE id = ${leadId}`;
  const quem = p.quem === 'equipe' && p.userId ? (await prisma.user.findUnique({ where: { id: p.userId }, select: { name: true } }).catch(() => null))?.name || 'A equipe' : null;
  const lista = options.map((o) => o.instituicao).join(', ');
  await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `🗳️ ${quem ? `${quem} mandou` : 'Documentação completa e nenhuma proposta escolhida: mandei'} ao cliente ${n > 1 ? `as ${n} propostas aprovadas (${lista})` : `a proposta aprovada (${lista}) pra ele confirmar`}, cada uma com o botão "${CHOOSE_BUTTON}", com a orientação de tocar no botão. Quando ele tocar, a ⭐ é marcada e a contratação segue por esse banco.` } }).catch(() => {});
  logActivity({ accountId, userId: p.userId || null, userName: quem || 'Assistente IA', action: quem ? 'lead_updated' : 'ai_replied', leadId, leadName: lead.name, summary: `documentação completa: mandou ${n > 1 ? `as ${n} propostas` : 'a proposta'} com o botão "${CHOOSE_BUTTON}" pro cliente escolher` });
  p.io?.to(`lead:${leadId}`).emit('lead_updated', { leadId });
  return { ok: true, propostas: n };
}

/** Conferência de documentos (documentação completa): manda as propostas pra escolher, se for o caso. true = mandou (a mensagem já diz que a documentação chegou). */
export async function askProposalChoice(accountId: string, leadId: string, io?: any, abertura = 'Recebi toda a documentação, obrigada!'): Promise<boolean> {
  return (await sendProposalChoice({ accountId, leadId, io, quem: 'auto', abertura })).ok;
}

/** Bloco pra IA da conversa: card já em contratação (documentação completa), 2+ bancos aprovados e nenhuma proposta escolhida — confirmar com o cliente. */
export async function aiEscolhaPendenteContext(leadId: string): Promise<string> {
  const l = await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true, pipeline: { select: { name: true } } } });
  if (!l || !/contrata/i.test(l.pipeline?.name || '')) return '';
  if (await prisma.creditAnalysis.findFirst({ where: { leadId, chosen: true }, select: { id: true } })) return '';
  const nome: Record<string, string> = { INTER: 'Inter', CREDITAS: 'Creditas', CREDIMORAR: 'Santander' };
  const bancos = Array.from(new Set((await prisma.creditAnalysis.findMany({ where: { leadId, dryRun: false, status: 'APPROVED', approvedValue: { gt: 0 } }, select: { bank: true } })).map((a) => nome[a.bank] || a.bank)));
  if (bancos.length < 2) return '';
  const mandadas = !!((l.customFields || {}) as Record<string, any>)._escolhaPedidaAt;
  return `ESCOLHA DA PROPOSTA PENDENTE (Fabio 28/10: "o cliente precisa escolher uma proposta após encaminhar toda a documentação"): a documentação já está completa, mas o cliente ainda não disse com qual proposta vai seguir (aprovados: ${bancos.join(', ')}). Antes de falar de qualquer passo da contratação (vistoria, laudo, contrato), confirme com ele qual proposta quer seguir — se ele tiver dúvida, compare as condições do bloco de análise.${mandadas ? ` As propostas JÁ foram mandadas a ele, uma por mensagem, cada uma com o botão "${CHOOSE_BUTTON}" (Fabio 12/11: "orientar ele a clicar"): oriente-o a tocar no botão "${CHOOSE_BUTTON}" embaixo da proposta que ele preferir; não reescreva as propostas.` : ''} Quando ele disser por escrito qual banco, marque "chooseBank". Nunca escolha por ele.`;
}

/** Cliente tocou em "Sim, quero saber" no template de aprovação. true = tratou. */
export async function maybeSendApprovalOnYes(accountId: string, leadId: string, text: string, io: any): Promise<boolean> {
  if (!YES_RE.test(text.trim())) return false;
  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { id: true, name: true, userId: true, pipeline: { select: { department: { select: { name: true } } } } } });
  if (!lead) return false;
  // Financiamento (Fabio 13/11): as condições são as propostas do FH, uma por banco com "Seguir com esta" (fh-approval) — não o aviso do Home Equity.
  if (/habita/i.test(lead.pipeline?.department?.name || '')) {
    const ok = await (require('./fh-approval.service') as typeof import('./fh-approval.service')).avisoFhAgora(accountId, leadId, io).catch((e: any) => { console.error('[Financiamento] Ver as condições:', e?.message); return false; });
    if (!ok) {
      await prisma.note.create({ data: { leadId, type: 'COMMENT', content: '⚠️ O cliente pediu as condições no botão do aviso (Financiamento), mas não achei proposta aprovada pra mandar. Mande à mão — a conversa está aberta.' } }).catch(() => {});
      const { sendPushToAccount } = require('./push.service') as typeof import('./push.service');
      sendPushToAccount(accountId, { title: `${lead.name}: quer saber as condições`, body: 'Financiamento: pediu as condições no botão do aviso — mande à mão.', leadId }, lead.userId ? [lead.userId] : undefined).catch(() => {});
    }
    return true;
  }
  const built = await buildApprovalText(leadId);
  if (!built) {
    await prisma.note.create({ data: { leadId, type: 'COMMENT', content: '⚠️ O cliente pediu as condições no botão do aviso (crédito aprovado), mas não achei as condições de aprovação nas notas nem na aba Financiamento. Mande as condições à mão — a conversa está aberta.' } }).catch(() => {});
    const { sendPushToAccount } = require('./push.service') as typeof import('./push.service');
    sendPushToAccount(accountId, { title: `${lead.name}: quer saber as condições`, body: 'Pediu as condições no botão do aviso — mande as condições de aprovação.', leadId }).catch(() => {});
    io?.to(lead.userId ? `user_${lead.userId}` : `account_${accountId}`).emit('ai_handoff', { leadId, leadName: lead.name, reason: 'Cliente quer saber as condições da aprovação — mande à mão (não achei as condições no card).' });
    return true;
  }
  const { sendOutboundWhatsApp } = require('./message.service') as typeof import('./message.service');
  const sent = await sendApprovalSummary({ accountId, leadId, io }, built.text, built.source === 'analises' ? renderApprovalParts(built.options) : null);
  if (sent.success) {
    await prisma.lead.update({ where: { id: leadId }, data: { aiAutoReplyActive: true } }).catch(() => {});
    logActivity({ accountId, userId: null, userName: 'Assistente IA', action: 'ai_replied', leadId, leadName: lead.name, summary: `mandou as condições de aprovação (dados ${built.source === 'analises' ? 'das análises de crédito' : built.source === 'notas' ? 'das notas' : 'do card'}) — cliente tocou em "Sim, quero saber"` });
    console.log(`[Aprovação] ${lead.name}: condições enviadas (dados ${built.source === 'analises' ? 'das análises de crédito' : built.source === 'notas' ? 'das notas' : 'do card'})`);
    // Mensagem 2: documentos (uma vez só por cliente).
    if (!(await docsAlreadySent(leadId))) {
      await new Promise((resolve) => setTimeout(resolve, 2500));
      const docsText = await buildDocsText(accountId, built.options, leadId);
      await sendOutboundWhatsApp({ accountId, leadId, content: docsText, io });
    }
    await sendOutroCanalAviso({ accountId, leadId, io }); // Fabio 29/10
    requestSimulationsAfterApproval({ accountId, leadId }).catch(() => {});
  }
  return true;
}

/** Cliente tocou em "Seguir com esta" numa proposta do aviso (Fabio 27/10). A Meta manda o wamid da mensagem da proposta (context.id): o CRM acha a proposta,
 *  marca como ESCOLHIDA (⭐ + aba Financiamento, o mesmo que o botão da equipe), avisa a equipe e confirma ao cliente. true = tratou (a IA não responde por cima). */
export async function maybeHandleChooseButton(accountId: string, leadId: string, text: string, repliedWamid: string | undefined, io: any): Promise<boolean> {
  if (norm(text) !== norm(CHOOSE_BUTTON)) return false;
  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { id: true, name: true, userId: true, aiAutoReplyActive: true } });
  if (!lead) return false;
  const { sendPushToAccount } = require('./push.service') as typeof import('./push.service');
  const { sendOutboundWhatsApp } = require('./message.service') as typeof import('./message.service');
  const msg = repliedWamid ? await prisma.message.findFirst({ where: { externalId: repliedWamid, leadId, direction: 'OUTBOUND' }, select: { content: true } }) : null;
  const par = msg ? approvalPairs(msg.content || '')[0] : undefined;
  if (!par) {
    await prisma.note.create({ data: { leadId, type: 'COMMENT', content: '⚠️ O cliente tocou em "Seguir com esta", mas não achei de qual proposta era o botão. Confirme com ele qual opção quer seguir.' } }).catch(() => {});
    sendPushToAccount(accountId, { title: `${lead.name}: escolheu uma proposta`, body: 'Tocou em "Seguir com esta", mas não achei qual — confirme com o cliente.', leadId }).catch(() => {});
    return true;
  }
  // A proposta ainda vale? (o último veredito de cada banco: se o banco negou depois do aviso, ela some das opções)
  const opts = await withHolders(leadId, (await optionsFromAnalyses(leadId).catch(() => null)) || []);
  const mesmoNome = (o: ApprovalOption) => (o.nome || '') === par.nome;
  const alvo = opts.find((o) => o.instituicao === par.inst && o.valor === par.val && mesmoNome(o)) || opts.find((o) => o.instituicao === par.inst && mesmoNome(o));
  const qual = `${/creditas/i.test(par.inst) ? 'da' : 'do'} ${par.inst}${par.nome ? ` (no nome de ${par.nome})` : ''}`;
  let escolhida = false;
  let jaEra = false;
  if (alvo?.analysisId) {
    jaEra = !!(await prisma.creditAnalysis.findUnique({ where: { id: alvo.analysisId }, select: { chosen: true } }))?.chosen;
    try { await chooseAnalysis(prisma, { accountId, id: alvo.analysisId, userName: 'cliente, no botão "Seguir com esta"' }); escolhida = true; }
    catch (e: any) { console.warn('[Aprovação] escolha pelo botão falhou:', e?.message); }
  }
  // Tocou de novo no mesmo botão: já está escolhida e já confirmamos há pouco — não repete a confirmação.
  if (escolhida && jaEra && (await prisma.message.count({ where: { leadId, direction: 'OUTBOUND', content: { contains: `seguir com a proposta ${qual}` }, createdAt: { gte: new Date(Date.now() - 6 * 3_600_000) } } }))) return true;
  if (!escolhida) await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `⚠️ O cliente tocou em "Seguir com esta" na proposta ${qual} (${par.val}), mas ela não está mais entre as opções aprovadas (o banco mudou o resultado depois do aviso?). Confira e fale com ele.` } }).catch(() => {});
  sendPushToAccount(accountId, { title: `${lead.name}: escolheu a proposta ${qual}`, body: escolhida ? `Tocou em "Seguir com esta" (${par.val}) — marcada como escolhida no card.` : `Tocou em "Seguir com esta" (${par.val}), mas essa proposta não está mais aprovada — confira.`, leadId }).catch(() => {});
  io?.to(`lead:${leadId}`).emit('lead_updated', { leadId });
  logActivity({ accountId, userId: null, userName: 'Cliente', action: 'lead_updated', leadId, leadName: lead.name, summary: `escolheu a proposta ${qual} (${par.val}) no botão "Seguir com esta"` });
  // IA do card desligada: quem está conduzindo é a equipe — o CRM só registra e avisa (Fabio 19/10: sem IA, nada sai sozinho).
  if (!lead.aiAutoReplyActive) {
    await prisma.note.create({ data: { leadId, type: 'COMMENT', content: '💬 A IA deste card está desligada: responda ao cliente sobre a proposta que ele escolheu.' } }).catch(() => {});
    return true;
  }
  const docsJa = await docsAlreadySent(leadId);
  // Documentação já completa (card em contratação — a escolha veio das propostas mandadas na documentação completa, Fabio 12/11): não pede documento de novo.
  const emContratacao = /contrata/i.test((await prisma.lead.findUnique({ where: { id: leadId }, select: { pipeline: { select: { name: true } } } }))?.pipeline?.name || '');
  const seguinte = emContratacao
    ? '\n\nJá estou com toda a sua documentação: agora sigo com o banco e te aviso por aqui o próximo passo (a vistoria do imóvel). 😊'
    : docsJa ? '\n\nAgora é só me enviar os documentos da lista que te passei, que eu já dou andamento. 😊' : '\n\nJá te passo os próximos passos.';
  const resposta = escolhida
    ? `Perfeito! ✅ Vamos seguir com a proposta ${qual}.${avisoContaNoBanco(par.inst) ? `\n\n${avisoContaNoBanco(par.inst)}` : ''}${seguinte}`
    : `Anotado! Vou confirmar com a equipe a proposta ${qual} e já te retorno por aqui.`;
  await sendOutboundWhatsApp({ accountId, leadId, content: resposta, io });
  return true;
}

/** Conta no banco do processo (Fabio 30/10, HE e Financiamento): as parcelas são debitadas numa conta do comprador NO banco que está fazendo o processo — sem conta, abrir pelo app.
 *  Vai junto da confirmação da escolha do banco. Santander, Inter, Bradesco e Itaú; Creditas não precisa (Fabio 30/10). Pura. */
export function avisoContaNoBanco(banco: string): string {
  const b = /santander|credimorar/i.test(banco) ? 'Santander' : /inter/i.test(banco) ? 'Inter' : /bradesco/i.test(banco) ? 'Bradesco' : /ita[uú]/i.test(banco) ? 'Itaú' : null;
  if (!b) return '';
  return `🏦 Importante: as parcelas são debitadas numa conta no *${b}* em nome do comprador. Se você ainda não tem conta no ${b}, já pode abrir pelo app do ${b} — mais pra frente vou te pedir a agência e a conta.`;
}

// ─── Aviso de aprovação sob demanda (botão "Avisar cliente" da aba Análise de Crédito) ───
const WINDOW_MS = 23 * 3_600_000; // janela de 24 h do WhatsApp, com folga

// Fabio 29/10: "sempre que fizermos uma aprovação perguntar se ele já encaminhou dados ou tentou aprovar o mesmo crédito por outro meio, e informar para ele não tentar em
// outro canal ou outro correspondente pois pode travar nossa operação de contratação" (ex.: a Creditas recusa CPF com proposta ativa em outro parceiro). Mensagem própria no
// fim de todo aviso de aprovação (Home Equity, "Sim, quero saber", aviso antecipado e Financiamento); uma vez a cada 30 dias por card. "Sim" → nota + push (checkOutroCanalAnswer).
export const OUTRO_CANAL_Q = 'Você já enviou seus dados ou tentou aprovar esse mesmo crédito por outro meio';
// Fabio 29/10: "coloca isso como um AVISO, com sinal de alerta: caso ele siga com outra operação ou tente aprovar em outro, pode acabar inviabilizando o processo aqui e lá, e o cliente ficar bloqueado".
const OUTRO_CANAL_TEXTO = `⚠️ *AVISO IMPORTANTE* ⚠️\n\n${OUTRO_CANAL_Q} (outro banco, site, aplicativo ou correspondente)? Se sim, me conta por aqui onde foi.\n\n🚫 A partir de agora, não siga com outra operação nem tente aprovar esse crédito em outro lugar: isso pode acabar inviabilizando o processo aqui e lá, e você pode ficar *bloqueado* nos bancos.`;
export async function sendOutroCanalAviso(p: { accountId: string; leadId: string; userId?: string; io?: any }): Promise<boolean> {
  try {
    if (!(await whatsappWindowOpen(p.leadId))) return false;
    const ja = await prisma.message.findFirst({ where: { leadId: p.leadId, direction: 'OUTBOUND', deleted: false, content: { contains: OUTRO_CANAL_Q }, createdAt: { gte: new Date(Date.now() - 30 * 86_400_000) } }, select: { id: true } });
    if (ja) return false;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const { sendOutboundWhatsApp } = require('./message.service') as typeof import('./message.service');
    const r = await sendOutboundWhatsApp({ accountId: p.accountId, leadId: p.leadId, content: OUTRO_CANAL_TEXTO, userId: p.userId, io: p.io });
    return !!r.success;
  } catch (e: any) { console.error('[Aprovação] pergunta de outro canal:', e?.message); return false; }
}

const OUTRO_CANAL_SIM = /^(sim|ja|fiz|tentei|mandei|enviei|passei)\b|outro (banco|correspondente)|correspondente|pelo (site|app|aplicativo)|(fiz|tentei|mandei|enviei|passei)( (os|meus|a|uma))? (dados|proposta|documentos|simulacao)|tenho (uma )?proposta/;
const OUTRO_CANAL_NAO = /^(nao|nunca|nenhum|so (com )?voces|so aqui|apenas (com )?voces)\b/;
/** Resposta do cliente à pergunta do outro canal: "sim/já/fiz no banco X" → nota + push pra equipe conferir antes de seguir. Não responde nada (a IA responde ao cliente). */
export async function checkOutroCanalAnswer(accountId: string, leadId: string, text: string): Promise<void> {
  const t = norm(text);
  if (!t || t.length > 400 || OUTRO_CANAL_NAO.test(t) || !OUTRO_CANAL_SIM.test(t)) return;
  const q = await prisma.message.findFirst({ where: { leadId, direction: 'OUTBOUND', deleted: false, content: { contains: OUTRO_CANAL_Q }, createdAt: { gte: new Date(Date.now() - 3 * 86_400_000) } }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } });
  if (!q) return;
  // Sem citar outro lugar (banco/correspondente/site/app), só vale se a pergunta foi a ÚLTIMA mensagem nossa; citando, vale qualquer resposta nos 3 dias. Um alerta por pergunta.
  // Fabio 17/11, Gilvano: "Já enviei os dados", horas depois do aviso e com a proposta já preenchida com a gente, falava da PROPOSTA — não é resposta ao aviso (vale também pra "eu enviei os dados", "mandei a proposta").
  const ultimaNossa = await prisma.message.findFirst({ where: { leadId, direction: 'OUTBOUND', deleted: false, channel: { not: 'EMAIL' } }, orderBy: { createdAt: 'desc' }, select: { content: true } });
  if (!/outro|correspondente|site|app|banco/.test(t) && !String(ultimaNossa?.content || '').includes(OUTRO_CANAL_Q)) return;
  const jaAvisou = await prisma.note.findFirst({ where: { leadId, content: { startsWith: '⚠️ Outro canal' }, createdAt: { gt: q.createdAt } }, select: { id: true } });
  if (jaAvisou) return;
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { name: true } });
  const trecho = String(text).replace(/\s+/g, ' ').trim().slice(0, 300);
  await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `⚠️ Outro canal: o cliente respondeu que JÁ enviou dados ou tentou esse crédito por outro meio: "${trecho}". Confira antes de seguir com a contratação (outra operação em paralelo pode inviabilizar o processo aqui e lá e bloquear o cliente).` } }).catch(() => {});
  const { sendPushToAccount } = require('./push.service') as typeof import('./push.service');
  sendPushToAccount(accountId, { title: `⚠️ ${lead?.name || 'Cliente'}: já tentou por outro canal`, body: trecho, leadId }).catch(() => {});
  logActivity({ accountId, userId: null, userName: 'Assistente IA', action: 'lead_note_added', leadId, leadName: lead?.name || '', summary: 'cliente disse que já tentou o mesmo crédito por outro canal' });
}

export async function whatsappWindowOpen(leadId: string): Promise<boolean> {
  const last = await prisma.message.findFirst({ where: { leadId, direction: 'INBOUND', channel: 'WHATSAPP' }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } });
  return !!last && Date.now() - last.createdAt.getTime() < WINDOW_MS;
}

const norm = (v: string) => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

/** Lista de documentos padrão do Home Equity (Resposta rápida "Documentos Home Equity") do setor do card. */
async function docsTemplate(accountId: string) {
  return prisma.messageTemplate.findFirst({ where: { accountId, name: { contains: 'Documentos Home Equity', mode: 'insensitive' } }, select: { body: true } });
}

/** A lista de documentos já foi mandada pra esse cliente nos últimos dias? (não manda duas vezes) */
async function docsAlreadySent(leadId: string): Promise<boolean> {
  return (await prisma.message.count({ where: { leadId, direction: 'OUTBOUND', createdAt: { gte: new Date(Date.now() - 5 * 86_400_000) }, OR: [{ content: { contains: 'precisaremos da seguinte documentação' } }, { content: { contains: DOCS_MARK } }, { content: { contains: DOCS_MARK_OLD } }] } })) > 0;
}

/** Etapa "Aguardando Documentação" do funil do card, se o card ainda está ANTES dela. */
async function awaitingDocsMove(leadId: string): Promise<{ from: string; to: string; targetId: string } | null> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { pipelineId: true, stageId: true } });
  if (!lead) return null;
  const stages = await prisma.stage.findMany({ where: { pipelineId: lead.pipelineId }, orderBy: { order: 'asc' }, select: { id: true, name: true, order: true } });
  const target = stages.find((st) => /^aguardando document/i.test(norm(st.name)));
  const current = stages.find((st) => st.id === lead.stageId);
  if (!target || !current || current.order >= target.order) return null;
  return { from: current.name, to: target.name, targetId: target.id };
}

/** Bancos que ainda estão ANALISANDO este cliente (proposta enviada, sem resultado): entram no aviso como "Ainda em análise: X". Não conta banco que nunca rodou, falha técnica, dado a corrigir
 *  nem a análise manual da Santander (essa tem o próprio pedido de documentos ao cliente). */
async function bancosEmAnalise(leadId: string): Promise<string[]> {
  const { bankVerdict } = require('./credit-auto.service') as typeof import('./credit-auto.service');
  const rows = await prisma.creditAnalysis.findMany({ where: { leadId, dryRun: false, createdAt: { gte: new Date(Date.now() - 45 * 86_400_000) } }, orderBy: { createdAt: 'desc' }, select: { bank: true, kind: true, status: true, detail: true, source: true, createdAt: true } });
  const nomes: Record<string, string> = { INTER: 'Inter', CREDITAS: 'Creditas', CREDIMORAR: 'Santander' };
  const out: string[] = [];
  for (const b of ['INTER', 'CREDITAS', 'CREDIMORAR']) {
    if (bankVerdict(rows as any, b) !== 'PENDING') continue;
    const ultima = rows.find((r) => r.bank === b && r.source !== 'AI_SIM' && !(r.kind === 'CHECK' && r.status === 'CHECK'));
    if (!ultima || !['SENT', 'REQUESTED', 'RUNNING'].includes(ultima.status)) continue;
    if (/AN[ÁA]LISE MANUAL ABERTA|ENVIAR DOCUMENTOS|DADO PARA CORRIGIR/i.test(ultima.detail || '')) continue;
    out.push(nomes[b]);
  }
  return out;
}

/** O que seria enviado: texto com TODAS as opções aprovadas (cada uma com o nome em que saiu, se for o 2º participante) e como vai. */
export async function previewApprovalNotice(leadId: string): Promise<{ text: string; /** o mesmo aviso em mensagens separadas, com o botão "Seguir com esta" em cada proposta (2+ opções) */ parts: ReturnType<typeof renderApprovalParts>; docsText: string; options: number; condSozinho: boolean; mode: 'text' | 'template'; docs: { available: boolean; alreadySent: boolean }; move: { from: string; to: string } | null; warnings: string[]; /** opções aprovadas a menor sem parcelas (seguram o aviso) */ incompletas: { instituicao: string; valor: string; motivo: string | null; abaixoDoSimulador: boolean }[] } | null> {
  const built = await optionsFromAnalyses(leadId).catch(() => null);
  if (!built) return null;
  // "Aprovado a menor": as parcelas certas são as da NOVA simulação com os valores aprovados (a extensão refaz). Sem elas, não avisa.
  const incompletas = built.filter((o) => o.incompleta).map((o) => ({ instituicao: o.instituicao, valor: o.valor, motivo: o.semSimulacao || null, abaixoDoSimulador: /valor financiado m[ií]nimo/i.test(o.semSimulacao || '') }));
  const warnings = incompletas.map((o) => o.motivo
    ? `${o.instituicao}: aprovado a menor (${o.valor}) — faltam a 1ª e a última parcela: a extensão tentou simular o valor aprovado e o portal recusou (${o.motivo}). ${o.abaixoDoSimulador ? '"Conferir" não resolve: o simulador não aceita esse valor. ' : ''}Lance as parcelas à mão em "Resultado" ou decida com o cliente.`
    : `${o.instituicao}: aprovado a menor — faltam a 1ª e a última parcela (a extensão ainda não refez a simulação com os valores aprovados). Clique em "Conferir" nesse banco e tente de novo.`);
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { accountId: true } });
  // Já mandamos um resumo antes (ex.: sem as parcelas certas)? Então este é uma ATUALIZAÇÃO, e o texto diz isso.
  const anterior = await ultimoResumo(leadId);
  const pendentes = await bancosEmAnalise(leadId).catch(() => [] as string[]);
  const optsComNomes = await withPayoff(leadId, await withHolders(leadId, built));
  const corpoNovo = renderApprovalText(optsComNomes, pendentes);
  const corpoBase = renderApprovalText(optsComNomes); // sem a linha de bancos em análise: é o que se compara pra não repetir o mesmo aviso
  const semNum = await aprovadasSemNumeros(leadId);
  if (semNum.length) {
    const nomes: Record<string, string> = { INTER: 'Inter', CREDITAS: 'Creditas', CREDIMORAR: 'Santander' };
    warnings.push(`${semNum.map((b) => nomes[b] || b).join(', ')} aprovou, mas ainda sem os números (a extensão está lendo) — o aviso espera, pra não mandar só a outra opção.`);
  }
  // Como o texto diz: banco NOVO (saiu o resultado de mais um) x valores que mudaram. Compara bancos e números do último resumo — não o texto inteiro
  // (Iara 14/10: o formato mudou e o cliente recebeu "Atualizei os valores" sem valor nenhum ter mudado).
  const bancosAntes = anterior ? [...anterior.content.matchAll(/Institui[çc][ãa]o:\s*([^\n]+)/g)].map((m) => m[1].trim()) : [];
  const dinheiro = (t: string) => (t.match(/R\$\s*[\d.]+,\d{2}/g) || []).map((v) => v.replace(/\s/g, '')).sort().join('|');
  const bancoNovo = !!anterior && built.some((o) => !bancosAntes.includes(o.instituicao));
  const mudou = !!anterior && !bancoNovo && dinheiro(anterior.content) !== dinheiro(corpoNovo);
  // A aprovação anterior era PARCIAL ("a menor") e agora existe uma de valor TOTAL: o aviso novo substitui a anterior (Fabio 14/10).
  const eraParcial = !!anterior && /Valor menor que o solicitado/.test(anterior.content) && !/Valor menor que o solicitado/.test(corpoNovo);
  // O cliente pediu outro prazo/valor e a extensão rodou a proposta nova (requestProposalChangeForAi): o aviso diz isso.
  const cfLead = (await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true } }))?.customFields as any;
  const pediuMudanca = !!cfLead?._changeNotice;
  const reaberto = !!cfLead?._reopenedOnApproval; // reprovado antes e a análise refeita aprovou (Fabio 21/10)
  const prefixo = reaberto ? '🆕 Boa notícia! Refizemos a análise e saiu uma aprovação pra você. Seguem as condições:\n\n'
    : pediuMudanca ? '🔄 Rodei a nova proposta com o que você pediu. Segue o resultado:\n\n'
    : bancoNovo && eraParcial ? '🆕 Boa notícia! Saiu a aprovação do valor TOTAL em outro banco, com condição melhor que a anterior. Considere esta:\n\n'
    : bancoNovo ? '🆕 Saiu o resultado de mais um banco para o seu pedido. Seguem as opções aprovadas:\n\n'
    : mudou ? '🔄 Atualizei os valores da sua proposta, agora com os números certos:\n\n' : '';
  const text = `${prefixo}${corpoNovo}`;
  const parts = renderApprovalParts(optsComNomes, pendentes, prefixo);
  // O MESMO aviso (mesmas opções, mesmos números) já foi enviado? Não manda de novo igual — só se algo mudou.
  const lastSummary = await ultimoResumo(leadId, new Date(Date.now() - 24 * 3_600_000));
  // Compara as PROPOSTAS (cada bloco "Resumo da proposta"), não o texto inteiro: desde 27/10 o aviso com 2+ opções sai em mensagens separadas.
  if (lastSummary && assinaturaResumo(lastSummary.content) === assinaturaResumo(corpoBase)) {
    warnings.push(`Esse mesmo aviso (mesmos valores) já foi enviado às ${lastSummary.createdAt.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' })} — não vou mandar igual de novo. Se os números mudarem, o aviso novo sai como atualização.`);
  }
  const [mode, tpl, already, move] = await Promise.all([
    whatsappWindowOpen(leadId), lead ? docsTemplate(lead.accountId) : null, docsAlreadySent(leadId), awaitingDocsMove(leadId),
  ]);
  const docsText = lead ? await buildDocsText(lead.accountId, await withHolders(leadId, built), leadId) : '';
  return { text, parts, docsText, options: built.length, condSozinho: built.every((o) => o.condicionalSemNumeros), mode: mode ? 'text' : 'template', docs: { available: !!tpl, alreadySent: already }, move: move ? { from: move.from, to: move.to } : null, warnings, incompletas };
}

/** O cliente já recebeu um resumo e agora existe uma opção aprovada de um banco que NÃO estava nele (ex.: a Creditas saiu horas depois do Santander).
 *  Usado pela análise automática pra mandar a opção nova sozinha — a IA prometeu "vamos aguardar o resultado" e alguém precisa cumprir (Juan, 14/10). */
export async function novoBancoPendente(leadId: string): Promise<boolean> {
  const anterior = await ultimoResumo(leadId);
  if (!anterior) return false;
  const built = await optionsFromAnalyses(leadId).catch(() => null);
  if (!built || built.some((o) => o.incompleta)) return false;
  const antes = [...anterior.content.matchAll(/Institui[çc][ãa]o:\s*([^\n]+)/g)].map((m) => m[1].trim());
  return built.some((o) => !antes.includes(o.instituicao));
}

/** Manda a lista de documentos (Resposta rápida) se ainda não foi e se a janela de 24 h estiver aberta. */
async function sendDocsList(p: { accountId: string; leadId: string; userId?: string; io?: any }, text?: string): Promise<boolean> {
  if (!(await whatsappWindowOpen(p.leadId)) || (await docsAlreadySent(p.leadId))) return false;
  const tpl = text ? null : await docsTemplate(p.accountId);
  if (!text && !tpl) return false;
  const { sendOutboundWhatsApp } = require('./message.service') as typeof import('./message.service');
  const d = await sendOutboundWhatsApp({ accountId: p.accountId, leadId: p.leadId, content: text || tpl!.body, userId: p.userId, io: p.io });
  return !!d.success;
}

/** Move pra Aguardando Documentação (mesmo caminho do botão de mover estágio: nota, atividade e automações da etapa). */
export async function moveToAwaitingDocs(p: { accountId: string; leadId: string; userId?: string; io?: any }): Promise<string | null> {
  const mv = await awaitingDocsMove(p.leadId);
  if (!mv) return null;
  const lead = await prisma.lead.findUnique({ where: { id: p.leadId }, select: { name: true } });
  const userName = p.userId ? (await prisma.user.findUnique({ where: { id: p.userId }, select: { name: true } }))?.name || 'Usuário' : 'Análise automática';
  const { updateLeadStage } = require('./lead.service') as typeof import('./lead.service');
  await updateLeadStage(p.leadId, p.accountId, mv.targetId);
  await prisma.note.create({ data: { leadId: p.leadId, type: 'STAGE_CHANGE', content: `Estágio: "${mv.from}" → "${mv.to}" — por ${userName} (cliente avisado da aprovação)` } });
  logActivity({ accountId: p.accountId, userId: p.userId || null, userName, action: 'lead_stage_changed', leadId: p.leadId, leadName: lead?.name || '', summary: `moveu de "${mv.from}" para "${mv.to}" (aviso de aprovação)` });
  const { runAutomations } = require('./automation.service') as typeof import('./automation.service');
  await runAutomations({ accountId: p.accountId, trigger: 'STAGE_CHANGE', leadId: p.leadId, io: p.io, context: { newStageId: mv.targetId } }).catch((e: any) => console.error('[Aviso de aprovação] automações da etapa:', e?.message));
  return mv.to;
}

/** Só a parte que vem DEPOIS do aviso (lista de documentos + mover a etapa) — pra completar um aviso que já foi enviado sem elas. */
export async function finishApprovalFollowUp(p: { accountId: string; leadId: string; userId?: string; io?: any; sendDocs?: boolean; moveStage?: boolean }): Promise<{ docsSent: boolean; moved: string | null }> {
  const docsSent = p.sendDocs === false ? false : await sendDocsList(p);
  const moved = p.moveStage === false ? null : await moveToAwaitingDocs(p);
  return { docsSent, moved };
}

/** Manda o aviso. Dentro da janela de 24 h vai o texto com as opções (e, se marcado, a lista de documentos); fora dela vai o template
 *  de aprovação e o texto completo sai quando o cliente tocar em "Sim, quero saber". Se marcado, move o card pra Aguardando Documentação
 *  (dispara as automações da etapa: IA ligada e e-mail "pré-análise aprovada"). */
export async function sendApprovalNoticeNow(p: { accountId: string; leadId: string; userId?: string; io?: any; sendDocs?: boolean; moveStage?: boolean; ignoreWindow?: boolean; /** aviso automático: espera o PDF da simulação ficar pronto e manda junto com o texto (Fabio 15/10) */ holdForPdf?: boolean }): Promise<{ ok: boolean; mode?: 'text' | 'template'; options?: number; docsSent?: boolean; moved?: string | null; scheduled?: boolean; at?: string; already?: boolean; waiting?: boolean; error?: string }> {
  const sendDocs = p.sendDocs !== false;
  const moveStage = p.moveStage !== false;
  const preview = await previewApprovalNotice(p.leadId);
  if (!preview) return { ok: false, error: 'Não há opção aprovada com valor pra avisar o cliente (preencha o resultado da análise).' };
  if (preview.warnings.length) return { ok: false, error: preview.warnings.join(' ') };
  const lead = await prisma.lead.findFirst({ where: { id: p.leadId, accountId: p.accountId }, select: { id: true, name: true, customFields: true, contact: { select: { name: true } } } });
  if (!lead) return { ok: false, error: 'Card não encontrado' };
  const cf = (lead.customFields || {}) as Record<string, any>;
  // Aviso AUTOMÁTICO (IA/CRM) com aprovação ANTIGA (Fabio 03/11, Lucas: pré-aprovação da Creditas de 19/10, reprovada depois no portal, virou aviso "Crédito aprovado!" 15 dias depois):
  // nada sai sem uma conferência recente no portal — pede a conferência e avisa a equipe. Clique de uma pessoa ("Avisar cliente") passa.
  if (!p.userId) {
    const { APROVACAO_VELHA_MS, createRequests } = require('./credit-analysis.service') as typeof import('./credit-analysis.service');
    const aprov = await prisma.creditAnalysis.findMany({ where: { leadId: p.leadId, dryRun: false, status: { in: ['APPROVED', 'CONDITIONAL'] }, approvedValue: { not: null } }, select: { bank: true, updatedAt: true, source: true } });
    const maisNova = Math.max(0, ...aprov.map((a) => a.updatedAt.getTime()));
    // Segura quando TODAS as aprovações são pré-aprovação de e-mail antiga (nunca conferida no portal) ou a Creditas pôs a proposta em stand-by.
    // Stand-by só vale se veio DEPOIS da aprovação (proposta resgatada e aprovada de novo segue normal).
    const standBy = !!cf._creditasStandBy && aprov.every((a) => a.bank === 'CREDITAS' && a.updatedAt.getTime() < new Date(cf._creditasStandBy.at).getTime());
    if (aprov.length && (standBy || (aprov.every((a) => a.source === 'EMAIL') && Date.now() - maisNova > APROVACAO_VELHA_MS))) {
      const bancos = [...new Set(aprov.map((a) => a.bank))];
      await createRequests(prisma, { accountId: p.accountId, leadIds: [p.leadId], banks: bancos, dryRun: false, kind: 'CHECK' }).catch(() => {});
      const dias = Math.round((Date.now() - maisNova) / 86_400_000);
      const ja = await prisma.note.findFirst({ where: { leadId: p.leadId, content: { startsWith: '⏸️ Aviso de aprovação segurado' }, createdAt: { gt: new Date(Date.now() - 12 * 3_600_000) } }, select: { id: true } });
      if (!ja) {
        await prisma.note.create({ data: { leadId: p.leadId, type: 'COMMENT', content: `⏸️ Aviso de aprovação segurado: a aprovação foi lida há ${dias} dia(s) e não há conferência recente no portal (o banco pode ter mudado o resultado). Pedi a conferência; se continuar aprovada, use "Avisar cliente".` } }).catch(() => {});
        try { (require('./push.service') as typeof import('./push.service')).sendPushToAccount(p.accountId, { title: `⏸️ ${lead.name}: aviso de aprovação segurado`, body: `Aprovação de ${dias} dia(s) atrás — conferindo no portal antes de avisar`, leadId: p.leadId }).catch(() => {}); } catch { /* aviso */ }
      }
      return { ok: false, error: `Aprovação lida há ${dias} dia(s), sem conferência recente — pedi a conferência no portal antes de avisar o cliente.` };
    }
  }
  // Já está na conversa? (qualquer remetente) Aviso com texto: todas as opções (banco + valor + nome) já foram enviadas; com template: o cliente recebeu e ainda não respondeu.
  // Template (janela fechada): além do "template já espera resposta", confere se o RESUMO da aprovação já foi dito antes na conversa — senão, 24 h depois, o cliente que já recebeu
  // a aprovação (e os documentos) ganhava o "Temos uma ótima notícia…" de novo (Maria Antônia, 15/10).
  const jaTem = preview.mode === 'template'
    ? ((await isWaitingApprovalReply(p.leadId)) ? { at: null as Date | null, preliminar: false } : await approvalAlreadyInChat(p.leadId, preview.text))
    : await approvalAlreadyInChat(p.leadId, preview.text);
  // Se as opções só foram ditas no aviso ANTECIPADO ("aguardando outros bancos"), o aviso final NÃO repete o resumo: manda só a lista de documentos, o pedido do PDF e move o card.
  const soComplemento = !!jaTem?.preliminar;
  if (jaTem && !soComplemento) return { ok: false, already: true, error: `O cliente já recebeu este aviso de aprovação na conversa${jaTem.at ? ` (${fmtQuando(jaTem.at)})` : ' (template enviado, ainda sem resposta dele)'} — não reenviei.` };
  // Fora do horário (07h–21h): não manda agora — agenda pro próximo 07:00; o poller manda em ordem (processScheduledNotices).
  if (!p.ignoreWindow && !inNoticeWindow()) {
    const at = nextNoticeStart();
    await prisma.lead.update({ where: { id: p.leadId }, data: { customFields: { ...cf, _noticeAt: at.toISOString(), _noticeSeq: Date.now(), _noticeBy: p.userId || null, _noticeDocs: sendDocs, _noticeMove: moveStage } } });
    const hora = at.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' });
    await prisma.note.create({ data: { leadId: p.leadId, type: 'COMMENT', content: `⏰ Aviso ao cliente agendado para ${hora} (os avisos só saem das ${NOTICE_START_HOUR}h às ${NOTICE_END_HOUR}h).` } }).catch(() => {});
    return { ok: true, scheduled: true, at: at.toISOString() };
  }
  let docsSent = false;
  let heldPdfId: string | undefined;
  if (preview.mode === 'text' && p.holdForPdf && !p.userId) {
    // O PDF da simulação vai JUNTO com o aviso (Fabio 15/10): pede antes, espera ficar pronto e só então manda texto + documentos + PDF, um atrás do outro.
    try {
      const pick = await pickApprovedSimulationInstitution(p.leadId);
      if (pick) {
        const { holdForNotice } = require('./simulation-doc.service') as typeof import('./simulation-doc.service');
        const h = await holdForNotice(prisma, { accountId: p.accountId, leadId: p.leadId, institution: pick.institution });
        if (h.state === 'waiting') return { ok: false, waiting: true, error: 'Aguardando o PDF da simulação ficar pronto pra mandar junto com o aviso.' };
        if (h.state === 'ready') heldPdfId = h.requestId;
      }
    } catch (e: any) { console.error('[Aprovação] espera do PDF falhou (segue sem esperar):', e?.message); }
  }
  if (preview.mode === 'text') {
    const { sendOutboundWhatsApp } = require('./message.service') as typeof import('./message.service');
    const r = soComplemento ? { success: true } : await sendApprovalSummary({ accountId: p.accountId, leadId: p.leadId, userId: p.userId, io: p.io }, preview.text, preview.parts);
    if (!r.success) return { ok: false, error: (r as any).error || 'Falha ao enviar' };
    // Lista de documentos (a mesma Resposta rápida da equipe), logo depois do aviso — uma vez só.
    if (sendDocs) { await new Promise((resolve) => setTimeout(resolve, 2500)); docsSent = await sendDocsList(p, preview.docsText); }
    if (heldPdfId) { // PDF pronto: sai logo depois do texto e da lista de documentos
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const { releaseHeld } = require('./simulation-doc.service') as typeof import('./simulation-doc.service');
      await releaseHeld(prisma, heldPdfId, p.io).catch((e: any) => console.error('[Aprovação] PDF da simulação não saiu junto:', e?.message));
    } else {
      requestSimulationsAfterApproval({ accountId: p.accountId, leadId: p.leadId, userId: p.userId }).catch(() => {});
    }
    await sendOutroCanalAviso(p); // por último: já mandou dados/tentou por outro meio? + não tentar em outro canal (Fabio 29/10)
  } else {
    const nome = callableFirstName(cf.falando_com, cf.nome_social_1, cf.participante_1, lead.name, lead.contact?.name) || 'cliente';
    const tpl = await approvalTemplateFor(p.accountId, p.leadId, nome);
    if (!tpl) return { ok: false, error: 'A janela de 24 h do WhatsApp fechou e o template de aprovação ainda não foi aprovado pela Meta.' };
    const { sendOutboundWhatsAppTemplate } = require('./message.service') as typeof import('./message.service');
    const r = await sendOutboundWhatsAppTemplate({ accountId: p.accountId, leadId: p.leadId, ...tpl, userId: p.userId, io: p.io });
    if (!r.success) return { ok: false, error: (r as any).error || 'Falha ao enviar o template' };
    await prisma.lead.update({ where: { id: p.leadId }, data: { aiAutoReplyActive: true, customFields: { ...cf, _aprovTemplateAt: new Date().toISOString() } } });
  }
  const moved = moveStage ? await moveToAwaitingDocs(p) : null;
  { // o aviso de "rodei a nova proposta" já saiu: tira a marca (só vale pro primeiro aviso depois da rodada)
    const f = await prisma.lead.findUnique({ where: { id: p.leadId }, select: { customFields: true } });
    const c: Record<string, any> = { ...((f?.customFields || {}) as Record<string, any>) };
    if (c._changeNotice || c._reopenedOnApproval) { delete c._changeNotice; delete c._reopenedOnApproval; await prisma.lead.update({ where: { id: p.leadId }, data: { customFields: c as any } }).catch(() => {}); }
  }
  // Sem as palavras "aprov"/"R$" de propósito: essa nota não pode virar fonte de condições do aviso de aprovação.
  await prisma.note.create({ data: { leadId: p.leadId, type: 'COMMENT', content: `📣 Cliente avisado das opções de crédito (${preview.options} opç${preview.options === 1 ? 'ão' : 'ões'}) — ${preview.mode === 'text' ? 'texto enviado' : 'template enviado; o texto completo sai quando ele tocar em "Ver as condições"/"Sim, quero saber" (sem resposta, o aviso é reenviado dia sim, dia não)'}${docsSent ? '; lista de documentos enviada' : ''}${moved ? `; card movido para ${moved}` : ''}.` } });
  return { ok: true, mode: preview.mode, options: preview.options, docsSent, moved };
}

/** Botão "Encaminhar aprovação ao cliente" de UMA proposta (Fabio 02/11: "encaminho os dados e simulação, quando houver, daquela proposta"): manda só os dados dela, com o botão
 *  "Seguir com esta", e pede o PDF da simulação dela quando o banco tem. Não move o card nem manda a lista de documentos — é a equipe escolhendo o que encaminhar. */
/** A IA prometeu "os detalhes da aprovação do <banco>", mas o aviso padrão já tinha ido (Fabio 13/11, Alexandre: o aviso levou só a Creditas — a proposta maior —; ele pediu
 *  o Santander, a IA prometeu 3 vezes e nada saiu). Encaminha a proposta aprovada mais recente de cada banco citado no texto da IA que ainda NÃO foi mostrada na conversa
 *  (o mesmo do botão "Encaminhar aprovação ao cliente"). falhas = banco citado com aprovação que não saiu (sem parcelas, conversa fechada…): quem chama avisa a equipe. */
export async function forwardPromisedBanks(p: { accountId: string; leadId: string; texto: string; io?: any }): Promise<{ enviados: string[]; falhas: string[] }> {
  const bancos: string[] = [];
  if (/santander|credimorar/i.test(p.texto)) bancos.push('CREDIMORAR');
  if (/\binter\b/i.test(p.texto)) bancos.push('INTER');
  if (/creditas/i.test(p.texto)) bancos.push('CREDITAS');
  const enviados: string[] = [];
  const falhas: string[] = [];
  for (const bank of bancos) {
    const r = await prisma.creditAnalysis.findFirst({ where: { leadId: p.leadId, accountId: p.accountId, bank, dryRun: false, status: { in: ['APPROVED', 'CONDITIONAL'] }, approvedValue: { not: null } }, orderBy: { createdAt: 'desc' } });
    if (!r) continue; // banco citado sem aprovação (ex.: "o Inter não aprovou")
    const [opt] = await withPayoff(p.leadId, await withHolders(p.leadId, [optionFromRow(r, false)]));
    if (await approvalAlreadyInChat(p.leadId, renderApprovalText([opt]))) continue; // essa o cliente já viu
    const out = await forwardApprovalToClient({ accountId: p.accountId, leadId: p.leadId, analysisId: r.id, io: p.io, porIa: true });
    if (out.ok) enviados.push(opt.instituicao); else falhas.push(`${opt.instituicao}: ${out.error}`);
  }
  return { enviados, falhas };
}

export async function forwardApprovalToClient(p: { accountId: string; leadId: string; analysisId: string; userId?: string; io?: any; porIa?: boolean }): Promise<{ ok: boolean; error?: string; pdf?: 'pedido' | 'andamento' | 'outra' | null }> {
  const r = await prisma.creditAnalysis.findFirst({ where: { id: p.analysisId, leadId: p.leadId, accountId: p.accountId } });
  if (!r || r.dryRun || !['APPROVED', 'CONDITIONAL'].includes(r.status)) return { ok: false, error: 'Essa proposta não está aprovada.' };
  if (r.approvedValue == null) return { ok: false, error: 'A proposta aprovou, mas ainda sem os números (a extensão está lendo): espere o valor aparecer.' };
  const [opt] = await withPayoff(p.leadId, await withHolders(p.leadId, [optionFromRow(r, false)]));
  if (opt.incompleta) return { ok: false, error: `${opt.instituicao}: aprovado a menor sem a 1ª e a última parcela. Clique em "Conferir" nesse banco antes de encaminhar.` };
  if (!(await whatsappWindowOpen(p.leadId))) return { ok: false, error: 'A conversa está fechada (24 h sem mensagem do cliente) e o WhatsApp só aceita template: use o "Avisar cliente".' };
  const sent = await sendApprovalSummary(p, renderApprovalText([opt]), renderApprovalParts([opt]));
  if (!sent.success) return { ok: false, error: sent.error || 'Falha ao enviar' };
  // PDF: só Santander e Inter têm (o da Creditas está desligado), e a extensão baixa a aprovada MAIOR do banco (⭐ primeiro) — se a encaminhada não é ela, não pede (o PDF seria de outra proposta).
  let pdf: 'pedido' | 'andamento' | 'outra' | null = null;
  const inst = r.bank === 'CREDIMORAR' ? 'SANTANDER' : r.bank === 'INTER' ? 'INTER' : '';
  if (inst) {
    const doBanco = await prisma.creditAnalysis.findMany({ where: { leadId: p.leadId, bank: r.bank, dryRun: false, status: { in: ['APPROVED', 'CONDITIONAL'] } }, orderBy: { createdAt: 'desc' }, take: 20, select: { id: true, chosen: true, approvedValue: true, proposalNumber: true } });
    const top = [...doBanco].sort((a, b) => Number(!!b.chosen) - Number(!!a.chosen) || (Number(b.approvedValue) || 0) - (Number(a.approvedValue) || 0))[0];
    if (top && (top.id === r.id || (!!r.proposalNumber && top.proposalNumber === r.proposalNumber))) {
      const { requestSimulationDocs } = require('./simulation-doc.service') as typeof import('./simulation-doc.service');
      const s = await requestSimulationDocs(prisma, { accountId: p.accountId, leadId: p.leadId, institutions: [inst], userId: p.userId, source: 'USER' }).catch((e: any) => { console.error('[Encaminhar] PDF da simulação:', e?.message); return null; });
      pdf = s?.created.length ? 'pedido' : s?.skipped.length ? 'andamento' : null;
    } else pdf = 'outra';
  }
  await sendOutroCanalAviso(p);
  // Sem as palavras "aprov"/"R$" de propósito: essa nota não pode virar fonte de condições do aviso de aprovação.
  await prisma.note.create({ data: { leadId: p.leadId, type: 'COMMENT', content: `📣 Proposta ${opt.instituicao}${r.proposalNumber ? ` nº ${r.proposalNumber}` : ''} encaminhada ao cliente ${p.porIa ? 'pela IA (ela tinha prometido os detalhes dessa proposta)' : 'pela equipe'}${pdf === 'pedido' ? ', com o PDF da simulação pedido à extensão' : pdf === 'outra' ? ' (sem PDF: a extensão baixa a proposta maior/escolhida desse banco)' : ''}.` } }).catch(() => {});
  // Encaminhar pelo botão é a equipe falando com o cliente: desliga a IA do card, igual à mensagem digitada (Fabio 18/11, Alexandre: "mesmo encaminhando manualmente
  // ao cliente pelo celular a IA continuou ligada"). O que religa é o de sempre (card entrando em Aguardando Documentação, "Ativar IA").
  if (p.userId && !p.porIa) {
    const { count } = await prisma.lead.updateMany({ where: { id: p.leadId, accountId: p.accountId, aiAutoReplyActive: true }, data: { aiAutoReplyActive: false } }).catch(() => ({ count: 0 }));
    if (count) {
      p.io?.to(`lead:${p.leadId}`).emit('lead_ai_toggled', { leadId: p.leadId, active: false });
      await prisma.note.create({ data: { leadId: p.leadId, type: 'COMMENT', content: 'IA desligada automaticamente: alguém da equipe encaminhou a proposta ao cliente.' } }).catch(() => {});
    }
  }
  return { ok: true, pdf };
}

// ─── Aviso de "não aprovado" (Fabio 14/10) ───────────────────────────────────────────────────────────────
// Texto simples, com o motivo OBJETIVO (terreno / valor do imóvel abaixo do mínimo / saldo devedor / análise não aprovada) — nunca o detalhe
// interno do banco. Só 07h–21h (fora disso agenda), e só com a janela de 24 h do WhatsApp aberta (não existe template pra isso: sem janela,
// fica nota pra equipe chamar o cliente).
/** Fabio 15/10: "se já iniciou a conversa com o cliente não precisa ficar toda hora mandando 'Oi, Mauricio'" — a saudação só abre conversa (nada trocado nas últimas 12 h). */
export async function conversationActive(leadId: string, hours = 12): Promise<boolean> {
  return (await prisma.message.count({ where: { leadId, createdAt: { gte: new Date(Date.now() - hours * 3_600_000) } } })) > 0;
}
const REJECTION_MARK = 'não conseguimos aprovação';
const REJECTION_MARK_OLD = 'não conseguimos aprovar agora'; // texto antigo do aviso — ainda conta como "já avisado"
// Texto da negativa (Fabio 19/10, Mara Rubia): "Após a análise junto às nossas instituições parceiras, infelizmente, não foi possível aprovar o crédito solicitado neste momento. Agradecemos pela confiança e permanecemos à disposição para futuras oportunidades."
// A saudação só abre conversa (some se já falamos nas últimas 12 h). O template da Meta "reprovacao" (janela de 24 h fechada) ainda tem o texto antigo.
const REJECTION_TEXT = 'Oi! Tudo bem? Após a análise junto às nossas instituições parceiras, infelizmente, não foi possível aprovar o crédito solicitado neste momento. Agradecemos pela confiança e permanecemos à disposição para futuras oportunidades.';
/** Template aprovado da Meta pro aviso de reprovado (Fabio 14/10): é o que vale quando a janela de 24 h do WhatsApp está fechada. */
export const REJECTION_TEMPLATE = 'reprovacao';
/** Versão nova do template com o texto do Fabio (19/10; enviada à Meta, em análise). Assim que a Meta aprova, passa a valer SOZINHA; até lá (ou se for recusada) segue o `reprovacao` antigo. */
export const REJECTION_TEMPLATE_V2 = 'reprovacao_v2';
async function rejectionTemplateName(accountId: string): Promise<string> {
  return (await metaTemplate(accountId, REJECTION_TEMPLATE_V2)).approved ? REJECTION_TEMPLATE_V2 : REJECTION_TEMPLATE;
}

// ─── Conferir a CONVERSA antes de avisar (Fabio 14/10: "a IA do CRM precisa verificar na conversa se já não foi encaminhado alguma negativa ou aprovação, pra não duplicar") ───
// Vale pra QUALQUER caminho (aviso automático, botão da tela, IA da conversa, agendado) e pra QUALQUER remetente (sistema, equipe pelo WhatsApp, IA, e-mail).
const flat = (t: string) => t.replace(/\s+/g, ' ').trim();
const REJECTION_RX = [
  /n[ãa]o conseguimos aprova(ç[ãa]o|r)/i,
  /n[ãa]o foi poss[ií]vel aprovar (o )?cr[eé]dito/i, // texto de 19/10 ("…infelizmente, não foi possível aprovar o crédito solicitado…")
  /(infelizmente|lamento|sinto muito|n[ãa]o foi poss[ií]vel)[^.!?\n]{0,140}(reprov|negad|recusad|n[ãa]o (foi|ficou|est[aá]) aprovad|n[ãa]o aprovad|n[ãa]o conseguimos|n[ãa]o consegui)/i,
  /(cr[eé]dito|an[áa]lise|proposta|pedido|financiamento)[^.!?\n]{0,60}\b(foi|ficou|est[aá]|foram)\s+(reprovad|negad|recusad|n[ãa]o aprovad)/i,
];
export const isRejectionText = (t: string) => REJECTION_RX.some((rx) => rx.test(t));

/** O cliente já recebeu, na conversa, o aviso de que NÃO foi aprovado (dos últimos 14 dias)? Devolve a mensagem mais recente. */
export async function rejectionAlreadyInChat(leadId: string): Promise<{ at: Date } | null> {
  const msgs = await prisma.message.findMany({ where: { leadId, direction: 'OUTBOUND', createdAt: { gte: new Date(Date.now() - 14 * 86_400_000) }, NOT: { content: '' } }, orderBy: { createdAt: 'desc' }, take: 150, select: { content: true, createdAt: true } });
  const hit = msgs.find((m) => isRejectionText(m.content || ''));
  return hit ? { at: hit.createdAt } : null;
}

/** Último aviso de aprovação enviado ao cliente. Desde 27/10 o aviso com 2+ opções sai em mensagens separadas (uma por proposta, com o botão "Seguir com esta"):
 *  junta as mensagens do MESMO aviso (enviadas em sequência, poucos minutos entre a primeira e a última) num texto só, sem o registro do botão. */
async function ultimoResumo(leadId: string, since?: Date): Promise<{ content: string; createdAt: Date } | null> {
  const msgs = await prisma.message.findMany({ where: { leadId, direction: 'OUTBOUND', content: { contains: 'Resumo da proposta' }, ...(since ? { createdAt: { gte: since } } : {}) }, orderBy: { createdAt: 'desc' }, take: 8, select: { content: true, createdAt: true } });
  if (!msgs.length) return null;
  const ult = msgs[0].createdAt.getTime();
  const lote = msgs.filter((m) => ult - m.createdAt.getTime() < 3 * 60_000).reverse();
  return { content: lote.map((m) => (m.content || '').replace(/\n*\[Seguir com esta\]\s*$/, '')).join('\n\n'), createdAt: msgs[0].createdAt };
}

/** As propostas de um aviso (cada bloco "Resumo da proposta", sem abertura e sem as notas do fim), em ordem fixa — pra saber se o aviso novo é igual ao já enviado. */
function assinaturaResumo(text: string): string {
  return flat(text).split('📋 Resumo da proposta:').slice(1)
    .map((b) => b.split(/ (?:⏳ Ainda em análise|👉|ℹ️ O Inter também aprovou)/)[0].replace(/\[Seguir com esta\]/g, '').trim())
    .sort().join(' | ');
}

/** Cada opção do texto de aprovação (banco + valor + em nome de quem). */
export function approvalPairs(text: string): { inst: string; val: string; nome: string }[] {
  return flat(text).split('📋 Resumo da proposta:').slice(1).map((b) => ({
    inst: (b.match(/🏦 Instituição: (.+?)(?= 👤| 💰| ✅| ℹ️| 📅|$)/)?.[1] || '').trim(),
    val: (b.match(/💰 Valor (?:aprovado|líquido): (R\$ ?[\d.,]+)/)?.[1] || (/condicionado ao envio de documentos/.test(b) ? 'condicionado ao envio' : '')).trim(),
    nome: (b.match(/👤 Aprovado no nome de: (.+?) \(/)?.[1] || '').trim(),
  })).filter((x) => x.inst && x.val);
}

/** Aprovações AVISADAS ao cliente que não têm análise aprovada no CRM com o mesmo banco e valor (Fabio 02/11, Ricardo: a equipe preencheu a Creditas à mão no card em 12/10 e mandou o aviso —
 *  a aba Financiamento não mostrava nada). Uma por banco + valor, a mais recente primeiro. */
export async function avisosSemAnalise(leadId: string, aprovadas: { bank: string; approvedValue: unknown; netValue: unknown }[]): Promise<{ inst: string; val: string; prazo: string; parcela: string; at: Date }[]> {
  const msgs = await prisma.message.findMany({ where: { leadId, direction: 'OUTBOUND', content: { contains: 'Resumo da proposta' } }, orderBy: { createdAt: 'desc' }, take: 20, select: { content: true, createdAt: true } });
  const bancoDe = (inst: string) => (/creditas/i.test(inst) ? 'CREDITAS' : /inter\b/i.test(inst) ? 'INTER' : /santander|credimorar/i.test(inst) ? 'CREDIMORAR' : '');
  const num = (v: unknown) => Number(v) || 0;
  const out: { inst: string; val: string; prazo: string; parcela: string; at: Date }[] = [];
  for (const m of msgs) {
    for (const b of flat(m.content || '').split('📋 Resumo da proposta:').slice(1)) {
      const inst = (b.match(/🏦 Instituição: (.+?)(?= 👤| 💰| ✅| ℹ️| 📅|$)/)?.[1] || '').trim();
      const val = (b.match(/💰 Valor (?:aprovado|líquido): (R\$ ?[\d.,]+)/)?.[1] || '').trim();
      if (!inst || !val || out.some((o) => o.inst === inst && o.val === val)) continue;
      const v = Number(val.replace(/[^\d,]/g, '').replace(',', '.')) || 0;
      const bank = bancoDe(inst);
      if (bank && aprovadas.some((a) => a.bank === bank && (Math.abs(num(a.approvedValue) - v) < 1 || Math.abs(num(a.netValue) - v) < 1))) continue;
      out.push({ inst, val, prazo: (b.match(/📅 Prazo: (\d+\s*(?:meses|anos))/i)?.[1] || '').trim(), parcela: (b.match(/1ª parcela: (R\$ ?[\d.,]+)/)?.[1] || '').trim(), at: m.createdAt });
    }
  }
  return out;
}

/** TODAS as opções do aviso que ia sair (banco + valor + nome) já foram enviadas ao cliente numa mensagem de aprovação? (últimos 21 dias) */
export async function approvalAlreadyInChat(leadId: string, text: string): Promise<{ at: Date; preliminar: boolean } | null> {
  const pairs = approvalPairs(text);
  if (!pairs.length) return null;
  const msgs = await prisma.message.findMany({ where: { leadId, direction: 'OUTBOUND', createdAt: { gte: new Date(Date.now() - 21 * 86_400_000) }, content: { contains: 'Instituição:' } }, orderBy: { createdAt: 'desc' }, take: 60, select: { content: true, createdAt: true } });
  let at: Date | null = null;
  let preliminar = true; // todas as opções só foram ditas no aviso ANTECIPADO (resultado parcial)?
  for (const p of pairs) {
    const hit = msgs.find((m) => flat(m.content || '').split('📋 Resumo da proposta:').slice(1).some((b) => b.includes(p.inst) && b.includes(p.val) && (!p.nome || b.includes(p.nome))));
    if (!hit) return null;
    if (!(hit.content || '').includes(EARLY_MARK_PARTIAL)) preliminar = false;
    if (!at || hit.createdAt > at) at = hit.createdAt;
  }
  return at ? { at, preliminar } : null;
}

// ─── Aviso ANTECIPADO antes da janela de 24 h do WhatsApp fechar (Fabio 14/10) ───
// Banco lento (Creditas/Inter levam horas): antes da janela fechar o cliente recebe (a) o resumo da aprovação que já saiu + "aguardando outros bancos pra tentar taxa menor", ou
// (b) "análise em andamento", se todos ainda estão analisando. Uma vez por janela — e a mensagem pede uma resposta: quando o cliente responde, a janela de 24 h recomeça (conta da ÚLTIMA mensagem dele) e, se a análise seguir pendente, o aviso pode sair de novo na janela seguinte. O aviso FINAL depois continua saindo (só documentos/etapa, sem repetir o resumo).
export const EARLY_MARK_PARTIAL = '⏳ Já temos essa aprovação';
const EARLY_MARK_WAIT = 'análise de crédito está em andamento';
const EARLY_BEFORE_CLOSE_MS = 5 * 3_600_000; // começa a avisar quando faltam até 5 h pra janela fechar
const EARLY_DEAD_HOURS_LEAD_MS = 14 * 3_600_000; // janela que fecha fora das 07h–21h: avisa já no dia anterior (até 14 h antes), senão perde a chance

export async function sendEarlyStatusNotice(p: { accountId: string; leadId: string; variant: 'APPROVED_PARTIAL' | 'WAITING'; io?: any }): Promise<{ ok: boolean; skipped?: string; error?: string }> {
  const lead = await prisma.lead.findFirst({ where: { id: p.leadId, accountId: p.accountId }, select: { id: true, name: true, customFields: true, contact: { select: { name: true } } } });
  if (!lead) return { ok: false, error: 'Card não encontrado' };
  const cf = (lead.customFields || {}) as Record<string, any>;
  const lastIn = await prisma.message.findFirst({ where: { leadId: p.leadId, direction: 'INBOUND', channel: 'WHATSAPP' }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } });
  if (!lastIn) return { ok: false, skipped: 'cliente nunca falou pelo WhatsApp' };
  const closeAt = lastIn.createdAt.getTime() + WINDOW_MS;
  const left = closeAt - Date.now();
  if (left <= 0) return { ok: false, skipped: 'janela já fechou' };
  if (!inNoticeWindow()) return { ok: false, skipped: 'fora do horário dos avisos' };
  const cedo = left <= EARLY_BEFORE_CLOSE_MS || (!inNoticeWindow(new Date(closeAt)) && left <= EARLY_DEAD_HOURS_LEAD_MS);
  if (!cedo) return { ok: false, skipped: 'ainda falta tempo pra janela fechar' };
  if (cf._earlyNoticeFor === lastIn.createdAt.toISOString()) return { ok: false, skipped: 'já avisado nesta janela' };
  const recente = await prisma.message.count({ where: { leadId: p.leadId, direction: 'OUTBOUND', createdAt: { gte: new Date(Date.now() - 60 * 60_000) } } });
  if (recente) return { ok: false, skipped: 'conversa recente (última hora)' };

  const nome = callableFirstName(cf.falando_com, cf.nome_social_1, cf.participante_1, lead.name, lead.contact?.name) || '';
  let text: string;
  let cadPendente = false;
  if (p.variant === 'APPROVED_PARTIAL') {
    const preview = await previewApprovalNotice(p.leadId).catch(() => null);
    if (!preview || preview.warnings.length || preview.mode !== 'text') return { ok: false, skipped: 'aprovação sem números completos ainda' };
    if (await approvalAlreadyInChat(p.leadId, preview.text)) return { ok: false, skipped: 'a aprovação já está na conversa' };
    text = `${preview.text}\n\n${EARLY_MARK_PARTIAL}, mas ainda estamos aguardando o retorno de outros bancos pra tentar uma taxa de juros menor. Assim que sair o resultado, te aviso por aqui! Se puder, me responde essa mensagem pra gente manter a conversa aberta por aqui. 😉`;
  } else {
    const ja = await prisma.message.count({ where: { leadId: p.leadId, direction: 'OUTBOUND', createdAt: { gte: new Date(Date.now() - 24 * 3_600_000) }, content: { contains: EARLY_MARK_WAIT } } });
    if (ja) return { ok: false, skipped: 'aviso de andamento já enviado' };
    const saudacao = (await conversationActive(p.leadId)) ? '' : `Oi${nome ? `, ${nome}` : ''}! `;
    // 26/10 (Hélio): o banco acusou CADASTRO DIVERGENTE, a pergunta foi ao cliente e ficou sem resposta — e este aviso saiu dizendo "análise em andamento". Com a conferência
    // do cadastro pendente, o aviso antes da janela fechar vira o LEMBRETE dela (é o que destrava a análise).
    cadPendente = (cf._cadDiv as any)?.status === 'ASKED'; // só a divergência acusada pelo BANCO (a confirmação da proposta não segura a análise)
    text = cadPendente
      ? `${saudacao}Passando pra lembrar: preciso que você confira o nome, o CPF e a data de nascimento que te mandei aqui na conversa. O banco acusou uma divergência no cadastro e a análise só segue depois dessa conferência. É só me dizer se está tudo certo ou o que está errado. 🙏`
      : `${saudacao}Passando pra te atualizar: a sua ${EARLY_MARK_WAIT}. Já enviamos a proposta aos bancos parceiros e estamos aguardando o retorno deles. Assim que sair o resultado, eu te aviso por aqui! Me responde essa mensagem só pra eu saber que chegou, tá? Qualquer dúvida, é só me chamar. 😊`;
  }
  const { sendOutboundWhatsApp } = require('./message.service') as typeof import('./message.service');
  const r = await sendOutboundWhatsApp({ accountId: p.accountId, leadId: p.leadId, content: text, io: p.io });
  if (!r.success) return { ok: false, error: (r as any).error || 'Falha ao enviar' };
  if (p.variant === 'APPROVED_PARTIAL') await sendOutroCanalAviso(p); // Fabio 29/10
  const fresh = await prisma.lead.findUnique({ where: { id: p.leadId }, select: { customFields: true } });
  await prisma.lead.update({ where: { id: p.leadId }, data: { customFields: { ...((fresh?.customFields || {}) as any), _earlyNoticeFor: lastIn.createdAt.toISOString() } } });
  await prisma.note.create({ data: { leadId: p.leadId, type: 'COMMENT', content: p.variant === 'APPROVED_PARTIAL' ? '⏳ Aviso antecipado enviado antes da janela de 24 h fechar: já tem aprovação, aguardando os outros bancos pra tentar taxa menor.' : cadPendente ? '⏳ Antes da janela de 24 h fechar: lembrei o cliente de conferir nome, CPF e nascimento (cadastro divergente no banco, pergunta sem resposta).' : '⏳ Aviso antecipado enviado antes da janela de 24 h fechar: análise em andamento, aguardando o retorno dos bancos.' } }).catch(() => {});
  logActivity({ accountId: p.accountId, userId: null, userName: 'Análise automática', action: 'lead_edited', leadId: p.leadId, leadName: lead.name, summary: 'avisou o cliente (antes da janela fechar) que a análise segue em andamento' } as any);
  return { ok: true };
}

const fmtQuando = (d: Date) => d.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' });

export async function buildRejectionText(leadId: string): Promise<{ text: string; reasons: string[] } | null> {
  if (await optionsFromAnalyses(leadId).catch(() => null)) return null; // tem opção aprovada: o aviso é o de aprovação
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { name: true, customFields: true, contact: { select: { name: true } } } });
  if (!lead) return null;
  const rows = await prisma.creditAnalysis.findMany({ where: { leadId, dryRun: false, status: { in: ['FAILED', 'REJECTED', 'CHECK', 'SENT', 'INCOMPLETE'] } }, orderBy: { createdAt: 'desc' }, take: 40, select: { bank: true, status: true, detail: true } });
  const detail = rows.map((r) => r.detail || '').join(' ');
  const reasons: string[] = [];
  // Santander aprovou menos de R$ 30 mil (Fabio 13/11): conta como não aprovado — o motivo é dito como "menos que o mínimo" (não "abaixo do mínimo", que é o do imóvel e pergunta à equipe).
  const { abaixoDoSimuladorSantander } = require('./credit-auto.service') as typeof import('./credit-auto.service');
  if ((await prisma.creditAnalysis.findMany({ where: { leadId, dryRun: false, bank: 'CREDIMORAR', status: { in: ['APPROVED', 'CONDITIONAL'] }, approvedValue: { not: null } }, select: { bank: true, status: true, approvedValue: true } })).some((r) => abaixoDoSimuladorSantander(r))) reasons.push('o banco aprovou um valor menor que o mínimo de R$ 50 mil do Home Equity');
  if (/terreno/i.test(detail)) reasons.push('o imóvel é um terreno (a maioria dos bancos não aceita)');
  if (/abaixo do m[ií]nimo/i.test(detail)) reasons.push('o valor do imóvel fica abaixo do mínimo exigido por alguns bancos');
  if (rows.some((r) => r.bank === 'CREDIMORAR' && /saldo devedor/i.test(r.detail || ''))) reasons.push('o imóvel ainda tem saldo devedor (um dos bancos não aceita)');
  if (rows.some((r) => r.status === 'REJECTED')) reasons.push(reasons.length ? 'os demais bancos não aprovaram a análise de crédito' : 'os bancos não aprovaram a análise de crédito');
  if (!reasons.length && rows.length) reasons.push('o pedido não atendeu às regras dos bancos parceiros');
  if (!reasons.length) return null;
  const cf = (lead.customFields || {}) as Record<string, any>;
  const nome = callableFirstName(cf.falando_com, cf.nome_social_1, cf.participante_1, lead.name, lead.contact?.name) || 'tudo bem';
  const motivos = reasons.length > 1 ? `${reasons.slice(0, -1).join(', ')} e ${reasons[reasons.length - 1]}` : reasons[0];
  // Fabio 14/10: "a IA não precisa dar uma negativa e depois falar que tem jeito — sempre informar a negativa e mover o card pra Perdido e marcar reprovado".
  // O texto é o do template aprovado "reprovacao" (sem motivo detalhado e sem oferecer alternativa); os motivos objetivos ficam só na nota do card.
  const text = (await conversationActive(leadId)) ? REJECTION_TEXT.replace(/^Oi! Tudo bem\? /, '') : REJECTION_TEXT;
  return { text, reasons };
}

export async function sendRejectionNoticeNow(p: { accountId: string; leadId: string; userId?: string; io?: any; ignoreWindow?: boolean }): Promise<{ ok: boolean; already?: boolean; scheduled?: boolean; at?: string; via?: 'whatsapp' | 'email'; error?: string }> {
  const lead = await prisma.lead.findFirst({ where: { id: p.leadId, accountId: p.accountId }, select: { id: true, name: true, customFields: true } });
  if (!lead) return { ok: false, error: 'Card não encontrado' };
  const built = await buildRejectionText(p.leadId);
  if (!built) return { ok: false, error: 'Este card tem opção aprovada ou nenhum motivo claro de não aprovação.' };
  // Já avisado? Só barra se o aviso é MAIS NOVO que o último resultado ruim: o cliente que pede outro valor e volta reprovado de novo precisa saber (Fabio 14/10).
  const ultimoAviso = await rejectionAlreadyInChat(p.leadId);
  if (ultimoAviso) {
    const ultimoRuim = await prisma.creditAnalysis.findFirst({ where: { leadId: p.leadId, dryRun: false, status: { in: ['REJECTED', 'FAILED'] }, source: { not: 'AI_SIM' } }, orderBy: { updatedAt: 'desc' }, select: { updatedAt: true } });
    if (!ultimoRuim || ultimoRuim.updatedAt.getTime() <= ultimoAviso.at.getTime()) return { ok: false, already: true, error: `O cliente já foi avisado da negativa na conversa em ${fmtQuando(ultimoAviso.at)} (nenhum resultado novo desde então) — não reenviei.` };
  }
  const cf = (lead.customFields || {}) as Record<string, any>;
  if (!p.ignoreWindow && !inNoticeWindow()) {
    const at = nextNoticeStart();
    await prisma.lead.update({ where: { id: p.leadId }, data: { customFields: { ...cf, _noticeAt: at.toISOString(), _noticeSeq: Date.now(), _noticeBy: p.userId || null, _noticeKind: 'REJECTED' } } });
    const hora = at.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' });
    await prisma.note.create({ data: { leadId: p.leadId, type: 'COMMENT', content: `⏰ Aviso de "não aprovado" agendado para ${hora} (os avisos só saem das ${NOTICE_START_HOUR}h às ${NOTICE_END_HOUR}h).` } }).catch(() => {});
    return { ok: true, scheduled: true, at: at.toISOString() };
  }
  if (!(await whatsappWindowOpen(p.leadId))) {
    // Sem a janela de 24 h não há WhatsApp livre: vai o TEMPLATE aprovado "reprovacao" (Fabio 14/10: "tem template de reprovado"). Se ele falhar, o aviso
    // vai por e-mail (comercial@, mesmo caminho do follow-up) se o card tem e-mail; sem e-mail, fica nota pra equipe chamar o cliente.
    const tplName = await rejectionTemplateName(p.accountId);
    const tpl = await metaTemplate(p.accountId, tplName);
    if (tpl.approved && tpl.body) {
      const { sendOutboundWhatsAppTemplate } = require('./message.service') as typeof import('./message.service');
      const rt = await sendOutboundWhatsAppTemplate({ accountId: p.accountId, leadId: p.leadId, templateName: tplName, language: 'pt_BR', bodyParams: [], previewText: tpl.body, userId: p.userId, io: p.io });
      if (rt.success) {
        await prisma.note.create({ data: { leadId: p.leadId, type: 'COMMENT', content: `📣 Cliente avisado por template (a janela de 24 h do WhatsApp estava fechada) que não foi aprovado (${built.reasons.join('; ')}).` } }).catch(() => {});
        logActivity({ accountId: p.accountId, userId: p.userId || null, userName: p.userId ? undefined : 'Análise automática', action: 'lead_edited', leadId: p.leadId, leadName: lead.name, summary: 'avisou por template que o cliente não foi aprovado' } as any);
        return { ok: true, via: 'whatsapp' };
      }
      console.warn(`[Aprovação] template "${tplName}" falhou pra ${lead.name}: ${(rt as any).error}`);
    }
    const full = await prisma.lead.findUnique({ where: { id: p.leadId }, select: { contact: { select: { email: true } } } });
    const to = String(full?.contact?.email || cf.email_1 || '').trim();
    if (/^\S+@\S+\.\S+$/.test(to)) {
      const { sendFollowUpEmail } = require('./email-inbox.service') as typeof import('./email-inbox.service');
      const okMail = await sendFollowUpEmail({ accountId: p.accountId, leadId: p.leadId, to, text: built.text, subject: 'Sobre a sua análise de crédito — A&F Soluções Financeiras', io: p.io });
      if (okMail) {
        await prisma.note.create({ data: { leadId: p.leadId, type: 'COMMENT', content: `📧 Cliente avisado por e-mail (a janela de 24 h do WhatsApp estava fechada) que não foi aprovado (${built.reasons.join('; ')}).` } }).catch(() => {});
        logActivity({ accountId: p.accountId, userId: p.userId || null, userName: p.userId ? undefined : 'Análise automática', action: 'lead_edited', leadId: p.leadId, leadName: lead.name, summary: 'avisou por e-mail que o cliente não foi aprovado' } as any);
        return { ok: true, via: 'email' };
      }
    }
    await prisma.note.create({ data: { leadId: p.leadId, type: 'COMMENT', content: `⚠️ O aviso de "não aprovado" NÃO saiu: a janela de 24 h do WhatsApp fechou (não há template pra isso)${to ? ' e o e-mail falhou' : ' e o card não tem e-mail'}. Chame o cliente por ligação ou reabra a conversa.` } }).catch(() => {});
    return { ok: false, error: 'janela de 24 h fechada' };
  }
  const { sendOutboundWhatsApp } = require('./message.service') as typeof import('./message.service');
  const r = await sendOutboundWhatsApp({ accountId: p.accountId, leadId: p.leadId, content: built.text, userId: p.userId, io: p.io });
  if (!r.success) return { ok: false, error: (r as any).error || 'Falha ao enviar' };
  await prisma.note.create({ data: { leadId: p.leadId, type: 'COMMENT', content: `📣 Cliente avisado que não foi aprovado (${built.reasons.join('; ')}).` } }).catch(() => {});
  logActivity({ accountId: p.accountId, userId: p.userId || null, userName: p.userId ? undefined : 'Análise automática', action: 'lead_edited', leadId: p.leadId, leadName: lead.name, summary: 'avisou o cliente que não foi aprovado' } as any);
  return { ok: true, via: 'whatsapp' };
}

/** Aviso AMIGÁVEL de idade (Fabio 17/10, Admir de 75 anos): os bancos têm limite de idade, então o cliente é avisado na entrada, sem rodar nada e sem prometer alternativa.
 *  WhatsApp dentro da janela de 24 h; fora dela, vai o template aprovado "reprovacao" (texto geral) — e, se falhar, e-mail; sem nada disso, nota pra equipe. */
export const textoAvisoIdade = (nome: string | null | undefined, menor: boolean): string => menor
  // Fabio 12/11: "não fazemos crédito com garantia para menores de 18 anos".
  ? `Oi${nome ? `, ${nome}` : ''}! Tudo bem? 😊 Analisei o seu pedido com carinho e, infelizmente, não vamos conseguir seguir: o crédito com garantia de imóvel é só para quem já tem 18 anos. Agradeço muito o seu contato e o seu interesse!`
  : `Oi${nome ? `, ${nome}` : ''}! Tudo bem? 😊 Analisei o seu pedido com carinho e, infelizmente, não vamos conseguir crédito para a sua faixa de idade: os bancos parceiros têm um limite de idade para a contratação (a idade somada ao prazo do financiamento não pode passar do permitido). Agradeço muito o seu contato e o seu interesse!`;

export async function sendAgeBlockNotice(p: { accountId: string; leadId: string; io?: any; menor?: boolean }): Promise<{ ok: boolean; via?: 'whatsapp' | 'template' | 'email'; error?: string }> {
  const lead = await prisma.lead.findFirst({ where: { id: p.leadId, accountId: p.accountId }, select: { id: true, name: true, customFields: true, contact: { select: { name: true, email: true } } } });
  if (!lead) return { ok: false, error: 'Card não encontrado' };
  const cf = (lead.customFields || {}) as Record<string, any>;
  const nome = callableFirstName(cf.falando_com, cf.nome_social_1, cf.participante_1, lead.name, lead.contact?.name);
  const texto = textoAvisoIdade(nome, p.menor === true);
  if (await whatsappWindowOpen(p.leadId)) {
    const { sendOutboundWhatsApp } = require('./message.service') as typeof import('./message.service');
    const r = await sendOutboundWhatsApp({ accountId: p.accountId, leadId: p.leadId, content: texto, io: p.io });
    if (r.success) return { ok: true, via: 'whatsapp' };
    return { ok: false, error: (r as any).error || 'falha ao enviar' };
  }
  const tplName = await rejectionTemplateName(p.accountId);
  const tpl = await metaTemplate(p.accountId, tplName);
  if (tpl.approved && tpl.body) {
    const { sendOutboundWhatsAppTemplate } = require('./message.service') as typeof import('./message.service');
    const rt = await sendOutboundWhatsAppTemplate({ accountId: p.accountId, leadId: p.leadId, templateName: tplName, language: 'pt_BR', bodyParams: [], previewText: tpl.body, io: p.io });
    if (rt.success) return { ok: true, via: 'template' };
  }
  const to = String(lead.contact?.email || cf.email_1 || '').trim();
  if (/^\S+@\S+\.\S+$/.test(to)) {
    const { sendFollowUpEmail } = require('./email-inbox.service') as typeof import('./email-inbox.service');
    if (await sendFollowUpEmail({ accountId: p.accountId, leadId: p.leadId, to, text: texto, subject: 'Sobre o seu pedido de crédito — A&F Soluções Financeiras', io: p.io })) return { ok: true, via: 'email' };
  }
  return { ok: false, error: 'janela de 24 h fechada, template e e-mail indisponíveis' };
}

/** Marca o card como REPROVADO e o tira do funil ativo (mesmo caminho do botão "Reprovado" da tela: status Perdido + rejectedAt + funil "Perdidos").
 *  Usado depois que o cliente foi avisado de que não foi aprovado (Fabio 14/10: "avise o cliente e tire eles de lá"). */
export async function markRejectedAndMove(p: { accountId: string; leadId: string; userId?: string; io?: any; motivo: string; /** não atende aos critérios dos bancos (nenhum banco chegou a reprovar): vira "Lead desqualificado" e NÃO conta como Reprovado */ disqualify?: boolean }): Promise<{ ok: boolean; error?: string }> {
  const lead = await prisma.lead.findFirst({ where: { id: p.leadId, accountId: p.accountId }, select: { id: true, name: true, status: true, pipeline: { select: { departmentId: true } } } });
  if (!lead) return { ok: false, error: 'Card não encontrado' };
  if (lead.status !== 'OPEN') return { ok: false, error: 'Card já não está aberto' };
  const { updateLead } = require('./lead.service') as typeof import('./lead.service');
  const { moveLeadToPerdidos } = require('./named-pipeline.service') as typeof import('./named-pipeline.service');
  // Reprovado = algum banco recusou (botão "Reprovado": status Perdido + rejectedAt). Desqualificado (Fabio 14/10: "quando não atende os critérios, coloca como
  // desqualificado") = nenhum banco reprovou, o lead não cumpre as regras (imóvel abaixo do mínimo, terreno, saldo devedor…): Perdido com motivo "Lead desqualificado — …",
  // sem rejectedAt (o painel de reprovados não conta).
  const motivo = p.disqualify ? `Lead desqualificado — ${p.motivo.replace(/^(Reprovado|Lead desqualificado)[^—]*—\s*/i, '')}`.slice(0, 280) : p.motivo;
  await updateLead(lead.id, p.accountId, { status: 'LOST', lostReason: motivo, ...(p.disqualify ? {} : { rejectedAt: new Date() }) }, p.io);
  await prisma.note.create({ data: { leadId: lead.id, type: 'COMMENT', content: p.disqualify ? `🚫 Marcado como DESQUALIFICADO (não atende aos critérios dos bancos) — ${motivo}` : `❌ Marcado como REPROVADO (análise automática) — ${p.motivo}` } }).catch(() => {});
  await moveLeadToPerdidos({ accountId: p.accountId, leadId: lead.id, departmentId: lead.pipeline?.departmentId ?? null, byName: p.userId ? 'Usuário' : 'Análise automática', userId: p.userId || null, motivo, io: p.io });
  logActivity({ accountId: p.accountId, userId: p.userId || null, userName: p.userId ? undefined : 'Análise automática', action: 'lead_status_changed', leadId: lead.id, leadName: lead.name, summary: p.disqualify ? `marcou como "Desqualificado": ${motivo}` : `marcou como "Reprovado": ${p.motivo}` } as any);
  return { ok: true };
}

// ─── Nova proposta (outro prazo/valor, pedida pelo cliente) RECUSADA (Fabio 19/10): o card NÃO fecha — o CRM avisa o cliente da negativa e diz que a aprovação que ele já tem continua valendo ───
// Texto sem as palavras da negativa de verdade (REJECTION_RX): este aviso NÃO conta como "cliente avisado que foi reprovado" — o card segue aprovado.
export async function buildChangeRefusalText(leadId: string): Promise<string | null> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { name: true, customFields: true, contact: { select: { name: true } } } });
  if (!lead) return null;
  const cf = (lead.customFields || {}) as Record<string, any>;
  const preview = await previewApprovalNotice(leadId).catch(() => null);
  if (!preview) return null; // sem aprovação anterior pra apresentar: não há o que avisar
  const recap = preview.text.replace(/^(🔄|🆕)[^\n]*\n\n/, '').replace(/^✅[^\n]*\n\n/, '');
  const pediu = String(cf._changeAsk || 'o que você pediu');
  const nome = callableFirstName(cf.falando_com, cf.nome_social_1, cf.participante_1, lead.name, lead.contact?.name);
  const saudacao = (await conversationActive(leadId)) ? '' : `Oi${nome ? `, ${nome}` : ''}! Tudo bem? `;
  const fecho = /Qual dessas op[çc][õo]es/.test(recap) ? '' : '\n\nSe quiser seguir com ela, é só me avisar por aqui.';
  return `${saudacao}Rodei a nova proposta com ${pediu} e, nessas condições, o banco não aprovou. A aprovação que você já tem continua valendo para seguir:\n\n${recap}${fecho}`;
}

/** O BANCO NÃO ABRE OUTRA PROPOSTA (Fabio 12/11, Creditas: a cliente com R$ 85,7 mil aprovados pediu R$ 60 mil; o portal não cria outra proposta com a atual
 *  ativa nem mostra outra opção, e o CRM ficou dois dias dizendo "em processamento" e cobrando documento): "avisar a cliente que o banco liberou apenas nessas
 *  condições e que podemos reduzir após a vistoria do imóvel". `menor` = o cliente pediu valor MENOR que o aprovado — só aí se fala em reduzir depois da vistoria.
 *  Sem frase de negativa (a aprovação continua de pé) e sem pedir documento. */
/** "Sobre o valor de R$ 60.000,00: a Creditas liberou o crédito apenas nas condições que eu te passei, não abriu outra opção agora." Pura. */
export function fraseNaoAbriu(pediu: string, banco: string): string {
  const varios = /,/.test(banco);
  const quem = varios ? 'os bancos' : `${/creditas|caixa/i.test(banco) ? 'a' : 'o'} ${banco}`;
  return `Sobre ${pediu}: ${quem} ${varios ? 'liberaram' : 'liberou'} o crédito apenas nas condições que eu te passei, não ${varios ? 'abriram' : 'abriu'} outra opção agora.`;
}

export async function buildChangeNotOpenedText(leadId: string, banco: string, menor: boolean): Promise<string | null> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { name: true, customFields: true, contact: { select: { name: true } } } });
  if (!lead) return null;
  const cf = (lead.customFields || {}) as Record<string, any>;
  const pediu = String(cf._changeAsk || cf._changeNaoAbriu?.pedido || 'o que você pediu');
  const nome = callableFirstName(cf.falando_com, cf.nome_social_1, cf.participante_1, lead.name, lead.contact?.name);
  const saudacao = (await conversationActive(leadId)) ? '' : `Oi${nome ? `, ${nome}` : ''}! `;
  const reduzir = menor ? ' Mas a gente consegue reduzir o valor depois da vistoria do imóvel.' : '';
  return `${saudacao}${fraseNaoAbriu(pediu, banco)}${reduzir} Você deseja seguir assim?`;
}

/** Manda o aviso acima: só 07h–21h e com a janela de 24 h aberta. Quando não dá pra mandar, devolve o texto pronto pra quem chamou deixar com a equipe/IA. */
export async function sendChangeNotOpenedNow(p: { accountId: string; leadId: string; banco: string; menor: boolean; io?: any }): Promise<{ ok: boolean; error?: string; text?: string }> {
  const lead = await prisma.lead.findFirst({ where: { id: p.leadId, accountId: p.accountId }, select: { id: true, name: true, customFields: true } });
  if (!lead) return { ok: false, error: 'Card não encontrado' };
  const cf = (lead.customFields || {}) as Record<string, any>;
  const text = await buildChangeNotOpenedText(p.leadId, p.banco, p.menor);
  if (!text) return { ok: false, error: 'Card não encontrado' };
  if (!inNoticeWindow()) return { ok: false, error: 'fora do horário dos avisos (07h às 21h)', text };
  if (!(await whatsappWindowOpen(p.leadId))) return { ok: false, error: 'janela de 24 h fechada', text };
  const { sendOutboundWhatsApp } = require('./message.service') as typeof import('./message.service');
  const r = await sendOutboundWhatsApp({ accountId: p.accountId, leadId: p.leadId, content: text, io: p.io });
  if (!r.success) return { ok: false, error: (r as any).error || 'Falha ao enviar', text };
  await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = COALESCE("customFields", '{}'::jsonb) - '_changeAsk' WHERE id = ${p.leadId}`.catch(() => {});
  await prisma.note.create({ data: { leadId: p.leadId, type: 'COMMENT', content: `📣 Cliente avisado: ${p.banco} não abriu outra proposta (${cf._changeAsk || 'outro prazo/valor'}) — liberou só nas condições já passadas${p.menor ? ', e dá pra reduzir o valor depois da vistoria do imóvel' : ''}. Perguntei se deseja seguir assim.` } }).catch(() => {});
  logActivity({ accountId: p.accountId, userId: null, userName: 'Análise automática', action: 'lead_edited', leadId: p.leadId, leadName: lead.name, summary: 'avisou que o banco não abriu outra proposta e que a aprovação atual continua valendo' });
  return { ok: true, text };
}

/** Manda o aviso acima. Só 07h–21h (fora disso agenda, como os outros avisos) e só com a janela de 24 h aberta (não existe template pra isso: sem janela, fica nota pra equipe). */
export async function sendChangeRefusalNow(p: { accountId: string; leadId: string; userId?: string; io?: any; ignoreWindow?: boolean }): Promise<{ ok: boolean; scheduled?: boolean; at?: string; error?: string }> {
  const lead = await prisma.lead.findFirst({ where: { id: p.leadId, accountId: p.accountId }, select: { id: true, name: true, customFields: true } });
  if (!lead) return { ok: false, error: 'Card não encontrado' };
  const cf = (lead.customFields || {}) as Record<string, any>;
  if (!p.ignoreWindow && !inNoticeWindow()) {
    const at = nextNoticeStart();
    await prisma.lead.update({ where: { id: p.leadId }, data: { customFields: { ...cf, _noticeAt: at.toISOString(), _noticeSeq: Date.now(), _noticeBy: p.userId || null, _noticeKind: 'CHANGE_REFUSED' } } });
    const hora = at.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' });
    await prisma.note.create({ data: { leadId: p.leadId, type: 'COMMENT', content: `⏰ Aviso da nova proposta recusada agendado para ${hora} (os avisos só saem das ${NOTICE_START_HOUR}h às ${NOTICE_END_HOUR}h).` } }).catch(() => {});
    return { ok: true, scheduled: true, at: at.toISOString() };
  }
  const text = await buildChangeRefusalText(p.leadId);
  if (!text) return { ok: false, error: 'Não há aprovação anterior pra apresentar ao cliente.' };
  if (!(await whatsappWindowOpen(p.leadId))) {
    await prisma.note.create({ data: { leadId: p.leadId, type: 'COMMENT', content: `⚠️ O aviso da nova proposta recusada NÃO saiu: a janela de 24 h do WhatsApp fechou (não há template pra isso). Avise o cliente à mão. Texto pronto:\n\n${text}` } }).catch(() => {});
    return { ok: false, error: 'janela de 24 h fechada' };
  }
  const { sendOutboundWhatsApp } = require('./message.service') as typeof import('./message.service');
  const r = await sendOutboundWhatsApp({ accountId: p.accountId, leadId: p.leadId, content: text, userId: p.userId, io: p.io });
  if (!r.success) return { ok: false, error: (r as any).error || 'Falha ao enviar' };
  const f = await prisma.lead.findUnique({ where: { id: p.leadId }, select: { customFields: true } });
  const c: Record<string, any> = { ...((f?.customFields || {}) as Record<string, any>) };
  delete c._changeAsk;
  await prisma.lead.update({ where: { id: p.leadId }, data: { customFields: c as any } }).catch(() => {});
  await prisma.note.create({ data: { leadId: p.leadId, type: 'COMMENT', content: `📣 Cliente avisado: a nova proposta (${cf._changeAsk || 'outro prazo/valor'}) não foi aprovada e a aprovação anterior continua valendo. O card segue aberto.` } }).catch(() => {});
  logActivity({ accountId: p.accountId, userId: p.userId || null, userName: p.userId ? undefined : 'Análise automática', action: 'lead_edited', leadId: p.leadId, leadName: lead.name, summary: 'avisou que a nova proposta não foi aprovada e que a aprovação anterior continua valendo' });
  return { ok: true };
}

/** Manda os avisos que ficaram agendados (fora do horário), UM por rodada e na ordem em que foram agendados — a ordem Inter → Creditas → Santander
 *  é a de quem agendou. Só roda dentro das 07h–21h. */
let runningScheduled = false;
export async function processScheduledNotices(io: any): Promise<void> {
  if (!inNoticeWindow() || runningScheduled) return;
  runningScheduled = true;
  try {
    const ids = await prisma.$queryRaw<{ id: string }[]>`SELECT id FROM "Lead" WHERE "customFields"->>'_noticeAt' IS NOT NULL`;
    if (!ids.length) return;
    const leads = await prisma.lead.findMany({ where: { id: { in: ids.map((x) => x.id) } }, select: { id: true, accountId: true, name: true, status: true, customFields: true } });
    const due = leads
      .map((l) => ({ l, cf: (l.customFields || {}) as Record<string, any> }))
      .filter(({ cf }) => cf._noticeAt && new Date(cf._noticeAt).getTime() <= Date.now() && !cf._autoPaused)
      .sort((a, b) => Number(a.cf._noticeSeq || 0) - Number(b.cf._noticeSeq || 0));
    const first = due[0];
    if (!first) return;
    const { l, cf } = first;
    const limpa = { ...cf }; delete limpa._noticeAt; delete limpa._noticeSeq; delete limpa._noticeBy; delete limpa._noticeDocs; delete limpa._noticeMove; delete limpa._noticeKind; delete limpa._autoCloseAfterNotice;
    await prisma.lead.update({ where: { id: l.id }, data: { customFields: limpa } }); // limpa antes: se falhar, não repete em laço
    if (l.status !== 'OPEN') return;
    const r = cf._noticeKind === 'REJECTED'
      ? await sendRejectionNoticeNow({ accountId: l.accountId, leadId: l.id, userId: cf._noticeBy || undefined, io, ignoreWindow: true })
      : cf._noticeKind === 'CHANGE_REFUSED'
      ? await sendChangeRefusalNow({ accountId: l.accountId, leadId: l.id, userId: cf._noticeBy || undefined, io, ignoreWindow: true })
      : await sendApprovalNoticeNow({ accountId: l.accountId, leadId: l.id, userId: cf._noticeBy || undefined, io, sendDocs: cf._noticeDocs !== false, moveStage: cf._noticeMove !== false, ignoreWindow: true });
    console.log(`[Aprovação] aviso agendado de ${l.name}: ${r.ok ? 'enviado' : `não saiu (${r.error})`}`);
    if (r.ok && cf._noticeKind === 'REJECTED' && cf._autoCloseAfterNotice) {
      const built = await buildRejectionText(l.id).catch(() => null);
      if (cf._autoCloseAfterNotice === 'VF') {
        const { rejectedToVendaFutura } = require('./venda-futura.service') as typeof import('./venda-futura.service');
        await rejectedToVendaFutura({ accountId: l.accountId, leadId: l.id, reasons: built?.reasons, io }).catch((e: any) => console.error('[Aprovação] Venda Futura:', e?.message));
        return;
      }
      await markRejectedAndMove({ accountId: l.accountId, leadId: l.id, io, disqualify: cf._autoCloseAfterNotice === 'DESQ', motivo: `Reprovado nos bancos${built?.reasons.length ? ' — ' + built.reasons.join('; ') : ''}`.slice(0, 280) }).catch((e: any) => console.error('[Aprovação] mover reprovado:', e?.message));
    }
    if (!r.ok) await prisma.note.create({ data: { leadId: l.id, type: 'COMMENT', content: (r as any).already ? `ℹ️ Aviso agendado não reenviado: ${r.error}` : `⚠️ O aviso agendado ao cliente não saiu: ${r.error}` } }).catch(() => {});
  } catch (e: any) {
    console.error('[Aprovação] avisos agendados:', e?.message);
  } finally {
    runningScheduled = false;
  }
}
