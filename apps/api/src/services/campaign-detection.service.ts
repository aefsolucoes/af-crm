import { PrismaClient } from '@prisma/client';
import { prisma } from '../lib/prisma';

/**
 * Roteamento automático de lead vindo de ficha de campanha (o site da A&F
 * manda uma mensagem de WhatsApp formatada com "Campo: valor" quando alguém
 * preenche uma proposta). Detecta o tipo de campanha pela frase de abertura,
 * lê os campos da ficha e devolve pra onde o lead deve nascer — em vez da
 * Caixa de Entrada genérica.
 *
 * SÓ atua na criação de um lead NOVO (1ª mensagem de um contato) — nunca em
 * conversa já existente, pra não mover ninguém sem querer no meio do
 * atendimento.
 *
 * Cadastro de novas campanhas: adicionar um item em CAMPAIGN_SIGNATURES, com
 * o mapa de campos DESSA campanha (o mesmo rótulo "Prazo" significa coisas
 * diferentes em fichas diferentes — Home Equity guarda texto solto
 * (prazo_financ), Consórcio guarda só o número de meses (prazo_consorcio) —
 * por isso o mapa é por campanha, não global).
 */

function stripAccents(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}
function norm(s: string): string {
  return stripAccents(s).toLowerCase().trim();
}

type FieldKind = 'text' | 'number' | 'date';
type FieldMap = Record<string, { key: string; kind: FieldKind }>;

interface CampaignSignature {
  /** Nome só para log/depuração. */
  label: string;
  /** Substring (já normalizada) que precisa aparecer na mensagem pra classificar. */
  marker: string;
  /** Nome EXATO do Department (mesma string usada em funil-.../page.tsx). */
  departmentName: string;
  /** Substring (normalizada) que precisa aparecer no NOME do estágio-alvo. */
  stageMarker: string;
  /** Rótulo da ficha (normalizado) -> key do FieldDefinition (prisma/seed.ts).
   *  Match é EXATO no rótulo inteiro depois de normalizar — de propósito:
   *  "nome" não pode casar com "nome da mãe" por conter a palavra. */
  fields: FieldMap;
}

const HOME_EQUITY_FIELDS: FieldMap = {
  'nome': { key: 'participante_1', kind: 'text' },
  'cpf': { key: 'cpf_1', kind: 'text' },
  'nascimento': { key: 'nascimento_1', kind: 'date' },
  'e-mail': { key: 'email_1', kind: 'text' },
  'email': { key: 'email_1', kind: 'text' },
  'celular': { key: 'telefone_1', kind: 'text' },
  'renda bruta': { key: 'renda_1', kind: 'number' },
  'perfil de renda': { key: 'vinculo_1', kind: 'text' },
  // seção "SIMULAÇÃO — CRÉDITO COM GARANTIA"
  'imovel': { key: 'valor_imovel', kind: 'number' },
  'credito': { key: 'valor_credito', kind: 'number' },
  'prazo': { key: 'prazo_financ', kind: 'text' }, // TEXT: guarda "60 meses" como veio
  '1ª parcela estimada': { key: 'primeira_parcela', kind: 'number' },
  // Imóvel com financiamento (Fabio 15/10): o cliente pega o crédito pra quitar o saldo + o TROCO que sobra pra ele. Valor do crédito = saldo devedor + troco (parseFicha soma).
  'valor que falta para quitacao': { key: 'saldo_devedor', kind: 'number' },
  'troco': { key: 'troco', kind: 'number' },
  'troco desejado': { key: 'troco', kind: 'number' },
  'valor do troco': { key: 'troco', kind: 'number' },
  // Proposta do site no formato "CPF 2º / Nascimento 2º / Celular 2º / Renda bruta 2º" (Maria Selmi 15/10: sem isso o card ficava sem 2º participante e Inter/Creditas barravam "casado sem cônjuge").
  'cpf 2º': { key: 'cpf_2', kind: 'text' }, 'cpf 2o': { key: 'cpf_2', kind: 'text' },
  'nascimento 2º': { key: 'nascimento_2', kind: 'date' }, 'nascimento 2o': { key: 'nascimento_2', kind: 'date' },
  'celular 2º': { key: 'telefone_2', kind: 'text' }, 'celular 2o': { key: 'telefone_2', kind: 'text' },
  'renda bruta 2º': { key: 'renda_2', kind: 'number' }, 'renda bruta 2o': { key: 'renda_2', kind: 'number' },
  'quanto voce quer receber': { key: 'troco', kind: 'number' },
  // Formulário do site (15/10): "Troco na conta do cliente (crédito − saldo)" — o prefixo "troco" é tratado em parseFicha. "Crédito desejado" já é o crédito TOTAL (inclui a quitação).
  'certidao de onus/matricula': { key: 'possui_certidao', kind: 'text' }, // "O imóvel possui certidão de ônus/matrícula?" (Sim / Não / Sim, possui / Não possui / Não sei)
};

