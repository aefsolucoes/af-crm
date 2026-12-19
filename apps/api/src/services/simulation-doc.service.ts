import { PrismaClient } from '@prisma/client';
import { sendOutboundMedia } from './message.service';
import { brandSimulationPdf, brandPortalPdf, parseInterTheoryPdf, InterTheory, looksLikePortalPdf, parsePortalSheetPdf } from './simulation-pdf.service';
import { renderSimulationSheet, brl, SimulationSheet, SheetRow, taxasDe } from './simulation-sheet.service';

type Db = PrismaClient;
type Io = { to: (room: string) => { emit: (event: string, payload: unknown) => void } };

/**
 * Simulação em PDF pro cliente — SEMPRE no modelo do Credimorar com a logo A&F no alto:
 *   SANTANDER (Credimorar, "mode pdf"): a extensão baixa o PDF ORIGINAL do portal e o CRM só troca cor/logo (idêntico ao modelo).
 *   INTER / CREDITAS ("mode data"): a extensão só LÊ os dados no portal do banco e o CRM desenha o PDF no mesmo modelo.
 * Fluxo: CRM cria o pedido → extensão do banco pega na fila (`caps=doc`) e devolve → CRM monta e manda como documento no WhatsApp
 * (sendOutboundMedia, grátis dentro da janela de 24h). Nunca vai PDF cru de portal: se não der pra montar, o pedido falha com o motivo.
 */

export const SIM_INSTITUTIONS: Record<string, { label: string; extBank: 'CREDIMORAR' | 'INTER' | 'CREDITAS' | 'CREDIMORAR_FH' | 'INTER_FH' | 'ITAU_FH' | 'CAIXA_FH'; mode: 'pdf' | 'data'; credimorarId?: number }> = {
  SANTANDER: { label: 'Santander', extBank: 'CREDIMORAR', mode: 'pdf', credimorarId: 2 }, // coluna Santander do Credimorar
  INTER: { label: 'Inter', extBank: 'INTER', mode: 'data' },
  CREDITAS: { label: 'Creditas', extBank: 'CREDITAS', mode: 'data' },
  // Financiamento Habitacional (Fabio 27/10): "Evolução das parcelas" do Crédito imobiliário do Credimorar (/Simulacao/ImprimirSimulacao), id do banco no portal.
  FH_BRADESCO: { label: 'Bradesco', extBank: 'CREDIMORAR_FH', mode: 'pdf', credimorarId: 1 },
  FH_SANTANDER: { label: 'Santander', extBank: 'CREDIMORAR_FH', mode: 'pdf', credimorarId: 2 },
  // Itaú (Fabio 03/11: "a extensão puxar a simulação na própria plataforma"): sempre pelo portal Itaú Imóveis (fila ITAU_FH) — a extensão abre o simulador pela proposta
  // aprovada ("Simulação a partir de uma proposta"), lê a tabela mês a mês e o CRM desenha no modelo A&F (finishItauDoc). Vale também pra proposta que o Credimorar mandou ao Itaú
  // (aparece no nosso portal): o número vem do resumo do card. FH_ITAU_CM (PDF do Credimorar, id 3) fica só pra pedido explícito.
  FH_ITAU: { label: 'Itaú', extBank: 'ITAU_FH', mode: 'data' },
  FH_ITAU_CM: { label: 'Itaú', extBank: 'CREDIMORAR_FH', mode: 'pdf', credimorarId: 3 },
  FH_INTER: { label: 'Inter', extBank: 'INTER_FH', mode: 'data' },
  // Inter aprovado PELO CREDIMORAR (antes de 29/10) com valor MAIOR que o do nosso portal: o PDF sai do Credimorar (Evolução Teórica do Inter, id 6).
  FH_INTER_CM: { label: 'Inter', extBank: 'CREDIMORAR_FH', mode: 'pdf', credimorarId: 6 },
  // CAIXA (Fabio 12/11: "precisa colocar a opção de simulação em PDF para o cliente para a CAIXA"): a extensão SIOPI (A&F) roda o simulador da CAIXA (fila própria,
  // simulacao-caixa.service) e o CRM desenha no modelo A&F — o pedido já nasce RUNNING e termina em `finishCaixaDoc`.
  FH_CAIXA: { label: 'CAIXA', extBank: 'CAIXA_FH', mode: 'data' }, // 29/10: Inter do Financiamento é no nosso portal → a extensão do Inter lê a proposta e o Evolução Teórica
};

const REQUESTED_TTL_MIN = 15; // ninguém pegou o pedido (extensão fechada/desatualizada)
const RUNNING_TTL_MIN = 10; // pegou e não devolveu (aba fechou, SW reiniciou)

// NOVA TENTATIVA SOZINHA (Fabio 17/11, Gilvano: o PDF do Bradesco falhou uma vez — portal do Credimorar deslogado — e ninguém tentou de novo; "SE FALHAR UMA VEZ O CRM PRECISA
// AJUSTAR O TEMPO PARA IR TENTANDO NOVAMENTE"): pedido automático (IA, escolha do banco, aviso) que falhou volta pra fila com espera crescente. Portal deslogado não gasta tentativa:
// espera alguém entrar no portal. Falha que não muda sozinha (modelo do PDF, Creditas, valor diferente do aprovado) não refaz — vai pra equipe como antes.
const RETRY_MIN = [3, 10, 20, 30, 60]; // espera depois da 1ª, 2ª… falha (6 tentativas em ~2 h)
const FALHA_PERMANENTE = /Creditas desativado|modelo conhecido|n[aã]o achei o n[ºo°] da simula|aceite a proposta no Inter|mas o aprovado [eé]|n[aã]o fecha|vieram incompletos|Card n[aã]o encontrado/i;
export const FALHA_LOGIN = /n[aã]o est[aá] logad|deslogad|tela de login/i;
const hhmm = (d: Date) => d.toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
/** Banco cujo estado "deslogado" vale pra este PDF: o Credimorar do Financiamento é a MESMA sessão do Home Equity (a fila do HE é que manda login=ok). */
export function bancoDoLogin(institution: string): string | null {
  const ext = SIM_INSTITUTIONS[institution]?.extBank;
  return !ext ? null : ext.startsWith('CREDIMORAR') ? 'CREDIMORAR' : ext;
}
/** Mesma simulação com outro nome: o pedido do Inter do FH vira FH_INTER_CM quando a proposta maior é a do Credimorar (requestSimulationDocs). */
const pedidoBase = (inst: string) => (inst === 'FH_INTER_CM' ? 'FH_INTER' : inst);
const mesmaSimulacao = (inst: string) => (pedidoBase(inst) === 'FH_INTER' ? ['FH_INTER', 'FH_INTER_CM'] : [inst]);