// Ficha real (2026-09-25): "Imóvel: Residencial — R$ 500.000,00 (UF: DF)",
// "Entrada: R$ 100.000,00 | Prazo: 30 anos | SAC". Valor do crédito não vem
// na ficha (não calcula imóvel - entrada: regra é não inventar dado).
const HABITACAO_FIELDS: FieldMap = {
  'nome': { key: 'participante_1', kind: 'text' },
  'cpf': { key: 'cpf_1', kind: 'text' },
  'nascimento': { key: 'nascimento_1', kind: 'date' },
  'e-mail': { key: 'email_1', kind: 'text' },
  'email': { key: 'email_1', kind: 'text' },
  'celular': { key: 'telefone_1', kind: 'text' },
  'renda bruta': { key: 'renda_1', kind: 'number' },
  'perfil de renda': { key: 'vinculo_1', kind: 'text' },
  'imovel': { key: 'valor_imovel', kind: 'number' },
  'entrada': { key: 'valor_entrada', kind: 'number' },
  'prazo': { key: 'prazo_financ', kind: 'text' },
};

// Formulário da PROPOSTA MANUAL (links /proposta-manual e
// /proposta-manual-home-equity que a IA manda) — cabeçalho e rótulos
// diferentes da proposta do simulador ("📋 Proposta manual — ...", "Cliente:",
// "Valor do imóvel (garantia):"...). Não era reconhecido: 12 propostas desde
// 11/09 ficaram sem mover o card sozinho (Elisete 29/09).
const HOME_EQUITY_MANUAL_FIELDS: FieldMap = {
  ...HOME_EQUITY_FIELDS,
  'cliente': { key: 'participante_1', kind: 'text' },
  'valor do imovel (garantia)': { key: 'valor_imovel', kind: 'number' },
  'credito desejado': { key: 'valor_credito', kind: 'number' },
};
const HABITACAO_MANUAL_FIELDS: FieldMap = {
  ...HABITACAO_FIELDS,
  'cliente': { key: 'participante_1', kind: 'text' },
  'valor de compra e venda': { key: 'valor_imovel', kind: 'number' },
  'valor de entrada': { key: 'valor_entrada', kind: 'number' },
  'valor financiado': { key: 'valor_credito', kind: 'number' },
};

const CONSORCIO_FIELDS: FieldMap = {
  'nome': { key: 'participante_1', kind: 'text' },
  'cpf': { key: 'cpf_1', kind: 'text' },
  'renda bruta mensal': { key: 'renda_1', kind: 'number' },
  'credito desejado': { key: 'credito_consorcio', kind: 'number' },
  'prazo': { key: 'prazo_consorcio', kind: 'number' }, // NUMBER aqui: só "120", sem "meses"
  'parcela ate a contemplacao': { key: 'parcela_consorcio', kind: 'number' },
  // "Endereço" e "Parcela após a contemplação" ficam de fora: não existe campo
  // pra endereço completo nem pra 2ª parcela no card — regra é não inventar
  // campo que não existe.
};

const CAMPAIGN_SIGNATURES: CampaignSignature[] = [
  {
    label: 'Home Equity — Proposta manual',
    marker: 'proposta manual — credito com garantia de imovel',
    departmentName: 'Home Equity',
    stageMarker: 'pre-analise',
    fields: HOME_EQUITY_MANUAL_FIELDS,
  },
  {
    label: 'Financiamento Habitacional — Proposta manual',
    marker: 'proposta manual — financiamento habitacional',
    departmentName: 'Financiamento Habitacional',
    stageMarker: 'pre-analise',
    fields: HABITACAO_MANUAL_FIELDS,
  },
  {
    label: 'Home Equity — Crédito com Garantia de Imóvel',
    marker: 'proposta de credito com garantia de imovel',
    departmentName: 'Home Equity',
    // Esse marker SÓ bate quando o cliente já preencheu a proposta completa
    // (CPF, renda, valores etc. — ver HOME_EQUITY_FIELDS) — já tem o que
    // precisa pra pré-análise, não faz sentido nascer em Prospecção pra
    // alguém ter que mover na mão depois. "prospec" era o valor antigo.
    stageMarker: 'pre-analise', // casa "Pré-Análise", "Pré-Analise" etc. (norm() tira acento)
    fields: HOME_EQUITY_FIELDS,
  },
  {
    label: 'Consórcio',
    marker: 'tenho interesse no consorcio', // casa qualquer produto: "Consórcio Volkswagen", "Consórcio de Imóvel" etc.
    departmentName: 'Consórcio',
    // Continua em "prospec": o funil de Consórcio ainda não tem um estágio
    // de Pré-Análise (só "Prospecção") — mudar aqui sem esse estágio existir
    // faria o roteamento inteiro falhar (cai no fallback genérico, perdendo
    // o setor certo). Trocar pra 'pre-analise' quando o estágio for criado.
    stageMarker: 'prospec',
    fields: CONSORCIO_FIELDS,
  },
  {
    label: 'Financiamento Habitacional',
    marker: 'proposta de financiamento habitacional',
    // Nome do Department padrão da conta (department.service.ts,
    // DEFAULT_DEPARTMENTS) — mesma string usada em funil-habitacao/page.tsx.
    // Diferente de Home Equity, esse setor já existe por padrão em toda conta.
    departmentName: 'Financiamento Habitacional',
    // Mesmo raciocínio do Home Equity acima — ficha completa já veio.
    stageMarker: 'pre-analise',
    fields: HABITACAO_FIELDS,
  },
];

const SKIP_VALUES = new Set(['—', '-', '', 'nao informada', 'nao informado']);

/** "R$ 100 mil" / "R$ 1.508,38" / "120 meses" / "50000" -> "100000" /
 *  "1508.38" / "120" / "50000" (número puro, sem separador de milhar —
 *  convenção dos campos NUMBER, ver lead-sidebar.tsx normalizeForSave). */
export function parseMoneyOrNumber(raw: string): string | null {
  let s = raw.trim().toLowerCase();
  const isMil = /\bmil\b/.test(s);
  // "R$ 1,10 mi" / "1,5 milhão" — o formulário do site abrevia milhões assim
  // e isso virava 1.1 no card (achado real 2026-09-25).
  const isMilhao = /\b(mi|milh[aã]o|milh[oõ]es)\b/.test(s);
  s = s.replace(/r\$/g, '').replace(/\bmil\b/g, '').replace(/[^\d.,]/g, '').trim();
  if (!s) return null;
  let n: number;
  if (s.includes(',') && s.includes('.')) n = parseFloat(s.replace(/\./g, '').replace(',', '.'));
  else if (s.includes(',')) n = parseFloat(s.replace(',', '.'));
  else n = parseFloat(s);
  if (!Number.isFinite(n)) return null;
  if (isMil) n *= 1000;
  else if (isMilhao) n *= 1_000_000;
  return String(Math.round(n * 100) / 100);
}

/** Lê "Campo: valor" (pode ter mais de um por linha, separado por " | ") e
 *  devolve só os campos que ESSA campanha reconhece. Ignora cabeçalho de
 *  seção (emoji, sem dois-pontos) e placeholder ("—", "não informada"). */