/** Quando refazer o pedido automático que falhou: { quando: null } = não refaz (pessoa pediu, falha permanente ou acabaram as tentativas). Pura no que decide; lê só a cadeia de falhas. */
async function planoDeNovaTentativa(db: Db, r: { leadId: string; institution: string; source: string; detail: string | null; createdAt: Date; finishedAt: Date | null }): Promise<{ quando: Date | null; login: boolean; falhas: number }> {
  const fim = (r.finishedAt || new Date()).getTime();
  // CAIXA fica fora: o aviso da CAIXA tem o próprio plano B (texto do simulador do site depois de 20 min — caixa-resultado), e um PDF atrasado repetiria a informação.
  if (r.source !== 'AI' || r.institution === 'FH_CAIXA' || FALHA_PERMANENTE.test(r.detail || '')) return { quando: null, login: false, falhas: 0 };
  // A equipe assumiu (IA desligada) ou o card fechou: o CRM não manda nada sozinho — vai pra equipe.
  const lead = await db.lead.findUnique({ where: { id: r.leadId }, select: { status: true, aiAutoReplyActive: true } });
  if (!lead || lead.status !== 'OPEN' || !lead.aiAutoReplyActive) return { quando: null, login: false, falhas: 0 };
  const desde = new Date(Date.now() - 12 * 3_600_000);
  const insts = mesmaSimulacao(r.institution);
  const ok = await db.simulationDocRequest.findFirst({ where: { leadId: r.leadId, institution: { in: insts }, status: { in: ['DONE', 'READY'] }, createdAt: { gt: desde } }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } });
  const cadeia = await db.simulationDocRequest.findMany({ where: { leadId: r.leadId, institution: { in: insts }, source: 'AI', status: 'FAILED', createdAt: { gt: ok?.createdAt || desde, lte: r.createdAt } }, select: { detail: true } });
  const falhas = cadeia.filter((x) => !FALHA_LOGIN.test(x.detail || '')).length;
  if (cadeia.length > 12) return { quando: null, login: false, falhas }; // trava de segurança
  if (FALHA_LOGIN.test(r.detail || '')) return { quando: new Date(fim + 2 * 60_000), login: true, falhas };
  if (falhas > RETRY_MIN.length) return { quando: null, login: false, falhas };
  return { quando: new Date(fim + RETRY_MIN[Math.max(0, falhas - 1)] * 60_000), login: false, falhas };
}

async function noteFailure(db: Db, r: { id?: string; leadId: string; institution: string; source: string; detail: string | null; createdAt: Date; finishedAt: Date | null; caption?: string | null }) {
  // Leitura das parcelas pro aviso do Financiamento (Fabio 18/11): a falha só destrava o aviso — ele sai sem as parcelas, como antes. Nada de nota por pedido.
  if (r.source === 'PARCELAS') { await (require('./fh-approval.service') as typeof import('./fh-approval.service')).gravarParcelasFh(r.leadId, r.caption || null, null, r.detail).catch((e: any) => console.error('[Simulação FH] parcelas (falha):', e?.message)); return; }
  // "Encaminhar ao cliente" da CAIXA (Fabio 18/11): a simulação roda minutos depois do clique — quem pediu não vê a falha na tela, então vai nota + push pra equipe.
  if (r.institution === 'FH_CAIXA' && r.id) await (require('./fh-approval.service') as typeof import('./fh-approval.service')).falhouEncaminharCaixa(r.leadId, r.id, r.detail).catch((e: any) => console.error('[Simulação CAIXA] falha do encaminhar:', e?.message));
  // "Encaminhar ao cliente" dos outros bancos do Financiamento (Fabio 18/11, Gilvano): o resumo espera a simulação com as parcelas — a falha tenta de novo ou vai pra equipe.
  else if (r.institution.startsWith('FH_') && r.id) await (require('./fh-approval.service') as typeof import('./fh-approval.service')).falhouEncaminharFh(r.leadId, r.id, r.detail).catch((e: any) => console.error('[Simulação FH] falha do encaminhar:', e?.message));
  if (r.source !== 'AI') return; // pedido de pessoa: ela vê o motivo na própria tela
  const label = SIM_INSTITUTIONS[r.institution]?.label || r.institution;
  const plano = await planoDeNovaTentativa(db, r).catch(() => ({ quando: null, login: false, falhas: 0 }));
  const content = plano.login
    ? `🔐 O PDF da simulação do ${label} pedido pela IA ainda não saiu: o portal do Credimorar está deslogado. Entre no portal (CAPTCHA + código por e-mail) — o CRM tenta de novo sozinho assim que a sessão voltar.`
    : plano.quando
      ? `⏳ O PDF da simulação do ${label} pedido pela IA não saiu (${r.detail || 'sem detalhe'}). O CRM tenta de novo sozinho por volta das ${hhmm(plano.quando)} (tentativa ${plano.falhas + 1} de ${RETRY_MIN.length + 1}).`
      : `⚠️ O PDF da simulação do ${label} pedido pela IA NÃO saiu${plano.falhas > 1 ? ` depois de ${plano.falhas} tentativas` : ''}: ${r.detail || 'sem detalhe'}. Mande à mão pela Inbox (a logo A&F só entra sozinha em PDF do Credimorar; nos outros, peça ao suporte).`;
  await db.note.create({ data: { leadId: r.leadId, type: 'COMMENT', content } }).catch(() => {});
}

/** Refaz os pedidos automáticos que falharam, na hora marcada (planoDeNovaTentativa). Roda a cada consulta das extensões (expireStuck). */
let refazendo = false;
async function refazerFalhas(db: Db, accountId: string) {
  if (refazendo) return;
  refazendo = true;
  try {
    const ca = require('./credit-analysis.service') as typeof import('./credit-analysis.service');
    if (ca.foraDoHorario() && !(await ca.liberadoAte(db as any, accountId))) return; // fora do horário das extensões ninguém pega: não gasta tentativa
    const rows = await db.simulationDocRequest.findMany({ where: { accountId, source: 'AI', status: 'FAILED', finishedAt: { gt: new Date(Date.now() - 8 * 3_600_000) } }, orderBy: { createdAt: 'desc' }, take: 40 });
    const vistos = new Set<string>();
    for (const r of rows) {
      const chave = `${r.leadId}:${pedidoBase(r.institution)}`;
      if (vistos.has(chave)) continue; // só a falha mais recente de cada simulação
      vistos.add(chave);
      // Já tem pedido mais novo (outra tentativa, ou a equipe mandou à mão): não refaz.
      if (await db.simulationDocRequest.findFirst({ where: { leadId: r.leadId, institution: { in: mesmaSimulacao(r.institution) }, createdAt: { gt: r.createdAt }, source: { not: 'PARCELAS' } }, select: { id: true } })) continue;
      const plano = await planoDeNovaTentativa(db, r);
      if (!plano.quando || plano.quando.getTime() > Date.now()) continue;
      const banco = bancoDoLogin(r.institution);
      if (plano.login && banco && ca.loginNeededFor(accountId, banco)) continue; // ainda deslogado
      // A equipe já mandou um PDF à mão pela Inbox depois da falha: não manda outro.
      if (await db.message.findFirst({ where: { leadId: r.leadId, direction: 'OUTBOUND', createdAt: { gt: r.finishedAt || r.createdAt }, attachments: { some: { mimeType: 'application/pdf' } } }, select: { id: true } })) continue;
      const out = await requestSimulationDocs(db, { accountId, leadId: r.leadId, institutions: [pedidoBase(r.institution)], source: 'AI', caption: r.caption || undefined, skipIfSentWithinHours: 3 }).catch((e: any) => { console.error('[Simulação] nova tentativa:', e?.message); return null; });
      if (out?.created.length) console.log(`[Simulação] nova tentativa do PDF ${r.institution} (lead ${r.leadId}) depois da falha: ${String(r.detail || '').slice(0, 120)}`);
    }
  } catch (e: any) { console.error('[Simulação] refazer falhas:', e?.message); } finally { refazendo = false; }
}