function parseFicha(text: string, fieldMap: FieldMap): Record<string, string> {
  const out: Record<string, string> = {};
  // Seção "2º PARTICIPANTE" repete os rótulos (Nome, CPF, Renda bruta...):
  // dentro dela os campos "_1" viram "_2" — antes sobrescreviam os dados do
  // participante 1. Qualquer outro cabeçalho de seção (*...* sem ":") sai dela.
  let secondParticipant = false;
  let compoeRenda2 = false;
  for (const rawLine of text.split('\n')) {
    const lineNorm = norm(rawLine.replace(/[*_~`]/g, ''));
    if (/(2[oº°]|segundo)\s*participante|2[oº°]\s*proponente/.test(lineNorm)) {
      secondParticipant = true;
      const nome2 = rawLine.includes(':') ? rawLine.slice(rawLine.indexOf(':') + 1).replace(/[*_~`]/g, '').trim() : ''; // "2º Participante: NOME"
      if (nome2 && !SKIP_VALUES.has(norm(nome2)) && !nome2.includes('|')) out.participante_2 = nome2;
      continue;
    }
    if (rawLine.includes('*') && !rawLine.includes(':')) secondParticipant = false;
    for (const part of rawLine.split('|')) {
      const idx = part.indexOf(':');
      if (idx < 1) continue;
      const label = norm(part.slice(0, idx).replace(/[*_~`]/g, ''));
      const value = part.slice(idx + 1).replace(/[*_~`]/g, '').trim();
      if (!label || !value) continue;
      if (SKIP_VALUES.has(norm(value))) continue;
      if (label.startsWith('compoe renda') && (secondParticipant || /2[oº°]/.test(label))) compoeRenda2 = norm(value).startsWith('sim');
      const field = fieldMap[label] || (label.startsWith('troco') ? fieldMap['troco'] : undefined);
      if (!field) continue;
      const key = secondParticipant && field.key.endsWith('_1') ? field.key.replace(/_1$/, '_2') : field.key;
      if (secondParticipant && key === field.key && !field.key.endsWith('_2')) continue; // campo sem versão _2 (ex.: valor do imóvel) não vem dessa seção
      if (key.startsWith('prazo') && !/\d/.test(value)) continue; // "Prazo:  anos" (em branco no site)
      const parsed = field.kind === 'number' ? parseMoneyOrNumber(value) : value;
      if (parsed !== null && parsed !== '') out[key] = parsed;
    }
  }
  // Saldo devedor + troco sem a linha "Crédito desejado" (formulário antigo): o crédito é a soma. Com ela, o site já manda o crédito TOTAL (= saldo + troco) e vale o que o cliente escolheu.
  const saldo = Number(out.saldo_devedor), troco = Number(out.troco);
  if (saldo > 0 && troco > 0 && !out.valor_credito) out.valor_credito = String(Math.round((saldo + troco) * 100) / 100);
  return dividirRendaConjunta(out, compoeRenda2);
}

/** 2º participante que COMPÕE RENDA com a renda dele zerada ou em branco (Fabio 15/12, Adriano: R$ 50 mil no 1º e "Renda bruta: 0,00" no 2º — "só é dividir
 *  para 2, não precisa perguntar"): a renda informada é dos dois, metade pra cada. Vale pra proposta pelo WhatsApp e pelo e-mail do site. */
export function dividirRendaConjunta(f: Record<string, string>, compoeRenda2: boolean): Record<string, string> {
  const r1 = Number(f.renda_1), r2 = Number(f.renda_2 || 0);
  if (compoeRenda2 && r1 > 0 && !(r2 > 0) && (f.participante_2 || f.cpf_2)) {
    const metade = String(Math.round(r1 * 50) / 100);
    f.renda_1 = metade;
    f.renda_2 = metade;
  }
  return f;
}

/** Formulário de proposta COMPLETO do site (marca da campanha + CPF) —
 *  usado pra preencher o card também quando o cliente já tinha conversa
 *  aberta (detectCampaignRoute só age na criação de um lead novo). */
export function parseProposalForm(text: string): { label: string; fields: Record<string, string> } | null {
  if (!text || !/cpf\s*:/i.test(text)) return null;
  const normalized = norm(text);
  const sig = CAMPAIGN_SIGNATURES.find((s) => normalized.includes(s.marker));
  if (!sig || !Object.keys(sig.fields).length) return null;
  const fields = parseFicha(text, sig.fields);
  return Object.keys(fields).length ? { label: sig.label, fields } : null;
}

/** Proposta preenchida DE NOVO num card que já foi analisado, agora com OUTRO valor de crédito (Fabio 15/10, Rafaela: a proposta de R$ 180 mil nunca rodou porque o card já estava em
 *  Aguardando Documentação e o resultado de R$ 150 mil continuou valendo — "falar que foi reprovado sem nem rodar"): o resultado antigo NÃO vale pro valor novo → pede a análise de novo. */
async function rerunIfCreditChanged(accountId: string, leadId: string): Promise<void> {
  try {
    const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { name: true, customFields: true } });
    const cf = (lead?.customFields || {}) as Record<string, any>;
    const novo = Number(cf.valor_credito);
    const base = Number(cf._lastRunValue);
    if (!(novo > 0) || !(base > 0) || Math.abs(novo - base) < 1 || cf._autoPaused) return;
    const setting = await prisma.creditAutoSetting.findUnique({ where: { accountId }, select: { enabled: true } });
    if (!setting?.enabled) return;
    const { createRequests } = require('./credit-analysis.service') as typeof import('./credit-analysis.service');
    const r = await createRequests(prisma as any, { accountId, leadIds: [leadId], banks: ['INTER', 'CREDITAS', 'CREDIMORAR'], dryRun: false, kind: 'RUN', force: true, alignApproval: true });
    const brl = (v: number) => `R$ ${v.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`;
    await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `🔁 O cliente preencheu a proposta de novo com OUTRO valor de crédito (${brl(base)} → ${brl(novo)}): o resultado antigo não vale pro valor novo. ${r.created ? `Análise pedida de novo (${r.created} banco${r.created > 1 ? 's' : ''}).` : 'Já havia análise em andamento.'}` } }).catch(() => {});
  } catch (e: any) { console.error('[Proposta nova] não consegui refazer a análise:', e?.message); }
}