async function expireStuck(db: Db, accountId: string) {
  const now = Date.now();
  const expire = async (where: Record<string, unknown>, detail: string) => {
    const rows = await db.simulationDocRequest.findMany({ where: { accountId, ...where } as any });
    for (const r of rows) {
      const done = await db.simulationDocRequest.updateMany({ where: { id: r.id, status: r.status }, data: { status: 'FAILED', finishedAt: new Date(), detail } });
      if (done.count) await noteFailure(db, { ...r, detail });
    }
  };
  await expire({ status: 'REQUESTED', createdAt: { lt: new Date(now - REQUESTED_TTL_MIN * 60_000) } }, 'Nenhuma extensão do banco pegou o pedido (extensão fechada, desligada ou desatualizada).');
  // PDF do assistente (só pra equipe): os bytes saem do banco depois de 3 dias (o disco do Postgres já encheu 2 vezes).
  await db.simulationDocRequest.updateMany({ where: { accountId, status: 'PRIVATE', finishedAt: { lt: new Date(now - 3 * 86_400_000) }, NOT: { pdf: null } }, data: { pdf: null } }).catch(() => {});
  // PDF pronto esperando o aviso que não saiu em 8 min: manda sozinho (nunca fica preso).
  const esquecidos = await db.simulationDocRequest.findMany({ where: { accountId, status: 'READY', updatedAt: { lt: new Date(now - 8 * 60_000) } }, select: { id: true } });
  for (const x of esquecidos) await releaseHeld(db, x.id).catch(() => {});
  await expire({ status: 'RUNNING', startedAt: { lt: new Date(now - RUNNING_TTL_MIN * 60_000) } }, 'A extensão pegou o pedido mas não devolveu os dados (janela fechada ou extensão reiniciada).');
  await refazerFalhas(db, accountId);
}

export function parseInstitutions(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : [raw];
  const out: string[] = [];
  for (const v of list) {
    const k = String(v || '').toUpperCase();
    const key = k === 'CREDIMORAR' ? 'SANTANDER' : k; // a extensão do Credimorar é a do Santander
    if (SIM_INSTITUTIONS[key] && !out.includes(key)) out.push(key);
  }
  return out;
}

/** Inter do Financiamento: valor aprovado no nosso portal (INTER_FH) x o aprovado pelo Credimorar (trecho "Inter:" da rodada CREDIMORAR_FH). Maior vence (Fabio 29/10). */
async function interFhMaiorNoCredimorar(db: Db, leadId: string): Promise<boolean> {
  const nosso = await db.creditAnalysis.findMany({ where: { leadId, bank: 'INTER_FH', dryRun: false, status: { in: ['APPROVED', 'CONDITIONAL'] } }, select: { approvedValue: true } });
  const nossoMax = Math.max(0, ...nosso.map((x) => Number(x.approvedValue) || 0));
  const cm = await db.creditAnalysis.findMany({ where: { leadId, bank: 'CREDIMORAR_FH', dryRun: false, status: { in: ['APPROVED', 'CONDITIONAL', 'CHECK', 'SENT'] } }, orderBy: { createdAt: 'desc' }, take: 10, select: { detail: true } });
  let cmMax = 0;
  for (const r of cm) {
    const m = /Inter:\s*(?:Pr[ée]-)?Aprovad[oa][^|\]]*?R\$\s*([\d.]+,\d{2})/i.exec(String(r.detail || ''));
    if (m) cmMax = Math.max(cmMax, Number(m[1].replace(/\./g, '').replace(',', '.')));
  }
  return cmMax > nossoMax;
}

export async function requestSimulationDocs(db: Db, p: { accountId: string; leadId: string; institutions: string[]; userId?: string; source?: 'USER' | 'AI' | 'ASSISTANT' | 'PARCELAS'; caption?: string; /** guarda o PDF pronto (READY) até o aviso de aprovação sair */ hold?: boolean; /** não pede de novo se o mesmo PDF já foi enviado nas últimas N horas (envio automático) */ skipIfSentWithinHours?: number }) {
  const lead = await db.lead.findFirst({ where: { id: p.leadId, accountId: p.accountId }, select: { id: true } });
  if (!lead) throw new Error('Card não encontrado');
  await expireStuck(db, p.accountId);
  const created: Array<{ id: string; institution: string }> = [];
  const skipped: string[] = [];
  for (let inst of parseInstitutions(p.institutions)) {
    if (inst === 'FH_INTER' && (await interFhMaiorNoCredimorar(db, p.leadId))) inst = 'FH_INTER_CM'; // proposta MAIOR é a do Inter via Credimorar
    // PDF do CREDITAS DESATIVADO (Fabio 15/10, João Henrique): ele era montado pela API do SIMULADOR do portal (faixa "a partir de": taxa 1,09% a.m., CET 1,271%) e NÃO tem nada a ver com a
    // proposta aprovada do cliente (juros 1,50% a.m., CET 1,64%, 1ª parcela R$ 4.798,15). Até sair do que a proposta aprovada traz, não gera.
    if (inst === 'CREDITAS') { skipped.push(inst); continue; }
    const open = await db.simulationDocRequest.findFirst({ where: { leadId: p.leadId, institution: inst, status: { in: ['REQUESTED', 'RUNNING'] } }, select: { id: true } });
    if (open) { skipped.push(inst); continue; }
    if (p.skipIfSentWithinHours) {
      const done = await db.simulationDocRequest.findFirst({ where: { leadId: p.leadId, institution: inst, status: 'DONE', finishedAt: { gt: new Date(Date.now() - p.skipIfSentWithinHours * 3_600_000) } }, select: { id: true } });
      if (done) { skipped.push(inst); continue; }
    }
    const row = await db.simulationDocRequest.create({ data: { accountId: p.accountId, leadId: p.leadId, institution: inst, source: p.source || 'USER', requestedById: p.userId || null, caption: p.caption?.trim() || null, hold: !!p.hold } });
    created.push({ id: row.id, institution: inst });
    if (inst === 'FH_CAIXA') {
      await db.simulationDocRequest.update({ where: { id: row.id }, data: { status: 'RUNNING', startedAt: new Date() } });
      const nome = p.userId ? (await db.user.findUnique({ where: { id: p.userId }, select: { name: true } }))?.name || 'equipe' : p.source === 'AI' ? 'IA' : 'equipe';
      const sc = require('./simulacao-caixa.service') as typeof import('./simulacao-caixa.service');
      const r = await sc.pedirSimulacaoCaixa(p.accountId, p.leadId, { id: p.userId, nome }, { docRequestId: row.id });
      if ('erro' in r && !/em andamento/.test(r.erro)) await failSimulationDoc(db, { accountId: p.accountId, id: row.id, reason: r.erro });
    }
  }
  return { created, skipped };
}

/** A extensão do banco pergunta "tem simulação pra baixar?". Cada pedido é entregue UMA vez (REQUESTED → RUNNING). */
export async function claimSimulationDocs(db: Db, p: { accountId: string; extBank: string; limit?: number }) {
  await expireStuck(db, p.accountId);
  const insts = Object.entries(SIM_INSTITUTIONS).filter(([, v]) => v.extBank === p.extBank).map(([k]) => k);
  if (!insts.length) return [];
  // Card em Perdidos (Fabio 19/12): a extensão não faz nada dele.
  const perdidos = (await db.$queryRaw<{ leadId: string }[]>`SELECT DISTINCT r."leadId" FROM "SimulationDocRequest" r JOIN "Lead" l ON l.id = r."leadId" WHERE r."accountId" = ${p.accountId} AND r.status = 'REQUESTED' AND l.status = 'LOST'`).map((x) => x.leadId);
  const rows = await db.simulationDocRequest.findMany({ where: { accountId: p.accountId, status: 'REQUESTED', institution: { in: insts }, leadId: { notIn: perdidos } }, orderBy: { createdAt: 'asc' }, take: Math.min(p.limit || 2, 5) });
  const out: Array<{ id: string; leadId: string; leadName: string; institution: string; mode: 'pdf' | 'data'; institutionId: number; proposalNumber: string | null; cpf: string | null }> = [];
  for (const r of rows) {
    const claimed = await db.simulationDocRequest.updateMany({ where: { id: r.id, status: 'REQUESTED' }, data: { status: 'RUNNING', startedAt: new Date() } });
    if (!claimed.count) continue;
    const lead = await db.lead.findUnique({ where: { id: r.leadId }, select: { name: true } });
    const meta = SIM_INSTITUTIONS[r.institution];
    const bankKey = meta.extBank;
    // A proposta APROVADA do banco e o CPF de quem foi aprovado (Fabio 14/10): a extensão acha o cliente por eles, sem adivinhar nem depender da lista.
    // Fabio 29/10: "sempre seguir com a proposta MAIOR" — a escolhida (⭐) primeiro; entre as outras aprovadas, a de maior valor.
    const aprovadas = await db.creditAnalysis.findMany({ where: { leadId: r.leadId, bank: bankKey, dryRun: false, status: { in: ['APPROVED', 'CONDITIONAL'] } }, orderBy: [{ chosen: 'desc' }, { createdAt: 'desc' }], take: 20, select: { proposalNumber: true, holderCpf: true, holderName: true, detail: true, leadId: true, bank: true, chosen: true, approvedValue: true } });
    const aprovada = [...aprovadas].sort((a, b) => Number(!!b.chosen) - Number(!!a.chosen) || (Number(b.approvedValue) || 0) - (Number(a.approvedValue) || 0))[0] || null;
    const ultima = aprovada || await db.creditAnalysis.findFirst({ where: { leadId: r.leadId, bank: bankKey, proposalNumber: { not: null }, dryRun: false }, orderBy: { createdAt: 'desc' }, select: { proposalNumber: true, holderCpf: true, holderName: true, detail: true, leadId: true, bank: true } });
    const { resolveHolderCpf } = require('./credit-analysis.service') as typeof import('./credit-analysis.service');
    const cpf = ultima ? await resolveHolderCpf(db, ultima) : null;
    // Sem análise nenhuma no CRM (proposta só anotada no card): usa o "Nº da proposta" e o CPF do titular do card (Pedro Francisco, 26/10).
    let numero = ultima?.proposalNumber || null;
    let cpfFinal = cpf;
    if (!numero) {
      const lc = await db.lead.findUnique({ where: { id: r.leadId }, select: { customFields: true } });
      const cfl = (lc?.customFields || {}) as Record<string, any>;
      const { propostaDoCard } = require('./credit-analysis.service') as typeof import('./credit-analysis.service');
      const pc = propostaDoCard(cfl);
      if (pc && pc.bank === bankKey) { numero = pc.numero; cpfFinal = cpfFinal || String(cfl.cpf_1 || '').replace(/\D/g, '') || null; }
      // Itaú sem análise no nosso portal (proposta mandada pelo Credimorar, antes de 03/11): o nº vem do trecho "Itaú: Aprovado, proposta N…" do resumo do Financiamento.
      if (!numero && bankKey === 'ITAU_FH') {
        const { trechoDoBancoNoResumo } = require('./credit-analysis.service') as typeof import('./credit-analysis.service');
        const n = (/proposta\s*(\d{6,})/i.exec(trechoDoBancoNoResumo(cfl._fhResumo, 'Itaú')) || [])[1];
        if (n) { numero = n; cpfFinal = cpfFinal || String(cfl.cpf_1 || '').replace(/\D/g, '') || null; }
        // Nem o resumo tem o nº (Tarcisio 03/11: o card dizia "Itaú: não enviado" e o portal tinha a proposta aprovada): a extensão acha pelo CPF do titular do card.
        if (!numero && !cpfFinal) cpfFinal = String(cfl.cpf_1 || '').replace(/\D/g, '') || null;
      }
    }
    out.push({ id: r.id, leadId: r.leadId, leadName: lead?.name || 'Sem nome', institution: r.institution, mode: meta.mode, institutionId: meta.credimorarId ?? 0, proposalNumber: numero, cpf: cpfFinal });
  }
  return out;
}

export async function failSimulationDoc(db: Db, p: { accountId: string; id: string; reason: string }) {
  const r = await db.simulationDocRequest.findFirst({ where: { id: p.id, accountId: p.accountId } });
  if (!r || r.status === 'DONE' || r.status === 'FAILED') return r;
  const updated = await db.simulationDocRequest.update({ where: { id: r.id }, data: { status: 'FAILED', finishedAt: new Date(), detail: p.reason.slice(0, 600) } });
  await noteFailure(db, updated);
  return updated;
}