/** Formulário completo chegou num lead que JÁ existe: leva o card pra
 *  Pré-Análise do setor do formulário, venha de onde vier — Prospecção,
 *  Follow Up, Remarketing, Venda Futura, Perdidos, Caixa de Entrada ou outro
 *  setor (Fabio 06/10: "independente do funil que esteja"). Só não mexe em
 *  quem já está na Pré-Análise ou adiante no processo (Aprovado, Aguardando
 *  Documentação, Fechado, Em contratação, Concluído) — voltar esses apagaria
 *  o andamento; aí só deixa uma nota no card. Card Perdido reabre sozinho
 *  (e sai do arquivo), esteja onde estiver, com uma nota própria avisando
 *  (Fabio 07/10).
 *  Consórcio (sem Pré-Análise) continua com a regra antiga: só avança dentro
 *  do próprio setor, quem está antes da Prospecção. */
export async function advanceLeadOnProposalForm(accountId: string, leadId: string, text: string): Promise<{ stageId: string; stageName: string } | null> {
  if (!text || !/cpf\s*:/i.test(text)) return null;
  const sig = CAMPAIGN_SIGNATURES.find((s) => norm(text).includes(s.marker));
  if (!sig) return null;

  const lead = await prisma.lead.findUnique({
    where: { id: leadId },
    include: { stage: true, pipeline: { include: { department: true, stages: { orderBy: { order: 'asc' } } } } },
  });
  if (!lead) return null;

  const { updateLeadStage } = require('./lead.service') as typeof import('./lead.service');

  if (sig.stageMarker !== 'pre-analise') {
    if (!lead.pipeline.department) {
      const route = await detectCampaignRoute(accountId, text);
      if (!route) return null;
      const moved = await updateLeadStage(lead.id, accountId, route.stageId);
      return { stageId: route.stageId, stageName: moved.stage.name };
    }
    if (norm(lead.pipeline.department.name) !== norm(sig.departmentName)) return null;
    const target = lead.pipeline.stages.find((st) => norm(st.name).includes(sig.stageMarker) && !/aprovad/.test(norm(st.name)));
    if (!target || lead.stage.order >= target.order) return null;
    await updateLeadStage(lead.id, accountId, target.id);
    return { stageId: target.id, stageName: target.name };
  }

  const stageNorm = norm(lead.stage.name);
  const eraPerdido = lead.status === 'LOST';
  // Perdido antigo que ficou parado num estágio adiante (antes de existir o
  // funil Perdidos) também volta: ele não está andando, está perdido.
  const adiante = !eraPerdido && (/pre-analise|pre analise|aprovad|aguardando|fechad/.test(stageNorm) || /contrata|conclu/.test(norm(lead.pipeline.name)));
  if (adiante) {
    await rerunIfCreditChanged(accountId, lead.id);
    if (!/pre-analise|pre analise/.test(stageNorm) || /aprovad/.test(stageNorm)) {
      await prisma.note.create({
        data: { leadId: lead.id, type: 'COMMENT', content: `📋 O cliente preencheu de novo a proposta (${sig.label}), mas o card ficou onde está — já está em "${lead.pipeline.name} → ${lead.stage.name}", adiante da Pré-Análise.` },
      }).catch(() => {});
      // E o cliente fica sabendo em que etapa está: o CRM lê a conversa e avisa, com a IA ligada ou não (Fabio 08/11, proposta-adiante.service).
      await (require('./proposta-adiante.service') as typeof import('./proposta-adiante.service')).marcarPropostaAdiante(lead.id).catch((e: any) => console.error('[Proposta adiante] marca:', e?.message));
    }
    return null;
  }

  // Cliente REPROVADO há pouco que voltou a preencher a proposta (Fabio 19/10): a IA confere ANTES de dar andamento — se nada mudou que possa alterar o resultado (crédito maior não adianta),
  // o card NÃO sai de onde está, ninguém confirma "recebi sua proposta" e os bancos não rodam; a equipe é avisada.
  const reentrada = await (require('./reentry.service') as typeof import('./reentry.service')).reentryGate(accountId, lead.id, { text }).catch((e: any) => { console.error('[Reentrada]', e?.message); return { hold: false }; });
  if (reentrada.hold) return null;

  const route = await detectCampaignRoute(accountId, text);
  if (!route || (route.stageId === lead.stageId && !eraPerdido)) return null;
  const target = await prisma.stage.findUnique({ where: { id: route.stageId }, include: { pipeline: { select: { name: true } } } });
  if (!target) return null;
  const mesmoFunil = target.pipelineId === lead.pipelineId;
  const notes: { type: 'STAGE_CHANGE' | 'DATA_EDIT'; content: string }[] = [];
  if (target.id !== lead.stageId) {
    notes.push({
      type: 'STAGE_CHANGE',
      content: mesmoFunil
        ? `Estágio: "${lead.stage.name}" → "${target.name}" — por Formulário do site (proposta preenchida)`
        : `Movido do funil "${lead.pipeline.name}" para "${target.pipeline.name}" (${target.name}) por Formulário do site — proposta preenchida`,
    });
  }
  if (eraPerdido) {
    const desde = /perdid/.test(norm(lead.pipeline.name)) && lead.stageEnteredAt
      ? ` desde ${lead.stageEnteredAt.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })}` : '';
    notes.push({
      type: 'DATA_EDIT',
      content: `🔓 Card reaberto automaticamente: o cliente preencheu a proposta e o card foi pra "${target.name}". Estava Perdido${desde}${lead.lostReason ? ` (motivo: ${lead.lostReason})` : ''}${lead.archived ? ' e arquivado' : ''}. Status alterado para "Aberto".`,
    });
  }
  await prisma.lead.update({
    where: { id: lead.id },
    data: {
      stageId: target.id,
      pipelineId: target.pipelineId,
      ...(eraPerdido ? { status: 'OPEN' as const, archived: false } : {}),
      notes: { create: notes },
    },
  });
  if (eraPerdido) await rerunIfCreditChanged(accountId, lead.id); // reabriu com valor diferente do que foi analisado: analisa de novo
  return { stageId: target.id, stageName: target.name };
}