function slug(text: string): string {
  return text.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

/** Envia o PDF pronto ao cliente e fecha o pedido (DONE) — ou falha com o motivo. */
/** 1ª e última parcela da tabela (a linha 0 de carência, só com seguros, não conta). null = tabela sem parcela. Pura. */
export type ParcelasDaSimulacao = { primeira: number; ultima: number; sistema: string; prazo: number };
export function parcelasDaTabela(rows: Array<{ n: number; parcela: number }>, sistema: string): ParcelasDaSimulacao | null {
  const pagas = rows.filter((x) => x.n >= 1 && x.parcela > 0);
  return pagas.length ? { primeira: pagas[0].parcela, ultima: pagas[pagas.length - 1].parcela, sistema: String(sistema || '').toUpperCase(), prazo: pagas.length } : null;
}

async function deliver(db: Db, r: { id: string; accountId: string; leadId: string; institution: string; caption: string | null; requestedById: string | null; hold?: boolean; source?: string }, pdf: Buffer, io?: Io, parcelas?: ParcelasDaSimulacao | null) {
  // Só LEITURA das parcelas pro aviso do Financiamento ("Avisar cliente" / aviso automático — Fabio 18/11: "coloca as parcelas também"): nada vai ao cliente; o PDF não fica guardado.
  if ((r as any).source === 'PARCELAS') {
    const txt = parcelas ? `Parcelas lidas: 1ª ${brl(parcelas.primeira)} · última ${brl(parcelas.ultima)} · ${parcelas.prazo} meses (só leitura, nada foi ao cliente)` : 'PDF baixado, mas não consegui ler as parcelas (só leitura, nada foi ao cliente)';
    await db.simulationDocRequest.update({ where: { id: r.id }, data: { status: 'PRIVATE', finishedAt: new Date(), detail: txt } });
    await (require('./fh-approval.service') as typeof import('./fh-approval.service')).gravarParcelasFh(r.leadId, r.caption, parcelas || null, null, io).catch((e: any) => console.error('[Simulação FH] parcelas:', e?.message));
    return { ok: true as const, held: true as const, messageId: undefined as string | undefined };
  }
  if ((r as any).source === 'ASSISTANT') { // pedido pelo ASSISTENTE do CRM (Fabio 26/10: "preciso da simulação do cliente X, ele me retorna com o PDF"): fica SÓ pra equipe, nunca vai ao cliente
    await db.simulationDocRequest.update({ where: { id: r.id }, data: { status: 'PRIVATE', pdf, finishedAt: new Date(), detail: 'PDF pronto — só pra equipe (pedido pelo assistente do CRM)' } });
    return { ok: true as const, held: true as const, messageId: undefined as string | undefined };
  }
  if (r.hold) { // aviso de aprovação automático ainda não saiu: guarda o PDF pronto; o aviso manda texto + PDF juntos (releaseHeld)
    await db.simulationDocRequest.update({ where: { id: r.id }, data: { status: 'READY', pdf, detail: 'PDF pronto — vai junto com o aviso de aprovação' } });
    // "Encaminhar ao cliente" no Financiamento (Fabio 18/11, Gilvano: "O resumo não continha parcelas"): com o PDF pronto, sai o resumo com as parcelas e, logo depois, o PDF.
    if (r.institution.startsWith('FH_') && r.institution !== 'FH_CAIXA') {
      (require('./fh-approval.service') as typeof import('./fh-approval.service')).prontoEncaminharFh({ accountId: r.accountId, leadId: r.leadId, docId: r.id, parcelas: parcelas || null, io }).catch((e: any) => console.error('[Simulação FH] encaminhar com o PDF:', e?.message));
    }
    return { ok: true as const, held: true as const, messageId: undefined as string | undefined };
  }
  const label = SIM_INSTITUTIONS[r.institution]?.label || r.institution;
  const lead = await db.lead.findUnique({ where: { id: r.leadId }, select: { name: true, customFields: true } });
  // Nome do arquivo pelos PARTICIPANTES, não pelo nome do card (Fabio 18/11: a cliente recebeu "AeF_SANTANDER_KIOSKE_DAS_MENINAS.pdf" — o card tem o nome do perfil do WhatsApp).
  const cfn = (lead?.customFields || {}) as Record<string, any>;
  const primeiro = (n: unknown) => String(n || '').trim().split(/\s+/)[0] || '';
  const p1 = primeiro(cfn.participante_1), p2 = primeiro(cfn.participante_2);
  const nomeArq = p1 ? (p2 && p2.toLowerCase() !== p1.toLowerCase() ? `${p1} e ${p2}` : String(cfn.participante_1)) : lead?.name || 'Cliente';
  const fileName = `AeF_${r.institution.replace(/_CM$/, "")}_${slug(nomeArq.toUpperCase()) || 'Cliente'}.pdf`;
  const caption = r.caption || `Segue a simulação do ${label} em PDF 📄`;
  const sent = await sendOutboundMedia({ accountId: r.accountId, leadId: r.leadId, buffer: pdf, fileName, mimeType: 'application/pdf', caption, userId: r.requestedById || undefined, io });
  if (!sent.success) {
    await failSimulationDoc(db, { accountId: r.accountId, id: r.id, reason: `Montei o PDF, mas o WhatsApp não aceitou o envio: ${sent.error}` });
    return { ok: false as const, error: sent.error };
  }
  await db.simulationDocRequest.update({ where: { id: r.id }, data: { status: 'DONE', finishedAt: new Date(), messageId: sent.message?.id || null, detail: `Enviado: ${fileName}` } });
  // Uma simulação só na pasta (Fabio 12/11): o PDF que foi ao cliente vai pra raiz da pasta dele e as outras simulações saem. A CAIXA já salvou o dela lá (simulacao-caixa).
  const attId = (sent.message as any)?.attachments?.[0]?.id as string | undefined;
  if (attId && r.institution !== 'FH_CAIXA') {
    const sp = require('./simulacao-pasta.service') as typeof import('./simulacao-pasta.service');
    sp.levarSimulacaoPraPasta(r.accountId, r.leadId, attId).catch((e: any) => console.error('[Simulação] PDF pra pasta do cliente:', e?.message));
  }
  return { ok: true as const, messageId: sent.message?.id as string | undefined };
}

async function loadOpen(db: Db, accountId: string, id: string) {
  const r = await db.simulationDocRequest.findFirst({ where: { id, accountId } });
  if (!r) throw new Error('Pedido não encontrado');
  return r;
}

/** Manda ao cliente o PDF que ficou PRONTO esperando o aviso (READY) e fecha o pedido. */
export async function releaseHeld(db: Db, id: string, io?: Io) {
  const r = await db.simulationDocRequest.findUnique({ where: { id } });
  if (!r || r.status !== 'READY' || !r.pdf) return { ok: false as const, error: 'sem PDF pronto' };
  const claimed = await db.simulationDocRequest.updateMany({ where: { id, status: 'READY' }, data: { status: 'RUNNING', startedAt: new Date() } }); // trava: só um envia
  if (!claimed.count) return { ok: false as const, error: 'já enviado' };
  const out = await deliver(db, { ...r, hold: false }, Buffer.from(r.pdf), io);
  if (out.ok) await db.simulationDocRequest.update({ where: { id }, data: { pdf: null } }).catch(() => {});
  return out;
}

/** O aviso de aprovação automático quer mandar o PDF JUNTO com o texto (Fabio 15/10): 'ready' = PDF pronto (mande o texto e depois releaseHeld); 'waiting' = ainda gerando
 *  (adie o aviso); 'none' = não tem PDF pra esperar (já enviado, falhou ou passou do tempo) — mande o aviso e siga o fluxo normal. */
export async function holdForNotice(db: Db, p: { accountId: string; leadId: string; institution: string; maxWaitMs?: number }): Promise<{ state: 'ready' | 'waiting' | 'none'; requestId?: string }> {
  await expireStuck(db, p.accountId);
  const maxWait = p.maxWaitMs ?? 6 * 60_000;
  const done = await db.simulationDocRequest.findFirst({ where: { leadId: p.leadId, institution: p.institution, status: 'DONE', finishedAt: { gt: new Date(Date.now() - 12 * 3_600_000) } }, select: { id: true } });
  if (done) return { state: 'none' };
  const ready = await db.simulationDocRequest.findFirst({ where: { leadId: p.leadId, institution: p.institution, status: 'READY' }, orderBy: { createdAt: 'desc' }, select: { id: true } });
  if (ready) return { state: 'ready', requestId: ready.id };
  const open = await db.simulationDocRequest.findFirst({ where: { leadId: p.leadId, institution: p.institution, status: { in: ['REQUESTED', 'RUNNING'] } }, orderBy: { createdAt: 'desc' } });
  if (open) {
    if (Date.now() - open.createdAt.getTime() > maxWait) { // demorou demais: solta (o PDF sai sozinho quando chegar) e o aviso vai sem ele
      if (open.hold) await db.simulationDocRequest.update({ where: { id: open.id }, data: { hold: false } }).catch(() => {});
      return { state: 'none' };
    }
    if (!open.hold) await db.simulationDocRequest.update({ where: { id: open.id }, data: { hold: true } }).catch(() => {});
    return { state: 'waiting', requestId: open.id };
  }
  const failed = await db.simulationDocRequest.findFirst({ where: { leadId: p.leadId, institution: p.institution, status: 'FAILED', createdAt: { gt: new Date(Date.now() - maxWait) } }, select: { id: true } });
  if (failed) return { state: 'none' };
  const r = await requestSimulationDocs(db, { accountId: p.accountId, leadId: p.leadId, institutions: [p.institution], source: 'AI', hold: true });
  return r.created.length ? { state: 'waiting', requestId: r.created[0].id } : { state: 'none' };
}

/** SANTANDER: a extensão devolveu o PDF ORIGINAL do portal do Credimorar — troca cor/logo e manda. */
/** Taxa NOMINAL anual do Santander (o PDF do portal só traz a efetiva): vem das condições da análise aprovada com o mesmo valor (± 1%). null = calcula pela efetiva. */
async function nominalDoSantander(db: Db, leadId: string, valor: number): Promise<number | null> {
  const rows = await db.creditAnalysis.findMany({ where: { leadId, bank: 'CREDIMORAR', dryRun: false, status: { in: ['APPROVED', 'CONDITIONAL'] } }, orderBy: { createdAt: 'desc' }, take: 10, select: { approvedValue: true, detail: true, conditions: true } });
  const certa = rows.find((a) => a.approvedValue && valor && Math.abs(a.approvedValue - valor) / valor <= 0.01) || null;
  const m = certa ? /taxa nominal\s*([\d.]+,\d{1,2})\s*%\s*a\.a/i.exec(`${certa.conditions || ''} ${certa.detail || ''}`.replace(/\s+/g, ' ')) : null;
  return m ? Number(m[1].replace(/\./g, '').replace(',', '.')) : null;
}

export async function finishSimulationDoc(db: Db, p: { accountId: string; id: string; pdf: Buffer; io?: Io }) {
  const r = await loadOpen(db, p.accountId, p.id);
  if (r.status === 'DONE') return { ok: true as const, already: true, messageId: r.messageId };
  const fail = async (reason: string) => { await failSimulationDoc(db, { accountId: p.accountId, id: r.id, reason }); return { ok: false as const, error: reason }; };
  // Financiamento Habitacional: o PDF original do Credimorar só troca a logo pela da A&F (o redesenho de 8 campos é do Home Equity).
  if (r.institution.startsWith('FH_')) {
    let b;
    // Bradesco/Itaú/Santander: PDF do Credimorar (PDFsharp) → troca a logo. Inter: o Credimorar devolve o "Evolução Teórica" do PRÓPRIO Inter (Skia) →
    // mantém a logo Inter e põe a faixa A&F, como no Home Equity (Jaime 29/10: "não está no modelo conhecido" e o PDF não saiu).
    try { b = looksLikePortalPdf(p.pdf) ? await brandPortalPdf(p.pdf) : await brandSimulationPdf(p.pdf); } catch (e: any) { return fail(`Não consegui pôr a logo A&F no PDF do Financiamento (${e?.message || 'erro'}). Não enviei.`); }
    if (!b.recognized) return fail('O PDF do Financiamento baixado não está no modelo conhecido do Credimorar. Não enviei, pra não sair com a marca errada — mande à mão.');
    // As parcelas do "Evolução das parcelas" (o resumo do "Encaminhar ao cliente" leva a 1ª e a última — Fabio 18/11). Leitura que falha não segura o PDF.
    let parcelas: ParcelasDaSimulacao | null = null;
    if (looksLikePortalPdf(p.pdf)) { try { const d = await parsePortalSheetPdf(p.pdf); parcelas = parcelasDaTabela(d.rows, d.sistema); } catch { /* sem leitura: vai sem os números */ } }
    return deliver(db, r, b.pdf, p.io, parcelas);
  }
  // PADRÃO DA SIMULAÇÃO (Fabio 26/10): o "Evolução das parcelas" do portal Credimorar (Santander) é LIDO e redesenhado no mesmo modelo do Inter e da Creditas —
  // 8 campos (tipo, prazo, sistema, valor do imóvel, valor do empréstimo, taxa mensal/nominal/efetiva), sem CET, CESH, renda e entrada.
  if (looksLikePortalPdf(p.pdf)) {
    let pdf: Buffer;
    try {
      const d = await parsePortalSheetPdf(p.pdf);
      const lead = await db.lead.findUnique({ where: { id: r.leadId }, select: { name: true } });
      pdf = await renderSimulationSheet({
        clientName: lead?.name || 'Cliente',
        when: d.when || undefined,
        bank: 'SANTANDER',
        summary: { tipoImovel: d.tipoImovel, prazoMeses: d.prazoMeses, sistema: d.sistema, valorImovel: d.valorImovel, valorEmprestimo: d.valorEmprestimo, ...taxasDe({ nominalAA: await nominalDoSantander(db, r.leadId, d.valorEmprestimo), efetivaAA: d.efetivaAA }) },
        rows: d.rows,
      });
    } catch (e: any) { return fail(`Não consegui ler a simulação do Santander pra montar o PDF no padrão A&F (${e?.message || 'erro'}). Não enviei.`); }
    return deliver(db, r, pdf, p.io);
  }
  let branded;
  try { branded = await brandSimulationPdf(p.pdf); } catch (e: any) { return fail(`Não consegui pôr a logo A&F no PDF (${e?.message || 'erro'}). Não enviei.`); }
  if (!branded.recognized) return fail('O PDF baixado não está no modelo conhecido do portal (ou já veio sem a logo do portal). Não enviei, pra não sair com a marca errada — avise o suporte.');
  return deliver(db, r, branded.pdf, p.io);
}

// ── Inter: dados do portal → modelo do Credimorar ────────────────────────────────────────────────
export interface InterProposalData {
  financiamentoAprovado?: Record<string, any>;
  dadosImovel?: Record<string, any>;
  rendas?: number[];
}

const num = (v: unknown): number => { const n = Number(String(v ?? '').replace(',', '.')); return Number.isFinite(n) ? n : 0; };

/** O "Saldo devedor" do PDF do Inter às vezes vem zerado/fora de ordem; nesse caso refaz: saldo = soma das amortizações que faltam. */
export function repairBalances(rows: InterTheory['rows']): { saldos: number[]; refeito: boolean } {
  const printed = rows.map((r) => r.saldo);
  const ok = printed.every((v, i) => (i === 0 || v <= printed[i - 1] + 0.01) && (i === printed.length - 1 || v > 0));
  if (ok) return { saldos: printed, refeito: false };
  const saldos: number[] = [];
  let resta = rows.reduce((s, r) => s + r.amort, 0);
  for (const r of rows) { resta = Math.max(0, +(resta - r.amort).toFixed(2)); saldos.push(resta); }
  return { saldos, refeito: true };
}

export function sheetFromInter(p: { clientName: string; proposal: InterProposalData; theory: InterTheory; when?: Date }): SimulationSheet {
  const f = p.proposal.financiamentoAprovado || {};
  const { saldos } = repairBalances(p.theory.rows);
  const produto = String(f.produtoAprovado || p.theory.header['Tipo da operação'] || '');
  const sistema = String(f.sistemaAmortizacao || '').toUpperCase() === 'SAC' || /SAC/i.test(p.theory.header['Sistema de amortização'] || '') ? 'SAC' : 'PRICE';
  const imovel = num(f.valorImovel) || num(String(p.theory.header['Valor estimado do imóvel'] || '').replace(/[^\d,]/g, '').replace(',', '.'));
  // O valor da simulação é o APROVADO (Roseli 14/10: Inter aprovou R$ 90 mil de R$ 150 mil pedidos e o PDF saiu com 150 mil). O cabeçalho "Valor solicitado"
  // do Evolução Teórica já traz o aprovado; `valorFinanciamento` da proposta é o PEDIDO, então só vale se nada mais existir.
  const emprestimo = num(String(p.theory.header['Valor solicitado'] || '').replace(/[^\d,]/g, '').replace(',', '.')) || num(f.valorAprovado) || num(f.valorFinanciamento);
  const rows: SheetRow[] = p.theory.rows.map((r, i) => ({ n: r.n, amort: r.amort, juros: r.juros, mip: r.seguros, dfi: 0, tsa: r.tarifas, parcela: r.prestacao, saldo: saldos[i] }));
  return {
    clientName: p.clientName,
    when: p.when,
    bank: 'INTER',
    segurosJuntos: true, // o Inter só informa o total dos seguros (MIP + DFI)
    summary: {
      tipoImovel: /COMERCIAL/i.test(produto) ? 'Comercial' : 'Residencial',
      // O prazo do cabeçalho é o da TABELA (Evolução Teórica / aprovado), não o pedido: Leandro 29/10 pediu 180, o Inter aprovou e desenhou 240 e o PDF saiu com 180 no topo e 240 parcelas.
      prazoMeses: rows.length || num(f.prazoAprovado) || num(f.prazoEmprestimo),
      sistema,
      valorImovel: imovel,
      valorEmprestimo: emprestimo,
      // Padrão 26/10: mensal (o "taxaJuros" do Inter, ex.: "1.40% a.m. + IPCA"), nominal (× 12) e efetiva (a do portal) — todas com + IPCA.
      ...taxasDe({
        mensal: /a\.?\s*m/i.test(String(f.taxaJuros || '')) ? num(String(f.taxaJuros).replace(/[^\d.,]/g, '').replace(',', '.')) || null : null,
        efetivaAA: num(String(f.jurosAnualEfetivo || p.theory.header['Taxa efetiva anual de juros'] || '').replace(/[^\d.,]/g, '').replace(',', '.')) || null,
        indexador: String(f.indexador || 'IPCA').toUpperCase(),
      }),
      indexador: String(f.indexador || 'IPCA').toUpperCase(), // só aparece no padrão do Financiamento ("Sistema e indexador")
    },
    rows,
  };
}

/** INTER: a extensão leu a proposta + baixou o "Evolução Teórica" do portal; o CRM lê a tabela e desenha no modelo do Credimorar. */
export async function finishInterDoc(db: Db, p: { accountId: string; id: string; proposal: InterProposalData; pdf: Buffer; io?: Io }) {
  const r = await loadOpen(db, p.accountId, p.id);
  if (r.status === 'DONE') return { ok: true as const, already: true, messageId: r.messageId };
  const fail = async (reason: string) => { await failSimulationDoc(db, { accountId: p.accountId, id: r.id, reason }); return { ok: false as const, error: reason }; };
  let theory: InterTheory;
  try { theory = await parseInterTheoryPdf(p.pdf); } catch (e: any) { return fail(`Não consegui ler a tabela do Evolução Teórica do Inter (${e?.message || 'erro'}). Não enviei.`); }
  // A evolução do Inter só sai com os valores certos DEPOIS que a proposta é aceita (Fabio 14/10): antes, ela ainda traz o valor PEDIDO. Se o aprovado é
  // outro, não manda — um PDF com valor diferente do aprovado é pior que PDF nenhum.
  const aprovado = num((p.proposal.financiamentoAprovado || {}).valorAprovado);
  const naTabela = num(String(theory.header['Valor solicitado'] || '').replace(/[^\d,]/g, '').replace(',', '.'));
  if (aprovado && naTabela && Math.abs(aprovado - naTabela) / aprovado > 0.01) {
    return fail(`A evolução do Inter ainda mostra R$ ${naTabela.toLocaleString('pt-BR')} (o valor pedido), mas o aprovado é R$ ${aprovado.toLocaleString('pt-BR')}: aceite a proposta no Inter (Seguir com proposta → Aprovar) pra a evolução sair com os valores certos e peça o PDF de novo. Não enviei.`);
  }
  const lead = await db.lead.findUnique({ where: { id: r.leadId }, select: { name: true } });
  let pdf: Buffer;
  // Inter do Financiamento (FH_INTER) usa o mesmo leitor do Home Equity: o título (e o resumo sem taxa mensal) é o do Financiamento.
  const folhaInter = sheetFromInter({ clientName: lead?.name || 'Cliente', proposal: p.proposal, theory });
  try { pdf = await renderSimulationSheet({ ...folhaInter, ...(r.institution.startsWith('FH_') ? { titulo: 'Financiamento Imobiliário | Evolução das parcelas' } : {}) }); } catch (e: any) { return fail(`Não consegui montar o PDF (${e?.message || 'erro'}). Não enviei.`); }
  return deliver(db, r, pdf, p.io, parcelasDaTabela(folhaInter.rows, folhaInter.summary.sistema));
}


// ── Creditas: dados da API do portal → modelo do Credimorar ──────────────────────────────────────
// A API da Creditas devolve duas faixas (min = "a partir de", max = pior caso). O PDF próprio da Creditas usa a faixa MÍNIMA
// (1ª parcela, última parcela e total batem com o "Valor da parcela" que o portal mostra), então usamos a mínima também.
export interface CreditasData {
  input: { valorImovel: number; valorEmprestimo: number; renda: number; uf?: string; tipoImovel?: string };
  summary: Record<string, any>; // item do GET /b2b/simulations pro prazo escolhido
  installments: Array<Record<string, any>>; // GET /b2b/simulations/installments
}


export function sheetFromCreditas(p: { clientName: string; data: CreditasData; when?: Date }): SimulationSheet {
  const { input, summary, installments } = p.data;
  const min = (o: any) => num(o?.min);
  const rows: SheetRow[] = installments.map((i) => ({
    n: Number(i.period), amort: min(i.amortization), juros: min(i.interest), mip: min(i.mipInsurance), dfi: min(i.dfiInsurance),
    tsa: min(i.creditManagementFee), parcela: min(i.payment), saldo: min(i.outstanding),
  }));
  const taxa = summary?.interestRate?.min?.monthly;
  return {
    clientName: p.clientName,
    when: p.when,
    bank: 'CREDITAS',
    summary: {
      tipoImovel: input.tipoImovel || '—',
      prazoMeses: num(summary?.term) || rows.length,
      sistema: 'PRICE',
      valorImovel: num(input.valorImovel),
      valorEmprestimo: num(input.valorEmprestimo),
      // Padrão 26/10: a Creditas informa a taxa MENSAL (antes saía com o rótulo "Taxa Efetiva"); nominal = × 12, efetiva = acumulada — todas com + IPCA.
      ...taxasDe({ mensal: taxa != null ? num(taxa) * 100 : null, indexador: 'IPCA' }),
    },
    rows,
  };
}

/** CREDITAS: a extensão leu a simulação pela API do portal; o CRM confere os números e desenha o PDF no modelo do Credimorar. */
export async function finishCreditasDoc(db: Db, p: { accountId: string; id: string; data: CreditasData; io?: Io }) {
  const r = await loadOpen(db, p.accountId, p.id);
  if (r.status !== 'DONE') { await failSimulationDoc(db, { accountId: p.accountId, id: r.id, reason: 'PDF do Creditas desativado: o simulador do portal não traz as condições da proposta aprovada. Não enviei.' }); return { ok: false as const, error: 'PDF do Creditas desativado (não bate com a proposta aprovada).' }; }
  if (r.status === 'DONE') return { ok: true as const, already: true, messageId: r.messageId };
  const fail = async (reason: string) => { await failSimulationDoc(db, { accountId: p.accountId, id: r.id, reason }); return { ok: false as const, error: reason }; };
  const inst = Array.isArray(p.data?.installments) ? p.data.installments : [];
  if (!inst.length || !p.data?.summary || !p.data?.input) return fail('Os dados da Creditas vieram incompletos. Não enviei.');
  // Conferência de sanidade: o saldo final tem que ser ~0 e a soma das amortizações ~ o primeiro saldo + a 1ª amortização.
  const last = inst[inst.length - 1];
  if (Math.abs(num(last?.outstanding?.min)) > 1) return fail(`Os dados da Creditas não fecham (saldo final ${num(last?.outstanding?.min).toFixed(2)}). Não enviei.`);
  const lead = await db.lead.findUnique({ where: { id: r.leadId }, select: { name: true } });
  let pdf: Buffer;
  try { pdf = await renderSimulationSheet(sheetFromCreditas({ clientName: lead?.name || 'Cliente', data: p.data })); } catch (e: any) { return fail(`Não consegui montar o PDF (${e?.message || 'erro'}). Não enviei.`); }
  return deliver(db, r, pdf, p.io);
}

// ── Itaú (Financiamento, portal Itaú Imóveis — Fabio 03/11): simulação do próprio portal pela proposta aprovada → modelo A&F ──────────────────
// A extensão abre o simulador ("Simulação a partir de uma proposta": nº + CPF), confere que o valor/prazo são os aprovados, clica Simular e manda o que o portal devolveu.
export interface ItauData {
  resumo: { valorImovel: number; valorFinanciado: number; prazo: number; sistema: string; taxaAnual: number; tipoImovel?: string; proposta?: string };
  parcelas: Array<{ number: number; amortization: number; interest: number; insurerMip: number; insurerDfi: number; tac: number; totalValue: number; endingBalance: number }>;
}

export function sheetFromItau(p: { clientName: string; data: ItauData; when?: Date }): SimulationSheet {
  const { resumo, parcelas } = p.data;
  const rows: SheetRow[] = parcelas.map((x) => ({
    n: num(x.number), amort: num(x.amortization), juros: num(x.interest), mip: num(x.insurerMip), dfi: num(x.insurerDfi), tsa: num(x.tac),
    // Parcela 0 do portal (carência, só seguros): o próprio simulador mostra MIP + DFI no total.
    parcela: num(x.number) === 0 ? num(x.insurerMip) + num(x.insurerDfi) : num(x.totalValue),
    saldo: num(x.endingBalance),
  }));
  return {
    clientName: p.clientName,
    when: p.when,
    bank: 'ITAU',
    titulo: 'Financiamento Imobiliário | Evolução das parcelas',
    summary: {
      tipoImovel: /comerc/i.test(resumo.tipoImovel || '') ? 'Comercial' : 'Residencial',
      prazoMeses: num(resumo.prazo) || rows.filter((r) => r.n > 0).length,
      sistema: /hybrid|mix/i.test(resumo.sistema || '') ? 'MIX' : 'SAC',
      valorImovel: num(resumo.valorImovel),
      valorEmprestimo: num(resumo.valorFinanciado),
      // A taxa do Itaú é anual efetiva, pré-fixada (o simulador diz "Simulação sem TR"): mensal e nominal saem dela (padrão 26/10).
      ...taxasDe({ efetivaAA: num(resumo.taxaAnual) || null }),
    },
    rows,
  };
}

export async function finishItauDoc(db: Db, p: { accountId: string; id: string; data: ItauData; io?: Io }) {
  const r = await loadOpen(db, p.accountId, p.id);
  if (r.status === 'DONE') return { ok: true as const, already: true, messageId: r.messageId };
  const fail = async (reason: string) => { await failSimulationDoc(db, { accountId: p.accountId, id: r.id, reason }); return { ok: false as const, error: reason }; };
  const parcelas = Array.isArray(p.data?.parcelas) ? p.data.parcelas : [];
  if (!parcelas.length || !p.data?.resumo) return fail('Os dados do Itaú vieram incompletos. Não enviei.');
  // Conferência: a tabela tem que fechar (saldo final ~0) e ser do valor APROVADO (a extensão confere antes; aqui é a última barreira).
  const ultima = parcelas[parcelas.length - 1];
  if (Math.abs(num(ultima?.endingBalance)) > 1) return fail(`A tabela do Itaú não fecha (saldo final ${num(ultima?.endingBalance).toFixed(2)}). Não enviei.`);
  const aprovada = await db.creditAnalysis.findFirst({ where: { leadId: r.leadId, bank: 'ITAU_FH', dryRun: false, status: { in: ['APPROVED', 'CONDITIONAL'] } }, orderBy: [{ chosen: 'desc' }, { approvedValue: 'desc' }], select: { approvedValue: true } });
  const ap = Number(aprovada?.approvedValue) || 0;
  if (ap && Math.abs(num(p.data.resumo.valorFinanciado) - ap) / ap > 0.01) return fail(`A simulação do Itaú saiu com R$ ${num(p.data.resumo.valorFinanciado).toLocaleString('pt-BR')}, mas o aprovado é R$ ${ap.toLocaleString('pt-BR')}. Não enviei.`);
  const lead = await db.lead.findUnique({ where: { id: r.leadId }, select: { name: true } });
  let pdf: Buffer;
  const folhaItau = sheetFromItau({ clientName: lead?.name || 'Cliente', data: p.data });
  try { pdf = await renderSimulationSheet(folhaItau); } catch (e: any) { return fail(`Não consegui montar o PDF (${e?.message || 'erro'}). Não enviei.`); }
  return deliver(db, r, pdf, p.io, parcelasDaTabela(folhaItau.rows, folhaItau.summary.sistema));
}

export async function listSimulationDocs(db: Db, p: { accountId: string; leadId: string }) {
  await expireStuck(db, p.accountId);
  return db.simulationDocRequest.findMany({ where: { accountId: p.accountId, leadId: p.leadId }, orderBy: { createdAt: 'desc' }, take: 10 });
}

export { brl };

/** PDF da CAIXA pronto (simulador da CAIXA → modelo A&F): entrega como os outros bancos (WhatsApp, ou guarda pro aviso/assistente). */
export async function finishCaixaDoc(db: Db, p: { accountId: string; id: string; pdf: Buffer; io?: Io }) {
  const r = await loadOpen(db, p.accountId, p.id);
  if (r.status === 'DONE' || r.status === 'FAILED') return { ok: r.status === 'DONE' };
  return deliver(db, r, p.pdf, p.io);
}