export interface CampaignRoute {
  signature: string;
  pipelineId: string;
  stageId: string;
  fields: Record<string, string>;
}

/** Se `text` bater com uma campanha conhecida E existir um estágio
 *  correspondente na conta, devolve pra onde o lead deve nascer + os campos
 *  já lidos da ficha. Sem match (campanha não reconhecida, ou setor/estágio
 *  não existe nessa conta) devolve null — quem chama cai no roteamento
 *  normal, sem quebrar nada. */
export async function detectCampaignRoute(accountId: string, text: string): Promise<CampaignRoute | null> {
  if (!text) return null;
  const normalized = norm(text);
  const sig = CAMPAIGN_SIGNATURES.find((s) => normalized.includes(s.marker));
  if (!sig) return null;

  const dept = await prisma.department.findFirst({
    where: { accountId, name: { equals: sig.departmentName, mode: 'insensitive' } },
    select: { id: true },
  });
  if (!dept) {
    console.warn(`[Campanha] "${sig.label}" detectada, mas o setor "${sig.departmentName}" não existe nesta conta.`);
    return null;
  }

  const pipelines = await prisma.pipeline.findMany({
    where: { accountId, departmentId: dept.id },
    include: { stages: { orderBy: { order: 'asc' } } },
  });
  for (const p of pipelines) {
    const stage = p.stages.find((st) => norm(st.name).includes(sig.stageMarker));
    if (stage) {
      return { signature: sig.label, pipelineId: p.id, stageId: stage.id, fields: parseFicha(text, sig.fields) };
    }
  }
  console.warn(`[Campanha] "${sig.label}" detectada, mas nenhum funil do setor "${sig.departmentName}" tem estágio com "${sig.stageMarker}" no nome.`);
  return null;
}
