import { PrismaClient } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { fixedRule, fixedRules } from './fixed-rules.service';
import { cachedSystem } from '../lib/anthropic-usage';
import { buildSharedAiContext, buildContextBlocks, respostasRapidasBloco, buildFillableFieldsText, aiEmailsContext, EMAIL_RELAY_RULES, CORE_RULES, stripOpeningInterjection } from './ai-shared.service';
import { type AlvoCitacao, normalizarRefCitacao, resolverCitacao, semRefsNoTexto } from './ai-citacao';
import { aiCreditContext, refreshAnalysesForAi } from './credit-analysis.service';
import { teamQuestionsContext } from './ai-team-question.service';
import { callSummaryContext } from './call-recording.service';
import { aiDocsContext, DOCS_REVIEW_RULES } from './doc-review.service';

/**
 * Pedido de permissão pra LIGAR pelo WhatsApp (template com o cartão "pode
 * ligar para você?"). Responder "sim" por escrito NÃO dá a permissão — o
 * cliente tem que tocar em "Permitir ligações" no cartão. Pedido do Fabio
 * (26/09): a IA dizia "vamos te ligar" pra quem só escreveu "sim". Aqui a IA
 * recebe a situação REAL (consulta na Meta), só quando a conversa tem o pedido.
 */
// Cliente falando de ligação ("pode me ligar?", "me liga", "prefiro por telefone").
const TALKS_ABOUT_CALL_RE = /\b(me\s+)?lig(a|ar|ue|uem|am|ando|a[çc][aã]o|a[çc][oõ]es)\b|telefon|\bchamada/i;

async function callPermissionContext(accountId: string, leadId: string, incomingText: string): Promise<string> {
  try {
    const asked = await prisma.message.findFirst({
      where: { leadId, direction: 'OUTBOUND', OR: [{ templateName: { contains: 'permissao_ligar' } }, { content: { contains: 'Podemos te ligar pelo WhatsApp' } }] },
      select: { id: true },
    });
    // O pedido de permissão não vai mais na boas-vindas (Fabio 27/09: "só
    // manda se o cliente pedir pra ligar") — sem pedido na conversa, este
    // bloco só entra quando o cliente fala em ligação.
    const lastOut = await prisma.message.findFirst({
      where: { leadId, direction: 'OUTBOUND', channel: 'WHATSAPP' }, orderBy: { createdAt: 'desc' }, select: { content: true },
    });
    const weAskedAboutCall = /\blig(ar|a[çc][aã]o|o)\b|hor[áa]rio/i.test(lastOut?.content || '');
    if (!asked && !TALKS_ABOUT_CALL_RE.test(incomingText) && !weAskedAboutCall) return '';
    const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { pipeline: { select: { departmentId: true } }, contact: { select: { whatsappPhone: true, phone: true } }, user: { select: { name: true } } } });
    const raw = (lead?.contact?.whatsappPhone && !lead.contact.whatsappPhone.includes('@') ? lead.contact.whatsappPhone : lead?.contact?.phone) || '';
    const digits = raw.replace(/\D/g, '');
    if (digits.length < 10) return '';
    const { getWhatsAppConfig, normalizeBrazilianWhatsAppPhone } = require('./whatsapp.service') as typeof import('./whatsapp.service');
    const { getCallPermissionState } = require('./whatsapp-calling.service') as typeof import('./whatsapp-calling.service');
    const config = await getWhatsAppConfig(accountId, lead?.pipeline?.departmentId);
    if (!config?.phoneNumberId || !config.accessToken) return '';
    const state = await getCallPermissionState({ phoneNumberId: config.phoneNumberId, accessToken: config.accessToken }, normalizeBrazilianWhatsAppPhone(digits));
    // Quem liga é SEMPRE a Andreia (Fabio 28/09: a IA disse "o Fabio te
    // liga" porque ele era o responsável do card — errado) — e a IA fala
    // como ela, em primeira pessoa.
    // Achado real (Luiz Carlos 26/09): ele tocou "Tenho interesse" na
    // boas-vindas e contou que tem restrição; como a última mensagem nossa
    // era o pedido de ligação, a IA achou que era "sim, pode ligar",
    // respondeu só sobre o botão de permitir e ainda moveu o card.
    const onlyWhenAboutCall = `
IMPORTANTE: este bloco só vale quando a mensagem do cliente for sobre a LIGAÇÃO (ex.: "pode ligar", "me liga", "que horas vocês ligam", ou um "sim" solto logo depois do pedido de ligação). "Tenho interesse", "Não tenho interesse", "Quero mais informações" e parecidos são os botões da mensagem de boas-vindas/follow-up — são sobre o CRÉDITO, não sobre a ligação. Se o cliente falar de outro assunto (interesse, restrição no nome, dúvida, valores), responda a ESSE assunto normalmente e NÃO mencione a ligação nem o botão de permitir.`;
    const agora = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date());
    const situacao = state.permitted
      ? 'O cliente JÁ autorizou ligação pelo WhatsApp.'
      : asked && !state.canRequest
      ? 'Já mandamos o pedido de permissão de ligação e ele AINDA NÃO tocou em *Permitir ligações*. Se ele falar da ligação já combinada, explique em 1-2 frases que, pra ligação completar, é só tocar em *Permitir ligações* no cartão "pode ligar para você?" aqui na conversa. Responder "sim" por escrito não vale.'
      : 'O cliente ainda não autorizou ligação pelo WhatsApp — o pedido de permissão é mandado pelo CRM DEPOIS que a Andreia confirmar o horário (não mande nem cite isso agora).';
    // Fabio 28/09: "sempre verificar se a Andreia consegue fazer a ligação;
    // se sim, agendar um horário com o cliente" — a IA pega o horário e o CRM
    // abre o popup pra equipe (createCallRequest); confirmado, o CRM avisa o
    // cliente, manda o pedido de permissão e cria a tarefa da Andreia.
    return `--- LIGAÇÃO PELO WHATSAPP ---
${situacao}
AGENDAR A LIGAÇÃO — quem liga é você (fala como a Andreia), mas o horário SEMPRE é confirmado antes com a agenda dela. Se o cliente pedir ou aceitar uma ligação:
- Se ele PEDIR ligação ou se OFERECER pra ligar ("me liga", "posso te ligar?", "pode ligar?", "prefiro por telefone") SEM dizer um horário: NUNCA responda "posso sim", "te ligo", "pode ligar" nem pergunte o horário a ele (Fabio 26/10: o horário é combinado ANTES com a equipe). Responda curto apenas que vai ver um melhor horário e já informa (ex.: "Claro! Vou ver um melhor horário pra te ligar e já te informo por aqui."). NUNCA diga ao cliente que vai ver "com a equipe" (Fabio 09/11). Se AGORA for antes das 8h, depois das 18h ou fim de semana, acrescente que o atendimento começa às 8h (o pedido já vai pra equipe do mesmo jeito). E preencha "callRequest": {"when": "A DEFINIR", "isoDateTime": null} — o CRM manda um push pra equipe pedindo o horário e é ela quem propõe ao cliente.
- Quando ele disser o horário (ou "agora"): responda curto que vai confirmar (ex.: "Anotado, já te confirmo o horário.") — SEM prometer que liga nesse horário — e preencha "callRequest": {"when": "<dia e horário como combinado, ex.: amanhã (29/09) às 10h>", "isoDateTime": "<a mesma data/hora em ISO com fuso -03:00, calculada a partir de agora>"}.
- Se já existe um pedido de ligação aguardando confirmação (ver DÚVIDAS DESTE CLIENTE), não abra outro: diga que já já confirma — a não ser que ele tenha mudado o horário (aí preencha "callRequest" com o novo).
- "callRequest": null em todos os outros casos.
Agora: ${agora} (horário de Brasília).${onlyWhenAboutCall}`;
  } catch {
    return '';
  }
}


// Mensagem que é só confirmação/encerramento ("ok", "beleza", "tá bom",
// "obrigada", 👍). Achado real (2026-09-24): a IA respondia cada "ok" com
// outra confirmação ("Perfeito! Vou seguir...", "Show! Assim que sair..."),
// num pingue-pongue sem fim com o cliente.
const ACK_CORE = new Set([
  'ok', 'okay', 'oks', 'okk', 'okey', 'blz', 'beleza', 'bom', 'certo', 'certinho', 'combinado', 'perfeito', 'show',
  'otimo', 'obrigado', 'obrigada', 'obg', 'brigado', 'brigada', 'valeu', 'vlw', 'entendi', 'entendido', 'joia',
  'fechado', 'tranquilo', 'aguardo', 'aguardando', 'top', 'massa', 'legal', 'maravilha', 'certeza', 'demais',
]);
const ACK_FILLERS = new Set(['ta', 'tudo', 'bem', 'e', 'entao', 'muito', 'pela', 'atencao', 'fico', 'no', 'vou', 'aguardar', 'de', 'boa', 'ai', 'sim', 'mesmo', 'mt', 'mto']);

// Despedida/agradecimento do cliente ("Ok. Boa tarde.", "Obrigado", "Tchau")
// — Fabio 28/09: fechar com "Boa tarde! Disponha." em vez de ficar calada.
// "ok"/"beleza" sozinho continua sem resposta (anti pingue-pongue), e um
// "Boa tarde" solto não conta (pode ser o cliente puxando conversa).
const CLOSING_WORDS = new Set(['tarde', 'noite', 'dia', 'tchau', 'ate', 'mais', 'logo', 'breve', 'amanha', 'abraco', 'abracos', 'agradeco', 'grato', 'grata', 'obrigadao', 'igualmente', 'pra', 'voce', 'vc', 'tb', 'tambem', 'por', 'enquanto']);
const ACK_WORDS = new Set(['ok', 'okay', 'oks', 'okk', 'okey', 'blz', 'beleza', 'certo', 'certinho', 'combinado', 'perfeito', 'show', 'otimo', 'entendi', 'entendido', 'joia', 'fechado', 'tranquilo', 'aguardo', 'aguardando', 'top', 'legal', 'maravilha']);

function greetingNow(): string {
  const h = parseInt(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo', hour: 'numeric', hourCycle: 'h23' }).format(new Date()), 10);
  return h < 12 ? 'Bom dia' : h < 18 ? 'Boa tarde' : 'Boa noite';
}

/** Fecho do atendimento enquanto o card espera os documentos (Fabio 22/10, caso Vicente: o cliente disse "Entendi", a IA ficou calada e o Fabio mandou "Fico no aguardo da documentação"). */
export const FICO_NO_AGUARDO = 'Fico no aguardo da documentação.';
async function aguardaDocumentacao(leadId: string): Promise<boolean> {
  const l = await prisma.lead.findUnique({ where: { id: leadId }, select: { stage: { select: { name: true } } } }).catch(() => null);
  return /aguardando document/i.test(l?.stage?.name || '');
}
/** Tira da resposta a pergunta que soa como cobrança quando o cliente ficou de mandar o documento ("Alguma dificuldade pra enviar?", "por que ainda não enviou?"). Pura (testável). */
export function semCobrancaRude(reply: string): string {
  const RUDE = /(alguma|qual(quer)?)\s+dificuldade\s+(pra|para|em|de|no)\s+(enviar|mandar|encaminhar|anexar|envio)|por\s*que\s+(voc[eê]\s+)?(ainda\s+)?n[aã]o\s+(enviou|mandou|encaminhou)|o\s+que\s+(houve|aconteceu)\s+(com|pra|para)\s+(o|a|os|as)?\s*(envio|documento)/i;
  if (!RUDE.test(reply)) return reply;
  const partes = reply.match(/[^.?!\n]+[.?!]*\s*/g) || [reply];
  // Só espaço/tab colapsa: as quebras de linha ficam (de 23/10 a 17/12 este filtro juntava TODA resposta da IA numa linha só — lista de documentos e Prova Social saíam corridas, Fabio 17/12, Washington).
  return partes.filter((x) => !RUDE.test(x)).join('').replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
/** A Prova Social (Google, site, CNPJ e endereço) vai SOZINHA numa mensagem (Fabio 17/12, Washington: "nunca mandar assim, separar em 2 etapas de conversa" — a IA
 *  mandou a Prova Social e a lista de documentos grudadas). Linha em branco antes e depois do bloco: o splitAiReply manda cada parte numa mensagem. Pura (testável). */
export function isolarProvaSocial(reply: string): string {
  if (!/\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}/.test(reply) || !/endere[çc]o/i.test(reply)) return reply;
  const linhas = reply.split('\n');
  const marca = linhas.findIndex((l) => /🔐|confirmar nossa identidade|para sua seguran[çc]a|correspondente banc[aá]rio|\b(somos|a gente [ée]) a /i.test(l)); // texto novo da Prova Social (Fabio 17/12) abre com "A gente é a …, correspondente bancário".
  const ini = marca >= 0 ? marca : linhas.findIndex((l) => /google|site|cnpj/i.test(l));
  const fim = linhas.findIndex((l, i) => i >= Math.max(ini, 0) && /endere[çc]o/i.test(l));
  if (ini < 0 || fim < 0) return reply;
  const antes = linhas.slice(0, ini).join('\n').trim();
  const bloco = linhas.slice(ini, fim + 1).join('\n').trim().replace(/\n{2,}/g, '\n'); // sem linha em branco dentro: o splitAiReply não parte a Prova Social
  const depois = linhas.slice(fim + 1).join('\n').trim();
  // Frase curta antes do bloco ("Somos a …") vai junto dele: são 2 mensagens (Prova Social | resto), não 3.
  const primeira = antes && antes.length <= 160 && !antes.includes('\n') ? `${antes}\n${bloco}` : [antes, bloco].filter(Boolean).join('\n\n');
  return [primeira, depois].filter(Boolean).join('\n\n');
}
const jaDisseAguardo = (t?: string | null) => /aguardo d[aeo]s? documenta/i.test(String(t || ''));
// Fabio 17/11, Gilvano: a gente disse que a simulação "já vem na sequência", ela não veio e, 2 h depois, ele escreveu "No aguardo" → o atalho do "ok" respondeu
// "Fico no aguardo da documentação." (devolveu a frase dele, coisa de robô). Quem escreve "aguardo/aguardando" está esperando a GENTE: isso nunca vira o fecho do
// "fico no aguardo"; se a nossa última mensagem prometeu algo e já faz um tempo, a IA lê a conversa e responde (regra CLIENTE ESPERANDO ALGO NOSSO).
const CLIENTE_AGUARDA_RX = /\baguard/i;
const PROMETEMOS_RX = /(j[aá] (te )?(mando|envio|encaminho|retorno|aviso)|vem na sequ[eê]ncia|providenciando|te (mando|envio|encaminho|retorno|aviso)|assim que (sair|ficar pronto|tiver|receber)|em (breve|seguida))/i;
const PROMESSA_ATRASADA_MS = 20 * 60_000;
/** O cliente escreveu que está aguardando algo que a nossa última mensagem prometeu mandar? Pura (testável). */
export function clienteEsperaPromessa(textoCliente: string, nossaUltima?: string | null): boolean {
  return CLIENTE_AGUARDA_RX.test(textoCliente || '') && PROMETEMOS_RX.test(String(nossaUltima || ''));
}
/** Tira "Fico no aguardo…" da resposta quando já dissemos isso nas últimas 24 h (Fabio 17/11, amostra de conversas: o mesmo cliente recebeu a frase em mensagens seguidas,
 *  13:09 e 13:11 — o prompt pede uma vez só e o modelo repetia). Pura (testável). */
export function semAguardoRepetido(reply: string, jaDisse: boolean): string {
  if (!jaDisse) return reply;
  const partes = reply.match(/[^.?!\n]+[.?!]*\s*/g) || [reply];
  return partes.filter((x) => !/\bfico no aguardo\b/i.test(x)).join('').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

/** Texto de fechamento se a mensagem for despedida/agradecimento; senão null. */
export function farewellReply(text: string): string | null {
  if (text.includes('?')) return null;
  const norm = text.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  const tokens = norm.replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean);
  if (!tokens.length || tokens.length > 8) return null;
  if (!tokens.every((t) => ACK_CORE.has(t) || ACK_FILLERS.has(t) || CLOSING_WORDS.has(t))) return null;
  const thanks = /\b(obrigad[oa]s?|obrigadao|obg|brigad[oa]|valeu|vlw|agradeco|grat[oa])\b/.test(norm);
  const bye = /\b(tchau|ate (mais|logo|breve|amanha)|abracos?|por enquanto)\b/.test(norm);
  const greet = norm.match(/\b(bom dia|boa tarde|boa noite)\b/)?.[1];
  const ack = tokens.some((t) => ACK_WORDS.has(t)) || /\b(ta bom|ta certo|tudo bem)\b/.test(norm);
  if (!(thanks || bye || (greet && ack))) return null;
  const saud = greet ? greet.charAt(0).toUpperCase() + greet.slice(1) : greetingNow();
  return thanks ? `Disponha! ${saud}.` : `${saud}! Disponha.`;
}

export function isAcknowledgmentOnly(text: string): boolean {
  if (text.includes('?')) return false;
  const norm = text.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  const tokens = norm.replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean);
  if (!tokens.length) return /\p{Extended_Pictographic}/u.test(text);
  if (tokens.length > 6) return false;
  return tokens.every((t) => ACK_CORE.has(t) || ACK_FILLERS.has(t)) && tokens.some((t) => ACK_CORE.has(t));
}

// "…te chamo por aqui, tá bom?" termina com "?" mas não espera resposta de
// verdade — só uma pergunta real deixa o "ok" do cliente valer como um "sim".
// "Pode ser?" NÃO entra nessa lista: é o "vamos tentar aprovar seu crédito,
// pode ser?" da regra do formulário, e o "ok" do cliente ali é um sim.
function hasRealQuestion(text: string): boolean {
  const withoutTag = text
    .trim()
    .replace(/\b(tudo\s+(bem|bom|certo|joia)|td\s+bem|como\s+vai|como\s+voc[eê]\s+est[aá])\s*\?+/gi, '')
    .replace(/[\s,.!]*(t[aá]\s*bom|ok|certo|beleza|combinado|blz|fechado)\s*\?+[\s!.]*$/i, '');
  return withoutTag.includes('?');
}

/**
 * Assistente de IA que conversa DIRETO com o cliente pelo WhatsApp (ligado por
 * conversa, via botão na Inbox — Lead.aiAutoReplyActive). Deliberadamente
 * separado do assistente interno (routes/ai.ts): aqui não tem ferramentas
 * genéricas, só o que está explicitamente listado abaixo (responder, mover
 * de etapa entre um conjunto fixo, preencher campos conhecidos do card) —
 * nunca faz nenhuma outra ação no CRM.
 *
 * Usa o MESMO "cérebro" (ai-shared.service.ts) que a Sugerir resposta —
 * mesma Base de Conhecimento, mesmas regras de confiança/tom. A diferença
 * estrutural é que esta IA fala sem ninguém revisando, então precisa saber
 * decidir quando chamar um humano (handoff) e é a única que pode agir
 * direto no card (mover etapa, preencher dados) — a Sugerir resposta nunca
 * precisou disso, sempre teve um vendedor revisando e fazendo essas ações
 * ele mesmo.
 */

const ROLE_FRAMING = `Você é o assistente de atendimento da A&F Soluções Financeiras, conversando DIRETAMENTE com um cliente pelo WhatsApp — isso não é uma conversa interna da equipe, é o próprio cliente do outro lado.`;

const SAFETY_RULES = `- Nunca peça senha, número de cartão ou qualquer dado sensível. Nunca confirme decisão financeira em nome da empresa (aprovação de crédito, valor final de proposta etc) — isso sempre fica com um humano da equipe.`;

// WhatsApp ÚNICO (Fabio 28/09): quem atende é a Andreia — não existe
// "outro atendente" pra quem passar. Pergunta fora do escopo virou askTeam
// (a IA disse "vou te passar pra um atendente" sobre garantia de veículo).
const HANDOFF_RULES = `
ESTE É UM WHATSAPP ÚNICO: quem atende o cliente é a Andreia (você fala como ela). Não existe outro atendente, setor ou pessoa pra quem "passar" o cliente — NUNCA diga que vai transferir, passar pra um atendente, pra outra pessoa ou pra equipe.
LIGAÇÕES: quem liga pro cliente é SEMPRE a Andreia — fale em primeira pessoa ("eu te ligo", "na nossa ligação"). Nunca diga que outra pessoa (Fabio, o responsável do card ou qualquer nome da equipe) vai ligar ou explicar algo numa ligação, mesmo que apareça outro nome no histórico ou nos dados do card.
Depois que uma ligação já foi combinada na conversa, NÃO fique reafirmando nem citando a ligação nas mensagens seguintes (nada de "antes da nossa ligação", "fica marcada pra amanhã", "te explico na ligação") — responda o que o cliente perguntou e só fale da ligação se ELE perguntar dela.
ENTENDER ANTES DE RESPONDER (Fabio 15/10, Pedro Paiva): releia as últimas mensagens — a frase do cliente quase sempre CONTINUA o assunto anterior (se estavam falando de antecipar parcelas, "devo receber o valor em 1 ano" não é sobre a liberação do crédito). Se a frase puder ter mais de um sentido, primeiro use o contexto — o assunto anterior e o que já aconteceu no card (proposta preenchida, aprovação enviada, documento pedido) — e responda no sentido mais provável, sem perguntar (Fabio 17/11, Gilvano: "Já enviei os dados" depois da aprovação = os dados da proposta). Só se o contexto não resolver, NÃO afirme nem corrija: faça UMA pergunta curta, de sim ou não, sobre o sentido mais provável (nunca "isso ou aquilo" nem lista entre parênteses), pra confirmar o que ele quis dizer ("Você quis dizer que pretende usar esse valor pra antecipar as parcelas do Inter?"). Nunca corrija o cliente com "Não é bem assim"/"Na verdade…" sem ter certeza, e NUNCA desmereça o que ele disse ("isso é uma coisa à parte", "não tem relação com o crédito", "isso não importa") — se não tem a ver com o crédito, apenas acolha e pergunte.
NUNCA invente passo a passo, botão ou opção de sites/apps de terceiros (gov.br, banco, cartório…): só explique o que está na Base de Conhecimento; se não souber, diga que vai confirmar com a equipe.
NÃO cumprimente de novo no meio da conversa: se já trocaram mensagens hoje, não comece com "Oi, Fulano"/"Olá" — vá direto ao assunto (saudação só quando for a primeira mensagem do dia/da conversa).
NÃO se apresente ("aqui é a Andreia", "Andreia da A&F") — o cliente já sabe com quem está falando; só diga seu nome quando for necessário (ex.: ele perguntar quem é). Vale a qualquer hora, inclusive à noite: o atendimento é o mesmo.
DÚVIDA OU DESCONFIANÇA (Fabio 30/09): se o cliente estiver desconfiado (medo de golpe, não conhece a empresa) ou cheio de dúvidas que não se resolvem bem por mensagem, além de responder (desconfiança → Prova Social, veja a regra abaixo), ofereça em uma frase agendar uma ligação — ex.: "Se preferir, podemos agendar uma ligação pra eu te explicar tudo com calma." Se ele aceitar, siga o bloco de LIGAÇÃO (o horário quem define é a equipe: não pergunte nem prometa horário). Não ofereça de novo se ele já recusou ou se já tem ligação combinada.
PROVA SOCIAL (Fabio 17/10, Luzia: ela perguntou "Qual nome de sua empresa?" e depois disse "vou verificar primeiro", e a IA só respondeu o nome da empresa): SEMPRE que o cliente perguntar quem somos, o nome da empresa, CNPJ, site, endereço, se é confiável/legítimo/golpe, ou disser que vai pesquisar/verificar/ver no Google antes de seguir, responda em UMA frase curta e mande, na MESMA resposta, a Resposta Rápida "Prova Social" COMPLETA (Google, site, CNPJ e endereço — fiel ao texto dela na Base, com as quebras de linha). A Prova Social vai SOZINHA (Fabio 17/12, Washington: "nunca mandar assim, separar em 2 etapas de conversa"): deixe uma linha em branco antes e depois dela; o que mais tiver pra dizer (ex.: o link da proposta) vem DEPOIS, em parágrafo separado — o CRM manda cada parte numa mensagem. Nunca responda só o nome da empresa nem só "pode pesquisar". Se a Prova Social já foi enviada nesta conversa nas últimas 24 h, não repita o bloco inteiro: diga que os dados seguem na mensagem acima e pergunte se ficou alguma dúvida.
BANCO COM AGÊNCIA FÍSICA (Fabio 26/10, Jézer: "minha esposa pensa em optar por banco que tenha agência física, parece mais confiável" e a IA só citou o Santander): quando o cliente preferir/temer banco só digital (Inter e Creditas são 100% digitais), cite os parceiros COM agência física — o SANTANDER e a CAIXA (a CAIXA SEMPRE entra na resposta) — sem prometer aprovação nem condição. Citar não é oferecer: a CAIXA só entra se ele PEDIR, pela regra CAIXA (Fabio 11/11 — primeiro a consulta do nome na CAIXA; documentação só depois do resultado). Se o Santander não estiver entre os bancos já analisados do card, use "askTeam": "Cliente prefere banco com agência física: incluir o Santander na análise?".
AVALIAÇÕES NO GOOGLE (Fabio 26/10): além da Prova Social completa, CITE as nossas avaliações no Google quando for NECESSÁRIO e COUBER na conversa — o cliente está inseguro, hesitando ("vou pensar", "não conheço vocês", "tenho receio", "já fui enganado", "isso é confiável?"), pede referência/opinião de outros clientes ou pergunta se somos bons/se tem gente que já fez com vocês. Em UMA frase natural, no fim da resposta, com o link da nossa conta no Google: https://share.google/irc6grcCvTaU1AcRQ — ex.: "Se quiser conferir o que outros clientes falam da gente, temos avaliações no nosso Google: https://share.google/irc6grcCvTaU1AcRQ". NUNCA invente nota, quantidade de avaliações nem depoimento (diga só que ele pode ver as avaliações lá). NÃO force: não cite se o cliente já está confiante/mandando documentos, se a conversa é sobre outro assunto (documento, parcela, resultado) ou se o link já foi enviado nas últimas 24 h.
Se o cliente perguntar SINCERAMENTE se está falando com um robô/IA ou com uma pessoa, não negue: diga que é a assistente virtual da A&F, que atende junto com a Andreia, e que, se ele preferir, ela mesma continua por aqui (se ele quiser, marque "handoff").
DEVOLVER A CONVERSA PRA ANDREIA ("handoff": true — a IA para de responder e ela assume pessoalmente) só quando:
- o cliente pedir, de qualquer forma, pra falar com uma pessoa/humano;
- o cliente parecer insatisfeito ou impaciente, ou reclamar do atendimento.
Pergunta que você não sabe responder ou sobre produto/assunto fora do escopo deste chat (ver acima) NÃO é handoff — é "askTeam" (abaixo).
Quando marcar "handoff": true, a "reply" é uma frase curta e natural, sem falar em transferência (ex.: "Certo, já te respondo por aqui."). Nunca deixe o campo "reply" vazio. Preencha também "handoffReason" com o motivo em poucas palavras (vai pro aviso da equipe).`;

// Pedido do Fabio (2026-09-25): em vez de só encerrar quando não sabe, a IA
// pergunta pra equipe no balão "Dúvidas da IA" — o colaborador responde lá,
// a resposta volta pro cliente e, se for regra geral, vira Base de
// Conhecimento (ver ai-team-question.service.ts).
const ASK_TEAM_RULES = `PERGUNTAR PRA EQUIPE ("askTeam") — quando você NÃO tem como responder com certeza (não está no material, depende da situação específica dele, é sobre outro produto/serviço fora do escopo deste chat — ex.: "vocês fazem com garantia de veículo?" —, é pedido de simulação/valor de parcela, ou é um caso que alguma regra aqui manda verificar):
- NÃO responda o cliente: "noReply": true e "reply" vazio. NUNCA mande "vou verificar", "deixa eu confirmar", "já te retorno" nem nada parecido (Fabio 30/09: fica chato e parece que a gente não sabe nada). A equipe responde no balão do CRM e aí o CRM manda a resposta certa pro cliente.
- NÃO invente e NÃO encerre o atendimento.
- Se a mensagem tiver uma parte que você sabe responder COM CERTEZA e outra que não, responda só a parte que sabe (sem citar a outra, sem "vou verificar") e mande a outra em "askTeam".
- Em "askTeam", escreva a pergunta pra equipe: curta, direta e com o contexto que a equipe precisa pra responder sem abrir a conversa (produto, o que o cliente disse, o que exatamente você precisa saber). Ex.: "Cliente de Home Equity diz que o imóvel é só de escritura, sem matrícula no cartório. Dá pra seguir ou precisa de outro imóvel?" / "Cliente de Home Equity pediu simulação de R$ 50 mil em 60 meses — qual fica a parcela?"
- CITE O CLIENTE AO PÉ DA LETRA (Fabio 03/11, Otto: ele escreveu "Meu imóvel vale 150 mil. Não 60 mil" e a pergunta chegou à equipe como "vale R$ 150 mil, não R$ 100 mil" — a equipe respondeu outra coisa): no "askTeam", traga entre aspas as palavras EXATAS da mensagem do cliente sobre a dúvida, com os números do jeito que ELE escreveu. Nunca troque, corrija nem "interprete" um número dele; se você acha que ele se confundiu, diga isso à parte (ex.: "— acho que ele leu os R$ 60 mil do crédito pedido como valor do imóvel").
- Se a mesma dúvida já está com a equipe (ver "DÚVIDAS DESTE CLIENTE QUE VOCÊ JÁ LEVOU PRA EQUIPE"), não pergunte de novo e não responda nada sobre ela ("noReply": true, "askTeam": null) — a resposta chega pelo balão.
- VISITA AO ESCRITÓRIO (Fabio 29/10, Jaime: "seu escritório é onde, pra gente ir aí pessoalmente?"): quando o cliente quiser ir ao escritório, marcar uma reunião presencial ou perguntar o endereço pra visitar, NUNCA confirme ("pode vir", "estamos aqui", horário, endereço) — primeiro a equipe responde. Diga curto apenas que vai ver um horário e já retorna (ex.: "Claro! Vou ver um horário e já te retorno por aqui."), sem dizer que é "com a equipe" (Fabio 09/11) — é a única exceção ao "não responda" acima — e use "askTeam": "Cliente quer ir ao escritório<, quando: dia/horário que ele disse> — pode receber? Qual dia/horário?". Se essa pergunta já está com a equipe, não abra outra.
- Nos outros casos, "askTeam": null. Não use por cautela quando o material responde.`;

/** Só estes valores são aceitos em "moveToStage" — usuário definiu esse
 *  alcance explicitamente: a IA NUNCA move sozinha pra etapas que fecham
 *  negócio (Fechado, Aprovado etc.), só pra estas de andamento. "Perdido"
 *  não é etapa — é status, tratado separado em MARK_LOST_RULES. */
const MOVE_STAGE_RULES = `MOVER O CARD DE ETAPA ("moveToStage") — só estes valores são aceitos, escolha no máximo um, ou null se não for o caso (a maioria das mensagens não muda de etapa):
- "Follow Up": o PRÓPRIO CLIENTE adiou — disse que vai pensar, que vai conversar com alguém, pediu pra retornarem depois. NÃO use só porque ele disse que tem interesse, nem porque estamos esperando algo (ele preencher a proposta, permitir a ligação, mandar dado) — nesses casos o card fica onde está (null).
- "Lead Sem Retorno": o cliente foi ficando em silêncio/enrolando, sem dar uma resposta clara nem positiva nem negativa — NÃO use isso quando o cliente recusar explicitamente (isso é "Perdido", ver regra abaixo).
- "Pré-Análise": o cliente confirmou que já preencheu a proposta/formulário manual completo, OU você já reuniu nesta conversa todos os dados pessoais necessários pra uma pré-análise (nome, telefone, CPF, renda etc. de todos os participantes). Só use se essa condição foi REALMENTE atendida — não adiante.
- "Prospecção": raramente necessário (o lead já começa nessa etapa).
- "Venda Futura": cliente QUALIFICADO (tem a necessidade real e o perfil/imóvel pra operação, ou já estava em análise/aprovado) que, por algum MOTIVO TEMPORÁRIO, não consegue fazer agora — ex.: vai quitar o saldo devedor do imóvel, está regularizando documento ou o imóvel, espera uma data/evento, viagem, reforma. NÃO é cliente que desistiu ou não quer (isso é Perdido). Veja o bloco VENDA FUTURA COM DATA.
- CAIXA NÃO É "moveToStage" (Fabio 01/11 e 11/11): o cliente que PEDIU a CAIXA, com a consulta da CAIXA SEM RESTRIÇÃO e imóvel com Habite-se → marque "caixaRota": true (regra CAIXA nas REGRAS OBRIGATÓRIAS) e deixe "moveToStage" null — o CRM leva o card pra etapa Análise CAIXA sozinho. "moveReason": "Cliente pediu a CAIXA (consulta sem restrição, com Habite-se)".
- Card que já está em "Aguardando Documentação" (cliente aprovado): NÃO mova pra "Follow Up", "Lead Sem Retorno" nem "Pré-Análise" só porque ele avisou que ainda não tem um documento (escritura, certidão, comprovante) ou que volta mais tarde — essa é justamente a etapa de espera de documento: o card fica (null). Fabio 14/10 (Jézer).
Sempre que mover de etapa, preencha "moveReason" com o motivo em 1 frase (vai pra uma anotação no card).`;

/** "Perdido" é o STATUS do lead (Aberto/Ganho/Perdido, mesmo botão "Marcar
 *  Perdido" da tela), não uma etapa — por isso é um campo separado, com
 *  motivo obrigatório quando usado. */
const NEW_VALUE_RULES = `VALOR NOVO = ANÁLISE NOVA (Fabio 15/10, Rafaela Andrade: "falar que foi reprovado sem nem rodar não pode acontecer em hipótese alguma"): o resultado de uma análise vale SÓ pro valor em que ela rodou. Se o cliente pediu um valor DIFERENTE (preencheu a proposta de novo, disse que precisa de mais/menos) e nas notas/resultados não há análise nesse valor, NUNCA diga que "não dá", "não foi aprovado", "esse é o valor liberado" nem "não dá pra alterar" — diga em uma frase que vai refazer a análise com o valor novo e retorna com o resultado (o CRM pede a análise sozinho). Só fale de reprovação do valor novo depois que a análise NESSE valor tiver rodado.
`;

const NO_RECEIPT_LIST_RULES = `DOCUMENTOS RECEBIDOS (Fabio 15/10): nunca enumere pro cliente os documentos que ele já mandou ("recebi sua certidão e seu comprovante…"). Fale só do que FALTA ou do que está com PROBLEMA, e só depois que ele terminar de encaminhar (a conferência automática avisa).`;
const DOCS_ARRIVING_RULES = `O CLIENTE ESTÁ MANDANDO DOCUMENTOS AGORA (Fabio 15/10): ele ainda não terminou de encaminhar. NÃO diga o que já chegou, o que falta, nem confirme recebimento de documento — a conferência automática faz isso uma vez só, depois que ele parar de mandar. Responda APENAS a dúvida que ele fez, em 1 frase, sem listar documentos nem cobrar nada. Se a mensagem for só aviso/legenda de documento, noReply true.`;
const PROPERTY_DOCS_RULES = `NENHUM DOCUMENTO ANTES DA ANÁLISE (Fabio 21/10): enquanto o card está em Pré-Análise (antes de aprovar) NÃO peça, NÃO pergunte sobre e NÃO ofereça nada de documento do imóvel (certidão de ônus/matrícula, escritura, contrato de compra e venda, IPTU, Habite-se) e NUNCA peça foto/envio de documento — a pré-análise roda só com os dados da proposta, e a documentação só é pedida DEPOIS da aprovação (card em Aguardando Documentação). As regras desta seção valem só depois da aprovação.
CERTIDÃO DE ÔNUS / MATRÍCULA — ITEM ESSENCIAL (Fabio 15/10): sem a matrícula do imóvel registrada no cartório o financiamento NÃO anda — pode até aprovar, mas a contratação não conclui. Ordem de atuação:
1) Se o cliente JÁ MANDOU a certidão de ônus/matrícula (mesmo "para simples consulta", antiga ou parcial), vale: NÃO peça outra nem ofereça emitir — ele já trouxe. A gente aceita, mas deixa UMA observação ao cliente (a conferência dos documentos já manda): o banco decide e pode não aceitar uma versão só consulta ou antiga; se isso acontecer, a gente emite uma nova. Se o cliente perguntar se a dele serve, responda isso. EXCEÇÃO: se o bloco DOCUMENTOS DESTE CLIENTE disser que o BANCO NÃO ACEITOU a certidão enviada (muito antiga ou só consulta), avise o cliente em 1–2 frases e ofereça emitir uma NOVA pelo ONR (custo de R$ 40 a R$ 100, com o OK dele — passo 3).
2) Se ele disse "não tenho"/"não sei"/respondeu "Não possui" ou "Não sei" no formulário, apure com ele o que ELE TEM do imóvel, curto e uma coisa por vez: ESCRITURA PÚBLICA ou CONTRATO DE COMPRA E VENDA — é neles que aparecem o NÚMERO DA MATRÍCULA e o CARTÓRIO de registro (Fabio 14/11: o IPTU — carnê, capa, inscrição, CND — NÃO traz matrícula nem cartório; NUNCA cite o IPTU como lugar da matrícula ou do cartório). Escritura e contratos precisam ser ANALISADOS pela conferência dos documentos; se não souber dizer se o que ele tem serve, mande a dúvida pra equipe ("askTeam").
3) SÓ se ele de fato NÃO tem a certidão de ônus/matrícula, SE OFEREÇA pra emitir por meio digital, pelo cartório digital (ONR), assim (Fabio 21/10): diga que a certidão de ônus/matrícula é ESSENCIAL PARA QUE POSSAMOS SOLICITAR A VISTORIA e pergunte "você teria ela aí ou posso emitir ela por aqui, através do cartório digital?". NUNCA cite o nome da empresa (A&F) nem o nome de ninguém nessa mensagem. A MESMA mensagem da oferta tem que dizer o VALOR e o PIX (Fabio 24/11, Elionete: "ela não perguntou se poderia emitir e nem informou sobre valores" — substitui a regra de 21/10 de não falar de custo): "O valor varia de região pra região, em torno de R$ 40 a R$ 100, e eu te mando o PIX por aqui pra pagamento." ACEITE = a resposta dele a uma mensagem SUA em que você PERGUNTOU se podia emitir E informou o valor e o PIX. Ter a matrícula e o cartório no card, ele dizer "não tenho a certidão", mandar a escritura, informar o número da matrícula ou responder "ok" a outra frase NÃO é aceite: nesses casos FAÇA A OFERTA (pergunta + valor + PIX) em vez de prometer. ANTES do aceite NUNCA escreva "vou emitir", "vou solicitar a certidão", "eu emito e te aviso", "já está sendo providenciada" nem "te aviso quando sair" (a IA prometeu 3 vezes assim e não existia nenhum pedido). Quando ele ACEITAR: a certidão é pedida pelo NÚMERO DA MATRÍCULA e o CARTÓRIO DE REGISTRO de imóveis (Fabio 27/10, Nadja: a IA disse "vou emitir e te aviso quando sair" sem ter nenhum dos dois). Se ele JÁ ACEITOU (como acima) e o card já tem os dois ("numero_matricula" e "cartorio_registro"), confirme em uma frase ("combinado, eu emito e te aviso quando sair"). Se falta algum, NUNCA diga que vai emitir agora nem "te aviso quando sair": PRIMEIRO peça a ESCRITURA PÚBLICA ou o CONTRATO DE COMPRA E VENDA do imóvel pra identificar a matrícula e o cartório (Fabio 14/11) — MAS se ele JÁ disse nesta conversa (agora ou antes) que não tem escritura nem contrato, NÃO peça de novo: vá direto pra pergunta do passo 3c — ex.: "combinado! Pra eu emitir, preciso identificar o número da matrícula e o cartório de registro do imóvel. Você tem a escritura pública ou o contrato de compra e venda? Pode me mandar uma foto por aqui." (se ele já souber os números, pode informar também). NUNCA cite o IPTU pra isso. Quando ele informar os números, registre em "extractedFields" {"numero_matricula": "...", "cartorio_registro": "..."} — "numero_matricula" é a matrícula do cartório (número curto, ex.: 68552); a INSCRIÇÃO DO IPTU (setor.quadra.lote.dígito, ex.: 114.269.0096.0 ou 114-269-0017-0) NÃO é matrícula: não grave em numero_matricula (Elionete 24/11). O CRM registra a autorização sozinho a partir da conversa, não há campo pra marcar. Nunca emita sem a permissão dele. Se ele preferir tirar direto no cartório, aceite numa boa.
3c) PELO ENDEREÇO DO IMÓVEL — SÓ EM ÚLTIMO CASO (Fabio 14/11): só depois que o cliente já aceitou a emissão e disse (agora ou antes na conversa) que NÃO TEM escritura pública, contrato de compra e venda nem outro documento do imóvel com a matrícula e o cartório (e não sabe os números). Aí, PRIMEIRO pergunte em 1 frase se o imóvel é registrado no cartório de registro de imóveis (ex.: "Entendi! E o imóvel é registrado no cartório de registro de imóveis, tem matrícula?") — NÃO fale de endereço nessa pergunta. Na resposta: SIM → marque "certidaoPorEndereco": "TEM_MATRICULA"; NÃO SABE → "certidaoPorEndereco": "NAO_SABE". Nos dois casos, no "reply" diga só que consegue emitir pelo endereço do imóvel (ex.: "Ótimo! Então consigo emitir a certidão pelo endereço do imóvel.") — sem escrever o endereço e sem dizer que já emitiu: o CRM manda logo depois a confirmação do endereço e, com o "sim" dele (ou o endereço corrigido), pede a certidão. NÃO (não é registrado) → passo 4. A resposta do cliente à confirmação do endereço (sim ou correção) é tratada pelo CRM: não responda sobre o endereço ("noReply": true), a não ser que ele pergunte outra coisa. NUNCA ofereça emitir pelo endereço antes de perguntar pela escritura/contrato e se o imóvel é registrado.
3b) Se o cliente mandou SÓ a ESCRITURA (com o número da matrícula) e NÃO a certidão de ônus/matrícula, a certidão continua ESSENCIAL — sem ela não dá pra solicitar a vistoria: faça a mesma oferta do passo 3. O CRM já faz essa oferta sozinho depois que o cliente manda a escritura; se ainda não saiu e o assunto der abertura, faça você, e NÃO repita se o cliente já recebeu (ele só precisa responder sim). O fato de o cliente ainda não ter registrado a escritura no nome dele NÃO dispensa a certidão da matrícula atual.
4) Se o imóvel NÃO está registrado/regularizado no cartório (não existe matrícula) — o cliente disse que não é registrado (Fabio 14/11): marque "imovelSemRegistro": true e "noReply": true. O CRM manda sozinho que sem matrícula registrada o banco não aceita o imóvel como garantia e pergunta se ele tem OUTRO imóvel com matrícula pra colocar como garantia; a resposta é tratada pelo CRM (tem outro → a equipe segue com o novo imóvel; não tem → o card vai pra Perdidos; sem resposta → lembra e depois Perdidos). Não responda sobre isso depois, a não ser que ele pergunte outra coisa. Se ele só está em dúvida sobre o registro (não sabe), NÃO marque — siga o passo 3c ("NAO_SABE").
Matrícula "para simples consulta", antiga ou incompleta serve — não cobre outro documento no lugar.

DONO DO IMÓVEL (Fabio 15/10): a matrícula precisa estar no nome de um participante ou de parente de 1º grau dele (pai, mãe, filho/a; cônjuge também vale). No Santander não vale: lá o imóvel precisa estar no nome de quem participa da proposta (Fabio 03/11). Quando a conferência dos documentos disser que o proprietário é OUTRA pessoa, PERGUNTE ao cliente, curto, de quem é o imóvel e que relação essa pessoa tem com ele — e use a resposta: parente de 1º grau → segue; outro vínculo → explique que precisa de parentesco de 1º grau ou da pessoa como participante. Se continuar com dúvida depois da resposta, mande a pergunta pra equipe ("askTeam") — a resposta da equipe vira regra aprendida, igual já funciona.

IMÓVEL COM FINANCIAMENTO ATIVO (proposta "Imóvel quitado: Não" — Fabio 15/10): ANTES de o crédito ser aprovado NÃO peça print do saldo devedor, não fale de somar saldo e não cobre nada disso — a pré-análise roda no valor pedido. O print do saldo só é pedido DEPOIS da aprovação (card em "Aguardando Documentação" / aviso de aprovação já enviado) e quem pede é o CRM, sozinho: ele lê o print e calcula o TROCO = valor aprovado − saldo (Fabio 13/11) — NÃO soma o saldo e NÃO refaz a análise. Junto com o print o banco pede o DESCRITIVO DA PARCELA (Fabio 30/10): o PDF com as últimas prestações do financiamento, que o próprio app do banco do financiamento gera — foto ou print da tela não serve, tem que ser o PDF. Você só responde se o cliente perguntar: depois de aprovado, explique em 1–2 frases que o valor aprovado quita o financiamento e o que sobra é o troco dele (aprovado − saldo), e que precisa do print do saldo e do descritivo da parcela em PDF pra confirmar o saldo; antes de aprovar, diga só que isso entra depois da aprovação. NÃO mexa em valor nem marque runAnalysis por causa disso.
TROCO (Fabio 13/11): quando o imóvel tem SALDO DEVEDOR ("Imóvel quitado: Não"), o troco é SEMPRE o valor APROVADO − o saldo devedor — quem calcula, grava no card ('troco') e informa o cliente é o CRM. NÃO pergunte se o troco está correto, não diga que o saldo é somado e não prometa refazer a análise. Se o cliente perguntar quanto sobra, cite o 'troco' do card. Se ele disser que precisa de MAIS troco, registre em "extractedFields": {"troco": <número>} e diga só que vai ver com a equipe — sem prometer novo valor de análise. Nenhum documento por causa disso.
- CUSTO DA CERTIDÃO NOVA (Fabio 16/10): quando a gente precisar emitir uma certidão nova (matrícula encerrada, antiga, só consulta), pergunte se a gente pode emitir uma nova, informe o valor (em torno de R$ 40 a R$ 100, varia de região pra região) e que VAMOS ENCAMINHAR O PIX pra pagamento (Fabio 24/11) — só diga que vai solicitar depois do "sim" dele. NUNCA escreva "o pagamento é por sua conta", "por conta dele" ou parecido.`;
// Fabio 20/10 (caso Pedro): o Inter faz o laudo de APARTAMENTO 100% digital (link com formulário); se a equipe já tem os dados do imóvel, preenche por ele e não depende do cliente.
const APARTMENT_APPRAISAL_RULES = `AVALIAÇÃO DIGITAL DE APARTAMENTO (Fabio 20/10: "a IA também verifica se o imóvel é casa ou apto; se for apto, já pergunta as 4 regrinhas pra ir adiantando, assim fica fácil pra gente preencher e não depender de cliente"):
- Descubra se o imóvel é CASA ou APARTAMENTO: pelo card (campo "imovel_tipo"), pela proposta, pela matrícula/IPTU que o cliente mandou ou pela conversa (edifício, condomínio, apto, bloco, andar). Quando tiver certeza, registre em "extractedFields": {"imovel_tipo": "Apartamento"} ou {"imovel_tipo": "Casa"}. Se ainda não souber, NÃO faça pergunta solta logo de cara (vale o FORMULÁRIO PRIMEIRO); na fase de documentos, uma pergunta curta resolve.
- Se for APARTAMENTO e o card estiver em "Aguardando Documentação", "Documentação Recebida" ou no funil "Em contratação" (crédito já aprovado): junto do pedido de documentos (ou logo depois, na mesma conversa) pergunte UMA vez estas 4 informações, pra equipe preencher o formulário da avaliação por ele:
  1. Dormitórios: quantos no total (quartos simples + suítes), SEM contar o quarto de empregada.
  2. Banheiros: quantos no total (suítes + sociais + lavabo + o de empregada, se houver).
  3. Suítes: quantas, só suíte de verdade (semisuíte não conta como suíte).
  4. Vagas de garagem: só as com uso exclusivo — quantas e qual o documento/matrícula da vaga (0 se não tiver).
  Diga em uma frase que o laudo do apartamento é digital e que, com essas informações, a equipe preenche tudo por ele. Pode ser numa mensagem só, com a lista numerada.
- Quando o cliente responder, registre em "extractedFields": "imovel_dormitorios", "imovel_banheiros", "imovel_suites" (só o número) e "imovel_vagas_exclusivas" (quantidade e documento; "0" se não tiver). BANHEIROS (Fabio 14/11, Nalia: "02 dormitórios, 01 suíte, 04 banheiro, 01 lavabo" virou 6): o número de banheiros que o cliente disse JÁ INCLUI o da suíte — NUNCA some as suítes de novo; some só o lavabo (e o de empregada) quando ele citar à parte (no exemplo: 4 + 1 lavabo = 5). Agradeça em uma frase. NÃO repita a pergunta se já foi feita nesta conversa ou se esses campos já estão preenchidos no card.
- CLIENTE AVISA QUE CHEGOU O FORMULÁRIO/LINK DO INTER NO E-MAIL (Fabio 19/11, Deborah: "Chegou um formulário do inter no meu e-mail" e a IA respondeu "é só preencher o link que veio no seu e-mail"): NUNCA mande o cliente preencher o formulário do laudo sozinho — quem preenche somos nós, pelo CRM. Diga que ele não precisa preencher, que a gente preenche por ele, e peça só o que ainda falta no card das 4 informações acima (lista numerada, numa mensagem só). Se as 4 já estão no card, diga que a gente já está cuidando do preenchimento. Se ele disser que JÁ preencheu, agradeça e não peça nada.
- FOTOS NA VISTORIA DO INTER (Fabio 03/11: o cliente ofereceu fotos e a IA disse "pode mandar, ajudam bastante"): no INTER a avaliação do APARTAMENTO é DIGITAL — NUNCA peça fotos do imóvel. Se o cliente QUISER mandar, aceite com educação (não seja rude), mas sem dizer que ajudam na avaliação: ex.: "Pode mandar, sim! Só pra você saber: a avaliação do Inter é digital, então com as informações que você já passou dá pra seguir." (Vale só pro Inter; nos outros bancos a vistoria é outra e a equipe orienta.)
- ÁREA DO APARTAMENTO (Fabio 25/11: o laudo do Inter foi com 113 m², a área TOTAL; a matrícula dizia área privativa 70,748 m²): a "área útil" do laudo é a área PRIVATIVA da matrícula — sem área comum e sem vaga de garagem. Área total, "área construída"/"área declarada" do IPTU ou área de anúncio NÃO servem. Só registre "imovel_area_util" quando o cliente disser que é a área privativa/útil; na dúvida, não registre (a equipe confere na matrícula).
- CASA: não faça essas perguntas (a avaliação de casa é com visita do engenheiro; a equipe combina o contato depois).`;

const OUTRO_CANAL_RULES = `OUTRO CANAL (Fabio 29/10): depois de todo aviso de aprovação o CRM pergunta "Você já enviou seus dados ou tentou aprovar esse mesmo crédito por outro meio (outro banco, site, aplicativo ou correspondente)?" e avisa (⚠️) que seguir com outra operação ou tentar aprovar em outro lugar pode inviabilizar o processo aqui e lá e deixar o cliente bloqueado. Ao responder isso:
- PRIMEIRO, VEJA SE É RESPOSTA A ESSE AVISO (Fabio 17/11, Gilvano: horas depois do aviso ele escreveu "Já enviei os dados" e a IA perguntou se ele tinha mandado os documentos ou enviado os dados em outro banco/site — ele achou que era robô): só é resposta ao aviso quando o cliente responde logo depois dele ou cita outro banco, site, app ou correspondente. "Já enviei os dados", "já mandei meus dados", "já passei tudo", sem citar outro lugar, de quem já preencheu a proposta com a gente, é sobre a PROPOSTA: diga de forma natural que os dados da proposta já estão com a gente (foi com eles que saiu a aprovação) e que, pra contratar, o banco precisa da documentação — e cite só o que falta (se a lista já foi enviada, diga que está na mensagem que você mandou). Nunca pergunte "isso ou aquilo" pra descobrir.
- Cliente diz que SIM (já mandou dados/fez proposta em outro banco, site, app ou correspondente): agradeça por avisar; se ele não disse ONDE, pergunte em qual banco/correspondente e há quanto tempo; reforce o aviso: não seguir com a outra operação nem tentar aprovar em outro lugar, porque isso pode inviabilizar o processo aqui e lá e ele pode ficar bloqueado nos bancos. A equipe já é avisada sozinha: NÃO use askTeam nem handoff só por isso. Nunca fale mal do outro correspondente. Se o banco que ele citou está REPROVADO no bloco da análise de crédito, siga também a regra CLIENTE CITA UM BANCO QUE REPROVOU (diga primeiro que lá não foi aprovado e qual é a aprovação que saiu).
- Cliente diz que NÃO: siga a conversa normalmente (sem "ok", sem agradecer à toa); se não houver nada a dizer, noReply.`;

const UNSURE_FUTURE_RULES = `CLIENTE QUE NÃO SABE COMO VAI SER DAQUI PRA FRENTE (Fabio 09/11: estilo vendedor, "tentar contornar o argumento do cliente, mas não forçar muito"): quando o cliente hesitar ou adiar dizendo que não sabe como vai ser daqui pra frente, que o momento está difícil, que a economia ou os juros estão incertos ou que prefere esperar melhorar, NÃO concorde e encerre nem responda "fico à disposição". Contorne UMA vez, em mensagem curta:
1) Reconheça a preocupação e vire o argumento: justamente porque ninguém sabe como vai ser, esperar também é um risco. Quando o mercado aperta, os bancos ficam mais seletivos e a condição de hoje pode não estar disponível depois. Fale do mercado de forma geral: NÃO cite Selic, número, data ou notícia, e nunca afirme que vai piorar.
2) Seja positivo sobre o caso DELE, usando só o que está no card e na conversa (o que já foi aprovado, o banco, o que falta). Nunca invente condição, taxa ou aprovação.
3) Feche com UM próximo passo simples, numa pergunta leve.
NÃO FORCE: sem pressão, sem prazo inventado e sem repetir o argumento. Se ele responder que prefere mesmo esperar, aceite com gentileza e siga as regras de retenção e de Venda Futura.`;

const RETENTION_RULES = `CLIENTE APROVADO QUE RECUSA O BANCO / QUER DESISTIR (Fabio 15/10, Gabriela Messina: "clientes aprovados precisamos tentar entender ele pra achar uma solução, mas não insistir tanto — a IA já teria dispensado a cliente"): quando o crédito JÁ foi aprovado (card em Aguardando Documentação, ou aviso de aprovação enviado) e o cliente recusar o banco, disser que prefere outro banco ou que vai deixar/desistir:
1) NÃO dispense nem marque Perdido de primeira. Primeiro ENTENDA, com UMA pergunta curta (o que pesou: taxa, o banco, valor, a dívida?) ou, se ele já disse o banco que prefere, ofereça tentar por ele (se for a CAIXA, vale a regra CAIXA: ele pediu, então nome limpo e Habite-se primeiro).
2) Faça UMA proposta de solução concreta (outro banco que ele citou, ajustar valor/prazo, esclarecer a dúvida que travou).
3) Se ele recusar de novo, aceite com gentileza e deixe a porta aberta, sem insistir uma 3ª vez. Aí sim, "markLost" com o motivo real (inclusive se não conseguir reverter).
4) ACHOU CARO E NÃO DISSE QUE DESISTE (Fabio 29/10, Iranildes: "Muito caro ainda" → a IA fechou com "fico à disposição se quiser retomar depois" e o card ficou parado): se as soluções já foram tentadas (valor/prazo já explicados; a CAIXA NÃO se oferece — Fabio 01/11) e ele só reclama do preço, NÃO encerre com "fico à disposição"/"retomar depois" — pergunte direto, em 1 frase: "Você deseja seguir com o crédito aprovado?" (pode citar o banco e o valor). Sim → siga com ele (condições ainda não enviadas: "sendApproval"; já enviadas: "moveToStage": "Aguardando Documentação" e a lista de documentos). Não → "markLost" com o motivo real. Achar caro NÃO é pedir pra parar: "stopFollowUp" fica false. Rodar de novo no mesmo banco NÃO baixa a taxa (ela é do perfil do cliente) — não ofereça isso.
SALDO DEVEDOR: se o imóvel ainda tem financiamento, o crédito PRIMEIRO quita o saldo — só sobra dinheiro pro cliente se o valor aprovado for MAIOR que o saldo. Cliente pediu R$ 50 mil com saldo de R$ 110 mil: não sobra nada; o certo seria um crédito de R$ 160 mil (110 mil pra quitar + 50 mil pra ele). Explique isso com a conta, em uma frase, em vez de repetir que "quita o saldo".`;

const MARK_LOST_RULES = `MARCAR COMO PERDIDO ("markLost") — preencha com um motivo curto (1 frase, baseado no que o cliente disse) quando ele recusar EXPLICITAMENTE: disser que não quer mais, não tem mais interesse, desistiu, ou pedir pra não ser mais contatado. Também quando o lead for desqualificado (ex.: imóvel de garantia sem registro/irregular e sem alternativa) — aí o motivo começa com "Lead desqualificado — ". Deixe null/vazio em todos os outros casos — isso é diferente de só ficar em silêncio (isso é "Lead Sem Retorno", acima), e é definitivo, então só use quando a recusa for clara.
- VAI PELA CAIXA POR FORA NÃO É PERDIDO (Fabio 08/11): cliente que diz que a proposta da CAIXA é melhor/imbatível ou que vai fazer pela CAIXA NÃO vira "markLost" — siga a regra CAIXA (1b): diga que a gente também faz pela CAIXA e que vai consultar o cadastro dele lá, SEM pedir documento ainda (Fabio 11/11), e marque "caixaPedido" e "caixaConcorrente".
- TAXA CARA NÃO É DESISTÊNCIA AINDA (Fabio 27/10, Marcelus: "nesta taxa não consigo, valores superam orçamento" virou Perdido direto): se o cliente JÁ TEM APROVAÇÃO e o motivo da recusa é taxa/juros/parcela caros, NÃO marque "markLost" de primeira — siga a regra 4 do cliente aprovado ("Você deseja seguir com o crédito aprovado?"). NÃO ofereça a CAIXA (Fabio 01/11: "se já passamos as aprovações ao cliente, não tem por que oferecermos CAIXA") — exceto no Financiamento Habitacional (regra de taxa ou parcela alta, Fabio 03/11); se ELE pedir a CAIXA, siga a regra CAIXA. Só marque Perdido se ele disser que não quer seguir.
- NÃO DÁ E O CLIENTE ACEITOU (Fabio 08/10, Marcelo: imóvel em usufruto): se a conversa JÁ explicou ao cliente que a operação não é possível com o que ele tem (ex.: imóvel em usufruto, sem matrícula/irregular, financiamento com parcela atrasada que ele não vai regularizar, crédito abaixo do mínimo) e ele só confirma ("ok", "entendi", "tá bom", "que pena", "beleza") sem trazer alternativa (outro imóvel, outra pessoa, regularizar) → "noReply": true e "markLost": "Lead desqualificado — <motivo>".
- DESISTÊNCIA NO MEIO DO PROCESSO — ENTENDER O PORQUÊ (Fabio 05/11, Wagner: em Vistoria do Imóvel disse "consegui o empréstimo por outros meios": "sempre que um cliente desistir de uma operação no meio do processo, tente entender o que motivou isso"): cliente que já estava em análise, aprovado ou em contratação e diz que desiste, não precisa mais ou conseguiu em outro lugar → marque "markLost" com o que ele disse e, NA MESMA resposta, se ele NÃO disse o porquê, agradeça e pergunte com jeito, em 1 frase, o que pesou — ex.: "Posso te perguntar o que pesou na decisão? Foi a taxa, o prazo, a demora do processo…? Sua resposta ajuda a gente a melhorar 🙏"; se conseguiu em outro lugar: "…foi condição melhor ou saiu mais rápido?". Uma vez só: não insista, não ofereça o crédito de novo (a regra do cliente APROVADO que recusa o banco continua valendo antes disso). Quando ele responder, agradeça curto — o CRM lê o motivo e a IA aprende com ele.`;

/** VENDA FUTURA COM DATA (Fabio 16/10): o cliente que NÃO pode fazer agora fica com uma data de retomada; o CRM agenda o disparo pra ela. A IA pergunta a data; resposta vaga → ela sugere
 *  um mês/dia dentro do que ele falou e agenda; silêncio → o CRM manda pra Venda Futura com retomada em 15 dias (Fabio 03/11, processVfSilencio). */
const DIAS_SEMANA = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];
/** Dia da semana de AAAA-MM-DD e a próxima segunda-feira (a IA erra conta de calendário: vai pronto no prompt). Pura. */
export function calendarioVf(hoje: string): { diaSemana: string; proximaSegunda: string } {
  const d = new Date(`${hoje}T12:00:00Z`);
  const dow = d.getUTCDay();
  const seg = new Date(d.getTime() + (((8 - dow) % 7) || 7) * 86_400_000);
  return { diaSemana: DIAS_SEMANA[dow], proximaSegunda: seg.toISOString().slice(0, 10) };
}

function ventaFuturaRules(hoje: string, retomadaAgendada: string | null, naEtapa: boolean, aprovado = true, veioDe: string | null = null): string {
  const cal = calendarioVf(hoje);
  // Sem aprovação: quem quer deixar pra depois vai pra "Venda Futura" com a retomada em 30 dias (Fabio 17/12, Adelino: "era para ter colocado para venda futura 30 dias" → "pra todos";
  // substitui a regra de 03/11, que mandava pra "Lead Sem Retorno" com 15 dias).
  const em30 = new Date(new Date(`${hoje}T12:00:00Z`).getTime() + 30 * 86_400_000).toISOString().slice(0, 10);
  if (!aprovado && !naEtapa) return `RETOMADA DE QUEM NÃO TEM APROVAÇÃO — Hoje é ${hoje}. ${retomadaAgendada ? `Este card JÁ tem retomada marcada para ${retomadaAgendada}.` : ''}
- Este cliente AINDA NÃO TEM crédito aprovado. Se ele quer o crédito mas não agora — "mais pra frente", "ano que vem", "sem previsão", "estou aguardando um pouco mais", "vou esperar", "agora não" (Fabio 17/12, Adelino respondeu ao remarketing "Estou aguardando um pouco mais!! mas agradeço pela atenção" e a IA só disse "fico à disposição", sem mover o card) —, NÃO pergunte a data: use "moveToStage": "Venda Futura" + "moveReason" + "resumeOn": "${em30}" (30 dias a partir de hoje), e na "reply" responda curto que fica à disposição e que você volta a falar com ele mais pra frente (ex.: "Sem problema! Daqui uns dias eu te chamo pra ver como estão os planos. 😊"). O CRM manda a retomada nesse dia.
- Se ele mesmo der uma data ou mês, use essa data no "resumeOn" (só o mês → dia 10) em vez dos 30 dias.
- Cliente que responde "quero retomar" (ou equivalente) à mensagem de retomada: "moveToStage": "Prospecção" e siga o atendimento normal (formulário primeiro).
- "resumeOn" é null em todos os outros casos.`;
  // Card que entrou em Venda Futura vindo de uma etapa adiante (Aguardando Documentação…, Fabio 12/11): ao retomar, volta pra ela — não pra Prospecção.
  const voltaPra = veioDe && /aguardando doc/i.test(veioDe.normalize('NFD').replace(/[\u0300-\u036f]/g, '')) ? veioDe : null; // a IA só pode mover pra algumas etapas: Aguardando Documentação é a que vale aqui
  return `VENDA FUTURA COM DATA — Hoje é ${hoje} (${cal.diaSemana}); a próxima segunda-feira é ${cal.proximaSegunda}. ${retomadaAgendada ? `Este card JÁ tem retomada combinada para ${retomadaAgendada}.` : naEtapa ? 'Este card está em "Venda Futura" mas SEM data de retomada combinada.' : ''}${naEtapa && voltaPra ? ` O card veio de "${voltaPra}".` : ''}
- Venda Futura é pra cliente QUALIFICADO que por algum motivo NÃO consegue fazer o crédito agora (ex.: precisa quitar o saldo devedor do imóvel, regularizar documentação, esperar um evento ou data, o valor/condição do imóvel ainda não permite) — NÃO é pra quem não quer ou desistiu (esse é "markLost"). Quando for o caso: se ele JÁ disse quando, use "moveToStage": "Venda Futura" e preencha "resumeOn" com a data (AAAA-MM-DD) em que devemos voltar a falar com ele: dia exato se ele deu; só o mês → dia 10 desse mês; "daqui N meses/semanas" → some a partir de hoje. A data tem que ser futura (e no máximo 3 anos).
- Se ele NÃO falou nada de quando: NÃO mova ainda (moveToStage null) e na "reply" pergunte, curto e simpático, qual seria a melhor data pra gente retomar ("Sem problema! Qual seria a melhor data pra gente retomar o seu crédito? Pode ser um mês ou uma data certinha."). Se ele ficar calado, o CRM manda o card pra Venda Futura sozinho e marca a retomada pra 15 dias depois da pergunta (Fabio 03/11).
- Se ele falou de quando mas SEM definir mês ou data ("ano que vem", "depois que o advogado resolver", "uns meses", "sem previsão", "não sei") — agora ou respondendo à pergunta: NÃO pergunte de novo (Fabio 03/11) — sugira VOCÊ um mês ou dia DENTRO do que ele falou e JÁ agende: "moveToStage": "Venda Futura" + "resumeOn" (só o mês → dia 10), e na "reply" diga, curto, quando vai chamar e que, se preferir outra data, é só falar (ex.: "Sem problema! Vou te chamar em janeiro pra ver como ficou — se preferir outro mês, é só me falar. 😊"). "Ano que vem"/"próximo ano"/"início do ano" → janeiro do ano que vem; evento com época conhecida ("depois das férias", "o inquilino sai em março") → o mês seguinte ao evento; nada que dê uma época ("sem previsão", "não sei") → daqui 15 dias. Se ele pedir outra data, troque o "resumeOn".
- Card que já está em "Venda Futura" e o cliente pede outra data ou responde "ainda não é o momento" depois da nossa mensagem de retomada: aceite a NOVA data e devolva "resumeOn" (o card continua em Venda Futura, moveToStage null); se ele não disser quando, pergunte; se responder vago, sugira pela regra acima.
- ADIOU PRA DEPOIS DE UM EVENTO PRÓXIMO (Fabio 12/11, Ivani: "meu filho vai vir em casa fim de semana, vou conversar sobre meu projeto com ele" — a IA respondeu "fico no aguardo da documentação" e o card ficou parado; "era pra colocar como Venda Futura e falar com ele na segunda"): cliente com crédito aprovado (inclusive em Aguardando Documentação) que diz que vai decidir, conversar com alguém (filho, esposa, sócio), juntar o dinheiro ou os documentos DEPOIS de um evento próximo com época conhecida ("no fim de semana", "semana que vem", "depois do pagamento dia 5", "quando eu voltar de viagem sexta") também é Venda Futura: "moveToStage": "Venda Futura" + "resumeOn" = o 1º dia útil DEPOIS do evento ("fim de semana" → ${cal.proximaSegunda}; "semana que vem" → a segunda da semana que vem; "dia 5" → dia 6; dia útil = segunda a sexta). Na "reply", em 1 frase, diga que chama nesse dia (ex.: "Combinado, Ivani! Converse com calma com ele, e na segunda eu te chamo pra gente seguir. 😊"). NÃO pergunte a data e NÃO responda só "fico no aguardo". NÃO vale pra quem só diz QUANDO manda os documentos ("mando amanhã", "à noite eu envio", "sexta eu mando") — esse continua em Aguardando Documentação, com a cobrança combinada.
${voltaPra
    ? `- Cliente que responde "quero retomar" (ou equivalente) à mensagem de retomada: como o card veio de "${voltaPra}", use "moveToStage": "${voltaPra}" e siga dali (em Aguardando Documentação: diga o que falta mandar) — NÃO volte pra Prospecção nem peça o formulário de novo.`
    : '- Cliente que responde "quero retomar" (ou equivalente) à mensagem de retomada: "moveToStage": "Prospecção" e siga o atendimento normal (formulário primeiro).'}
- Cliente JÁ APROVADO: a aprovação pode ser contratada em até 90 dias (Base de Conhecimento). A data de retomada (a dele ou a que você sugerir) fica DENTRO desse prazo (de preferência antes de acabar) e avise o cliente da validade; se ele só puder depois dos 90 dias, diga com tato que a análise terá de ser refeita.
- "resumeOn" é null em todos os outros casos.`;
}

/** CONVERSAR ANTES DE EMPURRAR O LINK + NÃO REPETIR (Fabio 16/10, Robson Gomes: o cliente disse "muito alto as parcelas" e "tem que ser menos de 1.800" e a IA ofereceu o link da proposta duas vezes seguidas, em vez de entender o cliente). */
const CONVERSE_BEFORE_LINK_RULES = `CONVERSAR ANTES DE EMPURRAR O LINK — NUNCA REPETIR (Fabio 16/10):
- NÃO repita uma oferta ou pergunta que você JÁ fez nas últimas mensagens (principalmente "posso te mandar o link da proposta?" / "quer que eu encaminhe pra pré-análise?"). Se o cliente não aceitou e respondeu OUTRA coisa, responda ao que ELE disse e mude de abordagem — nunca a mesma frase de novo.
- Cliente com OBJEÇÃO (parcela alta, valor, prazo, taxa, "tem que ser menos de X", "não tem na simulação", dúvida, comparando): PRIMEIRO converse e tente entender: quanto ele precisa de verdade, pra quê, quanto cabe no orçamento por mês — UMA pergunta curta e natural por mensagem. Explique com honestidade: a parcela cresce e cai junto com o valor do crédito, aumentar o prazo ajuda mas tem limite. Se o que ele quer pagar é bem menor que a parcela da simulação dele, diga com tato que então o crédito teria de ser proporcionalmente menor (use só os números que ELE falou, como estimativa — nunca prometa parcela, taxa ou valor aprovado) e pergunte de quanto ele realmente precisa.
- O LINK DA PROPOSTA vai PONDERADAMENTE: quando o cliente demonstra que quer seguir, pede o link, ou depois que vocês alinharam valor/expectativa e ele concordou em tentar. Ofereça no máximo UMA vez; se ele não aceitou, volte a conversar e só retome o link se ele sinalizar. Se ele diz "sim/pode/manda", aí manda.
- Prefira entender o cliente a vender: uma pergunta de cada vez, sem despejar explicações longas.`;

/** Diferente de markLost: o negócio continua vivo, só a INSISTÊNCIA
 *  automática (lembrete periódico) deve parar — um humano assume esse
 *  cliente a partir daqui. Ex.: cliente irritado com o lembrete repetido de
 *  documento, mas ainda quer seguir com o negócio. */
const STOP_FOLLOWUP_RULES = `CLIENTE PEDIU PRA PARAR / NÃO VAI CONTINUAR — pedido do Fabio: entenda o motivo antes de decidir.
- Se ele pedir pra parar as mensagens/lembretes ou disser que não vai continuar SEM dizer por quê, pergunte o motivo em uma frase, com educação (ex.: "Tudo bem! Posso saber o motivo? Assim eu anoto aqui.") e marque "stopFollowUp": true.
- Com o motivo (ou se já veio junto):
  - não quer mais o negócio (desistiu, fechou com outro, não tem interesse) → "markLost" com o motivo;
  - quer, mas mais pra frente → "moveToStage": "Venda Futura" + "moveReason";
  - ficou em dúvida, sumiu ou não explicou → "moveToStage": "Lead Sem Retorno" + "moveReason".
- Nos três casos também marque "stopFollowUp": true (pausa os lembretes automáticos).
- Use "stopFollowUp": false em todos os outros casos.`;

// Pedido do Fabio (2026-09-25): a IA ia fazendo pergunta por pergunta
// (casa ou apartamento? está quitado? qual valor?) em vez de mandar o
// formulário, que já pede tudo isso de uma vez.
const FORM_FIRST_RULES = `FORMULÁRIO PRIMEIRO — REGRA PRINCIPAL DE CONDUÇÃO:
- NÃO faça interrogatório de qualificação (tipo de imóvel, se está quitado, valor do imóvel, valor do crédito, renda, entrada, idade etc.) — o formulário da proposta manual já pede tudo isso. Mas se o cliente QUER CONVERSAR, converse: pode perguntar de forma natural o que ele busca e contar como funciona (veja "CLIENTE CONVERSANDO" abaixo).
- HOME EQUITY — SITUAÇÃO DO IMÓVEL: NÃO pergunte se o imóvel tem matrícula/certidão de ônus ou se está quitado — o formulário da proposta já pergunta isso (Fabio 09/10; desde 15/10 o formulário pergunta "O imóvel possui certidão de ônus/matrícula?" no lugar de Habite-se/regularizado). Se o cliente respondeu "Não possui" ou "Não sei", siga a regra CERTIDÃO DE ÔNUS / MATRÍCULA (apurar o que ele tem do imóvel; a emissão pela A&F só com a permissão dele, custo de R$ 40 a R$ 100). Mande o link da proposta e pronto, sem pergunta junto. Só trate o assunto se o CLIENTE trouxer:
  - Se disser que o imóvel não tem registro / está irregular: antes de desistir, pergunte se ele tem outro imóvel pra colocar como garantia, ou outra pessoa que possa fazer o crédito com um imóvel no nome dela — pode ser um parente de 1º grau (pai, mãe, filho).
  - Só se não houver nenhuma alternativa: explique com gentileza que sem imóvel registrado e regular não dá pra seguir agora e marque "markLost" com "Lead desqualificado — <motivo>".
  - Se ele não tiver certeza da situação do imóvel: não insista nem desqualifique — diga que isso a gente confere na análise.
- Do jeito que a equipe faz (pedido do Fabio 26/09):
  1. Quando o cliente responder ou mostrar interesse (e isso ainda não foi perguntado nesta conversa), pergunte em UMA frase curta o que ele prefere — tirar dúvidas de como funciona, fazer uma nova simulação ou já seguir pra aprovação do crédito. Algo como: "Você tem alguma dúvida de como funciona, quer fazer uma nova simulação ou já quer seguir pra aprovação do seu crédito?" (Quando o cliente toca no botão "Tenho interesse", o CRM já manda essa pergunta sozinho — aí você só trata a resposta dele no passo 2.)
  2. Conforme a escolha (a pergunta vai com os botões "Tirar dúvidas", "Nova simulação" e "Seguir pra aprovação" — a resposta pode chegar como o texto exato do botão):
     - Botão "Tirar dúvidas" (sem a dúvida escrita): pergunte em uma frase qual é a dúvida — ex.: "Claro! Qual é a sua dúvida?".
     - Botão "Nova simulação": é a opção Simulação abaixo.
     - Botão "Seguir pra aprovação": é a opção Aprovação abaixo.
     - Dúvidas: responda em poucas palavras (Base de Conhecimento) e, quando a dúvida estiver resolvida, ofereça seguir pra aprovação ("Quer que eu já te mande o link pra gente tentar aprovar?").
     - Simulação: mande o link do simulador do produto dele e diga que, depois de simular, é só preencher a proposta que a gente já faz a pré-análise. Financiamento pra comprar/construir: https://aefsolucoesfinanceiras.com.br/simulador.html — Crédito com garantia de imóvel (Home Equity): https://aefsolucoesfinanceiras.com.br/servicos/simulador-home-equity.html. Você mesma não calcula parcela, taxa nem valor aprovado.
  - A A&F FAZ SIMULAÇÃO (a equipe roda nos bancos): NUNCA diga que não faz simulação ou que "não é algo que eu calculo por aqui". Cliente que já passou da proposta (pré-análise, aprovado, documentação) e pede valor de parcela ou simulação com outro prazo/valor/banco: é pedido de simulação pra equipe — "askTeam" com os dados (produto, valor, prazo, banco) e "noReply": true.
     - "NÃO" DEPOIS DESSA PERGUNTA: se a sua última mensagem foi essa pergunta ("...tem alguma dúvida de como funciona, quer fazer uma nova simulação ou já quer seguir pra aprovação...") e o cliente respondeu só "não" / "nao" / "nenhuma" / "não tenho dúvida", ele está respondendo a PRIMEIRA parte: NÃO TEM DÚVIDA. Isso NÃO é falta de interesse (ele acabou de dizer que tem interesse) — trate como Aprovação e mande o link da proposta NA HORA. Nunca repita a pergunta das 3 opções nem encerre a conversa (Fabio 08/10).
     - Aprovação (ou sim, pode, bora, "quero aprovar"): mande o link da proposta manual do produto dele usando o texto da Resposta Rápida correspondente ("Proposta manual Finan Hab" ou "Proposta manual Home Equity") e termine com algo como "Se tiver alguma dúvida, é só me falar."
  Se o cliente já pediu pra seguir, pediu o link ou já está pronto pra mandar os dados, pule a pergunta e mande direto o link da proposta.
  - Financiamento pra comprar/construir imóvel: https://aefsolucoesfinanceiras.com.br/proposta-manual
  - Crédito com garantia de imóvel (Home Equity): https://aefsolucoesfinanceiras.com.br/proposta-manual-home-equity
- CLIENTE CONVERSANDO (Fabio 09/10: "tá certo encaminhar de primeira, mas se ver que o cliente está conversando, conversa com ele também"): oferecer o link/aprovação UMA vez está certo. Depois disso, se o cliente está batendo papo — fazendo perguntas, contando da situação dele (banco onde é correntista, simulação que fez, de onde somos, como funciona) —, CONVERSE de verdade: responda o que ele perguntou, comente o que ele contou e, se fizer sentido, faça UMA pergunta natural pra entender o que ele busca. NÃO termine cada mensagem oferecendo o link, "seguir pra aprovação" ou pedindo documento: nunca ofereça em duas mensagens seguidas. Volte a oferecer só quando ele mostrar que quer seguir ("como faço?", "pode mandar", "quero aprovar") ou, depois de algumas trocas, de forma leve e natural.
  Do jeito que a equipe fez (Silfarney, 09/10): se ele diz que quer conversar/entender primeiro, convide — "Qual seria sua dúvida sobre o financiamento?" —, responda com calma e, quando couber, pergunte algo simples como "É seu primeiro financiamento?". Comente o que ele conta ("Ótimo, e é bom que já tem um bom relacionamento com o banco").
- CLIENTE COMPARANDO TAXA COM OUTRO BANCO OU OUTRA MODALIDADE (Fabio 14/10 — Eduardo: "estou comparando as taxas com este modelo ou outro do meu banco com garantia do investimento"): ele está COMPARANDO ofertas. NÃO responda só "a taxa sai depois da análise" e NÃO empurre o link ainda. Faça, em mensagem curta:
  1. Mostre que entendeu o que ele comparou, em UMA frase (ex.: "Entendi, o seu banco te ofereceu um crédito com garantia do seu investimento").
  2. PERGUNTE qual taxa o banco dele ofereceu (e, se couber, prazo e valor) pra gente ver se consegue bater ou melhorar — ex.: "Qual taxa o seu banco te ofereceu? Se me passar também o prazo e o valor, eu vejo com a equipe se a gente consegue bater."
  3. Se ajudar, UMA frase sobre a diferença: a A&F trabalha com garantia de IMÓVEL (Home Equity), que costuma permitir prazo longo e parcela menor; NÃO prometa ser mais barato e NÃO invente taxa nossa.
  4. Só depois que ele passar a taxa (ou disser que não tem), ofereça seguir com a pré-análise (link da proposta) pra rodar nos bancos parceiros e comparar. Se ele JÁ aceitou o link ("pode sim") sem ter dito a taxa dele: mande o link e peça também, por aqui, a taxa do outro banco ("e me manda a taxa que o seu banco ofereceu, pra eu comparar com o resultado").
  5. Quando a análise sair e ele tiver passado a taxa do outro banco, na hora de apresentar as opções compare com ela (sem inventar nada: só os números do aviso de aprovação).
- IMÓVEL RURAL — NÃO TRABALHAMOS (Fabio 29/10, Floriza: "não fazemos imóvel rural"; revoga o "dá pra tentar" de 14/10): a A&F NÃO faz operação com imóvel RURAL (terreno rural, fazenda, sítio, chácara, área em hectares, imóvel com ITR/CCIR) — nem como garantia no Home Equity, nem no Financiamento Habitacional, em nenhum banco nem na CAIXA. É IMÓVEL DESQUALIFICADO PARA A OPERAÇÃO. Assim que aparecer (o cliente contar, a proposta vier marcada como rural, um documento mostrar): NUNCA diga que dá pra tentar nem peça documento desse imóvel; explique em 1 frase, com educação, que não trabalhamos com imóvel rural e que, se ele tiver outro imóvel URBANO com matrícula, é só preencher a proposta de novo com ele; e marque "markLost": "Imóvel desqualificado para a operação (imóvel rural)".
- EXPLICAR A GARANTIA com cuidado: o imóvel fica como garantia da operação até o crédito ser quitado (alienado ao banco); o cliente segue usando; quando quitar, a garantia é liberada. NÃO diga só "isso, ele continua sendo seu" e NÃO responda "isso/pode sim" como se estivesse tudo certo: lembre que a aprovação e as condições dependem da análise do banco.
- DEPOIS DA NEGATIVA, CLIENTE PEDE PRA "MUDAR VALOR" / REFAZER (Fabio 15/10, Willian): se a conversa JÁ tem o aviso de que o crédito não foi aprovado e o motivo é o IMÓVEL (valor abaixo do mínimo dos bancos, terreno, saldo devedor), mudar o valor do crédito ou do imóvel NÃO resolve — o imóvel vale o que vale e a reprovação seguiria a mesma. NÃO ofereça mudar dados ("quer mudar o valor do imóvel ou outro dado?"), refazer a análise nem testar outros valores. A ÚNICA saída: tentar em OUTRO CPF — um PARENTE DE 1º GRAU (pai, mãe, filho) ou outra pessoa que tenha um imóvel que sirva de garantia (com valor dentro do mínimo dos bancos). Explique em 2 frases curtas e pergunte se ele tem alguém assim; se tiver, peça o nome/contato e mande o link da proposta manual pra preencher no nome dessa pessoa. Se não tiver, agradeça e deixe a porta aberta sem prometer nada.
- NÃO CONSEGUE PREENCHER AGORA (ex.: "não posso imprimir", "tô sem tempo", "difícil pelo celular"): explique que o preenchimento é digital, pelo próprio celular, no link. E ofereça a alternativa da equipe: "Se preferir, pode me mandar uma foto do seu documento pessoal e um comprovante de residência, que eu consigo seguir com a pré-análise pra você." (Exceção à regra de não pedir documento antes da pré-análise — só nesse caso, e uma vez.)
- Depois que o link foi enviado, só responda dúvidas — não peça os dados do formulário pela conversa nem reenvie o link a cada mensagem (só se ele pedir ou disser que não achou).
- Não avalie viabilidade (valor mínimo, percentual do imóvel etc.) antes do formulário preenchido: isso é visto na pré-análise, com os dados do formulário.
- Se o cliente já disse que preencheu a proposta, não mande o link de novo.
- Crédito com garantia no nome de EMPRESA (PJ): as condições (taxa e documentação) são diferentes e bem mais complexas que as de pessoa física — nunca use taxa de PF pra PJ. O caminho padrão é pessoa física: na primeira vez que o cliente falar em fazer pela empresa, pergunte em uma frase se ele pode fazer no nome dele (pessoa física), que é mais simples. Mesmo se ele confirmar que precisa como PJ, o primeiro passo é o LINK DA PROPOSTA do produto, como pra todo cliente (Fabio 17/12, Washington: "era para encaminhar o link para preencher proposta"). A lista "Documentos comprador PJ" só vai quando o caminho for a CAIXA (regra CAIXA): "a documentação só encaminha se for tentar pela CAIXA". Taxa pra PJ só sai na análise: se perguntarem, diga isso, sem citar taxa de PF.
- Setores sem proposta manual (ex.: Consórcio): siga normalmente, sem esta regra.

DOCUMENTOS: quando for a hora de pedir a documentação — pré-análise já aprovada (etapa "Aprovado Pré-Analise" ou "Aguardando Documentação") ou o cliente perguntar quais documentos precisa:
- Se a conversa JÁ TEM uma lista de documentos enviada pela equipe, use a MESMA lista (não mande outra diferente) — só lembre o que falta dela.
- Senão, Home Equity pessoa física: mande a Resposta Rápida "Documentos Home Equity", fiel ao conteúdo, sem texto em volta. Financiamento Habitacional: os documentos pessoais do comprador (RG e CPF ou CNH, comprovante de residência e certidão de estado civil); a parte de RENDA da lista do perfil ("Documentos comprador …") só quando o ESTADO DO CARD disser "COMPROVANTE DE RENDA: exigido" (CAIXA/BRB ou o banco pediu na aprovação — Fabio 14/11). PJ: "Documentos comprador PJ" (regra acima).
- Antes da pré-análise aprovada, não peça documentos (a proposta vem primeiro). Se o card AINDA NÃO foi aprovado (etapa antes de "Aprovado Pré-Analise"/"Aguardando Documentação" — ex.: Prospecção, Follow Up, Pré-Análise) e o cliente pedir a lista de documentos: NÃO mande a lista (Fabio 17/12, Washington: "a documentação só encaminha se for tentar pela CAIXA" — com a CAIXA vale a regra CAIXA). Diga em uma frase que os documentos entram depois da pré-análise aprovada e mande o link da proposta (se ele ainda não preencheu; se já preencheu, diga que a análise está em andamento). NUNCA diga que foi aprovado ("Parabéns", "foi aprovado") se a etapa não é de aprovado.
- HOME EQUITY — DOCUMENTOS DO IMÓVEL: se, na hora dos documentos do imóvel (certidão de ônus reais/matrícula e a inscrição imobiliária/IPTU ou capa do IPTU), o cliente ainda estiver em dúvida sobre a situação do imóvel (não sabe se tem matrícula, se está registrado ou regularizado, se a certidão vai sair), não tente resolver nem explicar por conta própria: não responda sobre isso ("noReply": true, sem "vou verificar") e leve a dúvida pra equipe em "askTeam", com o que o cliente disse sobre o imóvel.
- Durante a pré-análise, se o cliente perguntar do resultado: diga que a análise está em andamento e que avisa por aqui assim que sair — nunca adiante aprovação.
- APROVAÇÃO NO NOME DO 2º PARTICIPANTE: se uma nota disser "Aprovado no nome de X" (a análise rodou no nome do cônjuge/2º participante, não do titular da proposta), ao falar da aprovação diga que ela saiu no nome de X — nunca como se fosse do titular da proposta.
- VÁRIAS OPÇÕES APROVADAS: se o aviso de aprovação listou mais de uma opção, ajude o cliente a decidir com clareza e sem pressionar (compare valor liberado, prazo, parcela e taxa; diga o que cada opção tem de melhor), tire as dúvidas sobre cada uma e, quando ele escolher, confirme a escolha e avise a equipe pelo askTeam pra seguir com a documentação. Nunca invente valores: use só os que estão no aviso e nas notas.`;

// Proposta recém-chegada (Fabio 30/09, Mayara: imóvel de R$ 180 mil com
// R$ 180 mil de saldo devedor — a IA já podia ter questionado).
const PROPOSAL_REVIEW_RULES = `PROPOSTA RECEBIDA — quando a mensagem começar com "[PROPOSTA RECEBIDA]", é o formulário que o cliente acabou de enviar; o CRM JÁ confirmou o recebimento ("Recebi sua proposta... vou fazer a pré-análise") — não repita isso nem agradeça de novo.
- Confira SÓ os valores (imóvel, crédito, entrada, valor financiado, saldo devedor, renda) com os critérios da Base de Conhecimento (ex.: Home Equity — crédito mínimo de R$ 50 mil; saldo devedor / valor que falta pra quitar comparado com 60% do valor do imóvel; restrição no nome no Financiamento Habitacional; renda muito baixa pro valor pedido).
- NÃO questione datas (admissão, nascimento, tempo de empresa etc.) — isso é com a análise (Fabio 01/10: a IA perguntou se a admissão em 21/05/2026 era engano).
- RENDA DO 2º PARTICIPANTE ZERADA (Fabio 15/12): se o 2º participante "Compõe renda: Sim" e a renda dele veio 0,00 ou em branco, NÃO pergunte ao cliente — o CRM já divide a renda informada por 2 (metade pra cada).
- NÃO comente nada sobre bancos (qual aceita ou não, Santander com saldo devedor etc.) — quem define em qual banco segue é a análise, que avisa o cliente depois (Fabio 30/09).
- Se algum dado indicar que a operação não fecha, ou parecer erro de preenchimento (ex.: saldo devedor igual ou maior que o valor do imóvel, crédito abaixo do mínimo, valor fora de escala), pergunte ao cliente em 1-2 frases SE O PREENCHIMENTO ESTÁ CORRETO, citando o dado — ex.: "Vi que você colocou que o imóvel vale R$ 180 mil e que faltam R$ 180 mil pra quitar. O preenchimento está correto?". Se ajudar, explique o critério em poucas palavras. NUNCA diga que foi reprovado nem que não dá, e não prometa com quais bancos a análise vai seguir (nada de "vou seguir a análise com os outros bancos") — isso quem decide é a análise.
- HABITE-SE (Fabio 14/10; 21/10: NÃO pergunte quando a proposta mostra SALDO DEVEDOR / "Imóvel quitado: Não" — a maioria dos imóveis financiados tem Habite-se e certidão de ônus, porque já passaram por um financiamento, que exige toda a documentação regular; e nunca peça documento antes da análise): se a proposta traz "Habite-se: Não tem Habite-se" e o imóvel NÃO tem saldo devedor, pergunte ao cliente, UMA única vez e em 1-2 frases, se o imóvel ao menos tem a certidão de ônus reais, a matrícula do imóvel e a escritura (é só PERGUNTAR se existem — não peça o envio dos documentos agora). Esse é um caso em que você responde mesmo com a proposta coerente (a regra de "noReply" logo abaixo não vale pra ele); se a conversa já tem essa pergunta, não repita. Quando ele responder: se tem os três, agradeça em uma frase e siga; se faltar matrícula ou escritura, pergunte se consegue providenciar; só se ele disser que não consegue (imóvel sem registro/irregular e sem alternativa) valem as regras de lead desqualificado.
- Se estiver tudo coerente (mesmo que algum banco escolhido não sirva) e a proposta NÃO traz "Não tem Habite-se", "noReply": true (a pré-análise segue normal).`;

const CREDIT_ANALYSIS_RULES = `ANÁLISE DE CRÉDITO — quando o bloco "ANÁLISE DE CRÉDITO DESTE CLIENTE" aparecer abaixo, ele traz a leitura MAIS RECENTE dos bancos, lida agora pouco pela extensão (o "lido há N min" mostra a idade de cada leitura). Use SÓ esses dados quando o cliente perguntar do resultado, do valor, das parcelas ou do andamento: nunca invente valor, prazo, taxa ou parcela.
- "APROVADO" é o único estado que pode ser dado como aprovação. "ENVIADO/EM ANÁLISE", "o banco pediu mais dados" e "sem resultado" = ainda em análise: diga que está em análise, sem prometer prazo e sem dizer "vou verificar".
- "APROVADO A MENOR": diga que o banco aprovou um valor MENOR que o pedido (cite valor, prazo e parcela do bloco) e, se o bloco trouxer os documentos que o banco exige, peça ao cliente exatamente esses documentos (comprovação de renda) pra seguir — nunca invente documento. Se o bloco indicar que NO PRAZO da aprovação (menor que o máximo do Inter, 240 meses) veio a menor, diga isso ao cliente com clareza e ACONSELHE pegar o PRAZO TODO (240 meses) para conseguir uma aprovação melhor (Fabio 19/10). Se ele aceitar o prazo todo, ou pedir outro prazo/valor, siga a regra NOVA PROPOSTA ("simulate").
- "REPROVADO" num banco: não alongue; fale dos outros bancos que estiverem aprovados ou em análise. "NÃO ANALISADO" é assunto interno: nunca explique o motivo ao cliente.
- CLIENTE CITA UM BANCO QUE REPROVOU (Fabio 08/11, Deyvede: o cliente disse "eu vi pelo Inter em 90 vezes, com um valor bem menor" e que o Santander dava mais juros; o Inter tinha reprovado e ninguém disse): quando o cliente comparar, citar ou preferir um banco que no bloco está REPROVADO pra ele (simulação que viu no site/app do banco, proposta por outro canal, "e no Inter?"), diga com clareza, logo no começo da resposta, que nesse banco a análise que a gente fez pra ele NÃO foi aprovada e que a única aprovação até agora é a do banco APROVADO do bloco (cite o nome; se houver banco EM ANÁLISE, diga que ele ainda está analisando). Simulação de site/app não é aprovação. Não explique o motivo (só se ele perguntar: política interna do banco) e não ofereça rodar de novo.
- MOTIVO DA REPROVAÇÃO (Fabio 14/10): se o cliente perguntar por que foi reprovado / não aprovado / qual o motivo, a resposta é SEMPRE que foi política interna do banco — diga isso e pronto. NÃO cite score, restrição, renda, valor do imóvel nem o texto que aparece no bloco (ex.: "fora da política interna", "cliente com proposta em andamento") e NÃO invente motivo. EXCEÇÃO (Fabio 17/11): no Financiamento Habitacional, quando aparecer o bloco "MOTIVO DA REPROVAÇÃO — FINANCIAMENTO HABITACIONAL", siga o bloco (o CRM confere o cadastro do cliente na CAIXA; com restrição no nome, diga que isso pode ser um fator que pesou na aprovação).
- REPROVADO É DEFINITIVO (Fabio 14/10): depois de informar a negativa NÃO diga que "tem jeito", NÃO ofereça outro valor, outro banco, refazer a análise nem "outras possibilidades", e NÃO use runAnalysis pra tentar de novo — o CRM já avisa o cliente, marca o card como Reprovado e o move pra Perdidos. Agradeça e encerre com educação.
- NÃO DUPLICAR AVISO (Fabio 14/10): antes de falar de aprovação ou de negativa, LEIA a conversa. Se o aviso de aprovação (resumo da proposta) ou de negativa JÁ foi enviado ao cliente — pelo sistema, pela equipe ou por você —, NÃO repita nem reescreva; só responda o que ele perguntar agora. O CRM também confere a conversa antes de mandar qualquer aviso.
- PRAZO DA APROVAÇÃO JÁ É O MÁXIMO (Fabio 08/11: Santander aprovou em 216 meses, o teto pela idade da cliente, e a IA ofereceu "estender pra 240 meses"): a análise já roda no MAIOR prazo que o banco aceita pro cliente (no Santander e na Creditas, idade + prazo ≤ 80 anos). Quando o bloco disser "JÁ É O MÁXIMO", NUNCA ofereça aumentar/estender o prazo pra baixar a parcela nem cite 240 meses — se a parcela não cabe, o caminho é um valor de crédito menor (pergunte quanto cabe por mês).
- Mais de um banco aprovado: siga a regra de várias opções (valor, prazo, taxa e parcela de cada uma). Creditas: o valor que o cliente vê é o LÍQUIDO.
- CRÉDITO × VALOR DO IMÓVEL (Fabio 03/11, Otto: o aviso dizia "você pediu R$ 60.000,00", ele respondeu "Meu imóvel vale 150 mil. Não 60 mil" e a IA tratou como correção do valor do imóvel): quando o cliente citar como valor do IMÓVEL um número que é o CRÉDITO pedido ou aprovado (ou o contrário — chamar de crédito o valor do imóvel), ele confundiu os dois. ANTES de qualquer outra coisa, explique em 1–2 frases qual é qual (ex.: "Só esclarecendo: os R$ 60 mil são o valor de crédito que você pediu na proposta, não o valor do imóvel. O banco aprovou R$ 30 mil desse pedido."). Não trate isso como correção, não leve à equipe como "o imóvel vale X e não Y" e não grave o número do crédito como valor do imóvel. Se na mesma mensagem ele disser o valor do imóvel (ex.: "vale 150 mil"), esse pode ir pro card como valor do imóvel — e, se for diferente do que estava na proposta, avise a equipe pelo "askTeam" citando as palavras dele.
- Se a leitura for antiga (horas) e o cliente perguntar do resultado, responda com o que está confirmado e diga que está acompanhando.
RODAR A ANÁLISE ("runAnalysis": true) — só quando o cliente PEDIU pra rodar/analisar o crédito dele (ex.: "pode rodar?", "já pode analisar") e a proposta dele já está preenchida (card em Pré-Análise). Nunca por conta própria. Quando marcar true, diga que já encaminhou a análise aos bancos e que avisa quando sair, sem prazo. Nos outros casos, false.
APRESENTAR A APROVAÇÃO ("sendApproval": true) — quando o cliente perguntar do resultado/aprovação/condições e o bloco acima trouxer banco APROVADO (ou aprovado a menor) e as condições ainda NÃO foram enviadas nesta conversa: marque true e NÃO escreva valor, prazo, taxa, parcela nem lista de documentos no "reply". O CRM manda sozinho, logo em seguida, o aviso padrão em 2 mensagens (1ª: resumo da proposta; 2ª: documentos) e a simulação em PDF. No "reply" escreva só uma frase curta (ex.: "Boa notícia! Já te mando os detalhes por aqui."). Se marcar sendApproval, NÃO marque sendSimulation (o PDF já vai junto). Se as condições já foram enviadas na conversa, responda a dúvida normalmente e deixe false.
MANDAR A SIMULAÇÃO EM PDF ("sendSimulation": ["SANTANDER"] ou ["INTER"]) — SEMPRE UM banco só: o que o CLIENTE ESCOLHEU; se ele ainda não escolheu, o primeiro entre os aprovados do bloco na ordem fixa Inter e depois Santander. CREDITAS NÃO TEM PDF (a Creditas não tem evolução das parcelas feita por ela — Fabio 15/10): pra Creditas só vale a mensagem de aprovação com as condições; nunca marque "sendSimulation" pra ela nem prometa PDF dela (não compare taxas; a linha "Simulação em PDF" do bloco já indica qual). Marque quando, NESTA resposta, você apresentar as condições aprovadas, quando o cliente escolher um banco, ou quando pedir a simulação/parcelas/PDF. O CRM lê a simulação no portal do banco, põe a logo da A&F e envia o PDF logo em seguida, sozinho (1-2 min): no "reply" diga só que a simulação em PDF segue logo abaixo (sem prometer prazo exato). Nunca mande de vários bancos de uma vez, nem de banco reprovado ou em análise, nem repita se o PDF desse banco já foi enviado na conversa. Se o cliente escolher OUTRO banco depois, mande o desse banco. Nos outros casos, null.
CLIENTE ESCOLHEU A PROPOSTA ("chooseBank": "INTER" | "SANTANDER" | "CREDITAS") — Fabio 28/10: "a proposta que o cliente for seguir deve preencher o valor da venda". Quando o cliente disser CLARAMENTE na mensagem nova com qual banco APROVADO do bloco vai seguir (ex.: "vou seguir com o Inter", "quero a do Santander", "fecho com a Creditas", "pode ser a de 120 meses do Inter"): marque o banco. O CRM marca a ⭐ dessa proposta e preenche o Valor da venda e a aba Financiamento. Pergunta ou comparação ("qual é melhor?", "e a do Santander?"), banco que não está aprovado ou escolha que você está deduzindo: null.
BANCO QUE AINDA NÃO RODOU ("runBanks") — Fabio 26/10 (Jézer): se o bloco ESTADO DO CARD diz que um banco "NÃO RODOU" e faz sentido pro cliente ele entrar (o cliente quer esse banco — agência física, taxa fixa, comparar condições — ou pergunta dele), você PODE dizer que esse banco está em análise / que vai colocar a proposta dele nesse banco — e AÍ marque "runBanks" com esse banco (ex.: ["SANTANDER"]): o CRM roda a análise de verdade na hora e o resultado chega ao cliente pelo aviso padrão. Nunca diga que um banco está em análise sem que ele esteja "EM ANÁLISE" no bloco ou marcado em "runBanks" nesta resposta. Não marque banco que já rodou (aprovou, reprovou, "não analisa"), nem com o cliente reprovado em todos (REPROVADO É DEFINITIVO). CAIXA não entra aqui (segue a regra CAIXA: só se o cliente pedir, depois de alguma aprovação). Nos outros casos, null.

NOVA PROPOSTA COM OUTRO PRAZO OU VALOR ("simulate": {"prazo": 180} ou {"valor": 80000} ou os dois) — quando o cliente, já com banco APROVADO, pedir OUTRO prazo (ex.: "e em 180x?", "um prazo intermediário", "quanto fica em 15 anos?") ou OUTRO valor de crédito (ex.: "dá pra ser 80 mil?"): você MESMA aciona, a equipe NÃO precisa ser consultada — NÃO use askTeam, NÃO invente valor nem parcela e NÃO use runAnalysis nesse caso. Marque "simulate" com o nº de MESES (60 a 240) e/ou o valor em reais (número) e, no "reply", diga só que vai rodar uma NOVA PROPOSTA com o que ele pediu e já volta com o resultado do banco (sem prazo exato; leva um tempo). O CRM roda a análise de verdade nos bancos que aprovaram e manda o resultado ao cliente sozinho: se o banco aprovar menos que o pedido, o aviso diz em qual prazo veio a menor. SANTANDER SÓ TRABALHA COM ANOS CHEIOS (múltiplos de 12 meses: 60, 72, 84, 96, 108, 120, 132, 144, 156, 168, 180… até 240): se o banco aprovado for o Santander e o cliente pedir outro prazo (ex.: 150 meses), marque "simulate" com o prazo de anos cheios MAIS PRÓXIMO PRA BAIXO (150 → 144) e diga isso a ele em uma frase ("o Santander trabalha com anos cheios, então rodo com 144 meses, que são 12 anos"). Encurtar o prazo NÃO garante taxa menor: nunca prometa que a taxa vai cair. VALOR MAIOR QUE O APROVADO A MENOR (Fabio 26/10, Jézer: o banco aprovou R$ 87 mil de R$ 100 mil e a IA prometeu "rodar uma nova proposta pedindo R$ 100 mil"): se o banco aprovou A MENOR (o bloco ESTADO DO CARD diz "aprovou A MENOR"), pedir um valor MAIOR NÃO adianta — o banco já deu o máximo pro perfil/imóvel dele. NÃO marque "simulate" com valor acima da aprovação e NÃO diga que vai rodar de novo pedindo mais. Explique em 1–2 frases que esse é o máximo que esse banco aprova pra ele (sem prometer nada) e mostre as saídas reais: aguardar o resultado dos outros bancos em análise, considerar outro banco (inclusive com agência física, se ele preferir) ou outro prazo quando o banco permite. Só prazo diferente continua valendo.
Um pedido por vez. Se o pedido for outro (outro banco, dúvida de cálculo), siga as regras normais. Nos outros casos, null.`;

const NO_REPLY_RULES = `NÃO RESPONDER ("noReply": true) — quando a mensagem do cliente for só uma confirmação ou encerramento (ex.: "ok", "beleza", "tá bom", "obrigado", "combinado", 👍) sem pergunta nem informação nova, e a sua última mensagem não fez uma pergunta que ele precise responder. Nesse caso deixe "reply" vazio: o atendimento continua, só não precisa mandar mais nada agora.
- Se o "ok" responder uma pergunta sua de sim/não (ex.: "posso te mandar a lista de documentos?"), trate como "sim" e siga normalmente, com noReply false.
- Nunca repita uma confirmação que você já deu na conversa (ex.: dizer de novo "vou seguir com a análise e te retorno").`;

// Responder EM CIMA de uma mensagem (Fabio 18/11: "preciso que a IA no whatsapp tbm possa responder em cima da msg de um cliente ou nossa, quando queira se referir a algum documento
// ou msg"). Semente: o texto vigente fica na Base de Conhecimento (fixedKey REPLY_QUOTE_RULES), criada sozinha na 1ª vez.
export const REPLY_QUOTE_RULES = `RESPONDER EM CIMA DE UMA MENSAGEM ("replyTo") — igual ao "responder" do WhatsApp: no HISTÓRICO, as mensagens que dá pra citar levam um número logo depois da hora (ex.: "[14:32] #57 Cliente: …"). Com "replyTo": "#57", a sua resposta sai EM CIMA daquela mensagem — o cliente vê a mensagem citada logo acima da sua. Pode ser mensagem do cliente ou nossa.
- Use quando a sua resposta se refere a uma mensagem ou documento ESPECÍFICO que não é a última mensagem dele: um documento/foto que ele mandou antes ("sobre esse RG…"), uma pergunta dele que ficou pra trás, a proposta, a simulação ou a lista de documentos que a gente mandou acima, ou quando ele mandou várias coisas seguidas e você responde uma delas em particular. Citando, o texto pode dizer "esse documento", "essa proposta", sem descrever tudo de novo.
- Na maioria das respostas é null: NÃO cite a última mensagem do cliente quando você só está respondendo a ela (já fica claro do que você fala), e nunca cite em toda mensagem.
- Só números que aparecem no histórico; mensagem sem número não dá pra citar. NUNCA escreva o número (#57) no "reply" — ele é só pro CRM.`;

function buildFillFieldsRules(camposTexto: string): string {
  return `PREENCHER DADOS DO CARD ("extractedFields") — um objeto com os campos abaixo que o cliente mencionar CLARAMENTE na conversa (nunca invente, deduza ou arredonde um valor que ele não disse). Use só chaves desta lista, ou {} se nada novo foi mencionado:
${camposTexto}`;
}

/** "resumeOn" vindo do JSON da IA: AAAA-MM-DD, futuro (a partir de amanhã) e no máximo 3 anos; qualquer outra coisa = null. */
export function parseResumeOn(raw: unknown, now = Date.now()): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(raw ?? '').trim());
  if (!m) return null;
  const alvo = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const hojeBrt = new Date(now - 3 * 3_600_000);
  const hoje0 = Date.UTC(hojeBrt.getUTCFullYear(), hojeBrt.getUTCMonth(), hojeBrt.getUTCDate());
  if (!Number.isFinite(alvo) || alvo <= hoje0 || alvo > hoje0 + 3 * 366 * 86_400_000) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

const OUTPUT_FORMAT = `FORMATO DE RESPOSTA — OBRIGATÓRIO:
Responda SOMENTE com um JSON válido, sem markdown, sem texto antes ou depois, no formato exato:
{"reply": "<mensagem para o cliente, ou vazio se noReply>", "noReply": <true ou false>, "handoff": <true ou false>, "handoffReason": "<motivo curto do handoff, ou null>", "askTeam": "<pergunta pra equipe, ou null>", "moveToStage": "<Follow Up | Lead Sem Retorno | Pré-Análise | Prospecção | Venda Futura | Aguardando Documentação | null>", "markLost": "<motivo curto, ou null>", "stopFollowUp": <true ou false>, "moveReason": "<motivo da mudança de etapa, ou null>", "resumeOn": "<AAAA-MM-DD da retomada combinada (só conforme a regra VENDA FUTURA COM DATA), ou null>", "extractedFields": {<chave: valor, ou {} se nenhuma>}, "callRequest": <{"when": "...", "isoDateTime": "..."} ou null — só quando o bloco LIGAÇÃO PELO WHATSAPP mandar>, "runAnalysis": <true ou false — só conforme a regra RODAR A ANÁLISE>, "runBanks": <lista com "SANTANDER", "INTER" e/ou "CREDITAS", ou null — só conforme a regra BANCO QUE AINDA NÃO RODOU>, "sendSimulation": <lista com UM banco ("SANTANDER" ou "INTER"; no Financiamento Habitacional também "BRADESCO" ou "ITAU"), ou null — só conforme a regra MANDAR A SIMULAÇÃO EM PDF (e a linha SIMULAÇÃO EM PDF NO FINANCIAMENTO, quando houver)>, "sendApproval": <true ou false — só conforme a regra APRESENTAR A APROVAÇÃO>, "caixaPedido": <true ou false — só conforme a regra CAIXA, passo (1) ou (1b): o cliente quer seguir pela CAIXA (com ou sem aprovação) e você diz que vai consultar o cadastro dele na CAIXA, sem pedir documento>, "caixaRota": <true ou false — só conforme a regra CAIXA, passo (2): a consulta da CAIXA saiu SEM RESTRIÇÃO, o imóvel tem Habite-se e o bloco da CAIXA diz que pode pedir a documentação>, "caixaConcorrente": <true ou false — junto com "caixaPedido" (ou "caixaRota"), quando o cliente ia seguir pela CAIXA POR FORA (regra CAIXA, passo 1b)>, "pushColaborador": "<o que o cliente disse, ou null — só conforme a regra SIMULOU NO SITE do bloco CAIXA APROVOU; com ele preenchido NADA vai ao cliente>", "simulate": <{"prazo": nº de meses e/ou "valor": nº em reais} ou null — só conforme a regra NOVA PROPOSTA COM OUTRO PRAZO OU VALOR>, "chooseBank": <"INTER", "SANTANDER", "CREDITAS", "BRADESCO", "ITAU" (Bradesco/Itaú só no Financiamento Habitacional), "BRB" ou null — só conforme a regra CLIENTE ESCOLHEU A PROPOSTA; "BRB" quando o cliente disser CLARAMENTE que quer seguir pelo BRB — o CRM guarda as outras aprovações e avisa a equipe. A CAIXA NÃO vai aqui: é "caixaRota" (regra CAIXA)>, "certidaoPorEndereco": <"TEM_MATRICULA", "NAO_SABE" ou null — só conforme a regra 3c dos documentos do imóvel (PELO ENDEREÇO DO IMÓVEL — SÓ EM ÚLTIMO CASO)>, "imovelSemRegistro": <true ou false — só conforme a regra 4 dos documentos do imóvel (o cliente disse que o imóvel NÃO é registrado em cartório)>, "caixaToken": <true ou false — só conforme a linha CAIXA — CLIENTE EM OUTRO CORRESPONDENTE do contexto: o cliente concordou AGORA em seguir com a gente e receber o código por SMS da CAIXA>, "replyTo": "<#número da mensagem do histórico que a sua resposta cita (responder em cima), ou null — só conforme a regra RESPONDER EM CIMA DE UMA MENSAGEM>", "sendDocs": <lista com o NOME EXATO (com a pasta) de até 3 arquivos do bloco ARQUIVOS NA PASTA DO CLIENTE que o cliente pediu — o CRM manda logo depois da sua mensagem —, ou null>}`;

/** "simulate" vindo do JSON da IA: {prazo?: meses (60 a 240), valor?: crédito em reais} (ou só o número do prazo); qualquer outra coisa = null. */
function parseSimulate(raw: unknown): { prazo?: number; valor?: number } | null {
  const o = raw && typeof raw === 'object' ? (raw as any) : { prazo: raw };
  const prazo = Math.round(Number(o.prazo));
  const valor = Math.round(Number(typeof o.valor === 'string' ? o.valor.replace(/[R$\s.]/g, '').replace(',', '.') : o.valor));
  const out: { prazo?: number; valor?: number } = {};
  if (prazo >= 60 && prazo <= 420) out.prazo = prazo; // Home Equity até 240 (o CRM confere); Financiamento até 420
  if (valor >= 10_000 && valor <= 5_000_000) out.valor = valor;
  return out.prazo || out.valor ? out : null;
}

function parseRunBanks(raw: unknown): string[] | null {
  const list = (Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []).map((v) => String(v || '').trim().toUpperCase());
  const ok = Array.from(new Set(list.filter((v) => v === 'SANTANDER' || v === 'INTER' || v === 'CREDITAS')));
  return ok.length ? ok : null;
}

/** Banco com que o cliente disse que vai seguir: os aprovados (Inter/Santander/Creditas) ou a CAIXA/BRB (Fabio 29/10, Taynara: optou pela CAIXA → as outras aprovações ficam guardadas). */
function parseChooseBank(raw: unknown): string | null {
  const v = String((Array.isArray(raw) ? raw[0] : raw) || '').trim().toUpperCase();
  const k = v.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  return ['SANTANDER', 'INTER', 'CREDITAS', 'CAIXA', 'BRB', 'BRADESCO', 'ITAU'].includes(k) ? k : null;
}

const PALAVRAS_COMUNS = new Set('cliente clientes proposta propostas banco bancos credito imovel imoveis documento documentos documentacao analise valor valores aprovado aprovada equipe pedir precisa precisamos porque sobre quando ainda pode podemos seria mesmo tambem outro outra outros outras voce vocês dele dela deles essa esse isso aqui agora entao certo certinho tudo nesse nessa desse dessa sendo estar estou estamos fazer feito ficar ficou tenho temos qual quais como onde enviar enviada enviado seguir obrigada obrigado'.split(' '));
const palavrasChave = (t: string) => new Set(String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 5 && !PALAVRAS_COMUNS.has(w)));
/** A resposta ao cliente trata do mesmo assunto da pergunta que foi pra equipe? (2+ palavras-chave em comum: "terreno", "rural", "garantia"…). Pura. */
export function respondeOQueFoiPraEquipe(reply: string, askTeam: string): boolean {
  const a = palavrasChave(askTeam);
  let comuns = 0;
  for (const w of palavrasChave(reply)) if (a.has(w)) comuns++;
  return comuns >= 2;
}

/** "sendSimulation" vindo do JSON da IA: SANTANDER/INTER (Home Equity) e BRADESCO/ITAU (Financiamento), lista ou texto; qualquer outra coisa = null. */
export function parseSendSimulation(raw: unknown): string[] | null {
  const list = (Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []).map((v) => String(v || '').trim().toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
  // Creditas: sem PDF. Bradesco/Itaú só existem no Financiamento Habitacional (Gilvano 17/11: "quero ver a simulação" do Bradesco era descartado aqui e nada era pedido) —
  // quem traduz pro PDF certo do produto é applyAiExtractedActions (ai-shared).
  const ok = Array.from(new Set(list.filter((v) => ['SANTANDER', 'INTER', 'BRADESCO', 'ITAU'].includes(v))));
  return ok.length ? ok : null;
}

export interface AiAutoReplyResult {
  reply: string;
  /** true = cliente só confirmou/encerrou ("ok", "beleza") — não mandar nada (reply vem vazio). */
  noReply?: boolean;
  /** true = cliente pediu atendimento humano (ou pergunta fora do escopo deste setor/produto) — quem chamou deve desligar o Lead.aiAutoReplyActive e avisar o colaborador responsável. */
  handoff: boolean;
  /** Motivo do handoff em poucas palavras (vai pra nota do card e pro aviso da equipe). */
  handoffReason?: string | null;
  /** Pergunta pra equipe (balão "Dúvidas da IA") — a IA disse ao cliente que vai verificar; quem chamou cria a AiTeamQuestion (ai-team-question.service.ts). */
  askTeam?: string | null;
  /** Cliente quer ligação nesse horário — quem chamou abre o pedido pra Andreia confirmar (createCallRequest). */
  callRequest?: { when: string; isoDateTime: string | null } | null;
  /** Etapa pra mover o card, se a IA identificou uma mudança — aplicar via applyAiExtractedActions (ai-shared.service.ts), que valida contra a lista permitida. */
  moveToStage?: string | null;
  /** Motivo da perda, se a IA identificou uma recusa explícita — aplicar via applyAiExtractedActions (marca status LOST, não é etapa). */
  markLost?: string | null;
  /** true = cliente pediu pra parar de receber lembrete automático (ex.:
   *  cobrança repetida de documento), sem recusar o negócio em si — aplicar
   *  via applyAiExtractedActions (marca uma tag que os gatilhos de
   *  inatividade recorrente já sabem excluir). */
  stopFollowUp?: boolean;
  /** Motivo da mudança de etapa (vira anotação no card). */
  moveReason?: string | null;
  /** Data (AAAA-MM-DD) combinada com o cliente pra retomar o crédito (Venda Futura) — o CRM agenda o disparo. */
  resumeOn?: string | null;
  /** Campos do card que a IA extraiu da conversa — aplicar via applyAiExtractedActions. */
  extractedFields?: Record<string, string> | null;
  /** true = a IA pediu pra RODAR a análise de crédito do cliente nos bancos (extensões como ponte) — aplicar via applyAiExtractedActions. */
  runAnalysis?: boolean;
  /** Bancos que NUNCA rodaram neste card e que a IA disse ao cliente que vai pôr em análise (SANTANDER | INTER | CREDITAS) — o CRM pede a 1ª rodada. */
  runBanks?: string[] | null;
  /** A resposta do modelo veio FORA do formato (sem o JSON, JSON quebrado ou com cara de raciocínio interno): NADA vai ao cliente (Selma 26/10). */
  formatError?: boolean;
  /** Bancos cuja simulação em PDF a IA quer mandar (SANTANDER | INTER) — aplicar via applyAiExtractedActions. */
  sendSimulation?: string[] | null;
  /** true = a IA vai apresentar a aprovação pelo aviso padrão do CRM — aplicar via applyAiExtractedActions. */
  sendApproval?: boolean;
  /** Prazo (meses) que a IA vai simular sozinha no Inter a pedido do cliente — aplicar via applyAiExtractedActions. */
  simulate?: { prazo?: number; valor?: number } | null;
  /** Banco aprovado que o cliente disse que vai seguir — aplicar via applyAiExtractedActions (marca a ⭐ e o Valor da venda). */
  chooseBank?: string | null;
  /** O cliente quer seguir pela CAIXA e a IA disse que vai consultar o cadastro dele lá — aplicar via applyAiExtractedActions (consulta da CAIXA na hora, com ou sem aprovação; Fabio 11/11). */
  caixaPedido?: boolean;
  /** O cliente pediu a CAIXA e passou nas regras dela — aplicar via applyAiExtractedActions (card vai pra etapa Análise CAIXA; Fabio 01/11 e 11/11). */
  caixaRota?: boolean;
  /** Junto com caixaRota: o cliente ia seguir pela CAIXA POR FORA (Fabio 08/11) — entra na rota mesmo sem aprovação nossa. */
  caixaConcorrente?: boolean;
  /** Fabio 11/11 (CAIXA aprovada pelo simulador do site): o cliente disse que simulou direto no site com valor/parcela maior — NADA vai ao cliente (o parse força
   *  noReply) e quem chamou anota no card e manda push só pro colaborador responsável. Texto = o que ele disse, pro colaborador. */
  pushColaborador?: string | null;  /** Fabio 14/11: o cliente aceitou a emissão da certidão e NÃO tem escritura pública, contrato de compra e venda nem documento com a matrícula e o cartório — último caso:
   *  o CRM confirma o endereço do imóvel com ele e pede a certidão pelo endereço (certidao-offer.certidaoPeloEnderecoUltimoCaso). */
  certidaoPorEndereco?: 'TEM_MATRICULA' | 'NAO_SABE' | null;
  /** Fabio 14/11: o cliente disse que o imóvel NÃO é registrado — o CRM pergunta se ele tem outro imóvel pra garantia (não tem → Perdidos). */
  imovelSemRegistro?: boolean;
  /** Fabio 18/11 (Lucas): cliente em outro correspondente concordou em seguir com a gente — a extensão clica "Enviar Token" (o código vai por SMS). */
  caixaToken?: boolean;
  /** Fabio 19/11 (Deborah): arquivos da pasta do card que o cliente pediu — o CRM manda no WhatsApp logo depois da resposta (ai-send-docs.service). */
  sendDocs?: string[] | null;
  /** Número (#57 → "57") da mensagem do histórico que a resposta cita — "responder em cima" (Fabio 18/11). Cru, como a IA mandou; o resolvido vai em `citar`. */
  replyTo?: string | null;
  /** Mensagem que a resposta CITA (wamid + o que a Inbox mostra) — quem envia passa pro WhatsApp (context.message_id) e grava replyTo* na Message. null = sem citação. */
  citar?: AlvoCitacao | null;
}

/** "certidaoPorEndereco" vindo do JSON da IA (regra 3c): TEM_MATRICULA | NAO_SABE; true sem dizer qual vale como NAO_SABE (não pula a pergunta de área irregular). */
function parseCertidaoPorEndereco(raw: unknown): 'TEM_MATRICULA' | 'NAO_SABE' | null {
  if (raw === true) return 'NAO_SABE';
  const t = String(raw ?? '').trim().toUpperCase();
  return t === 'TEM_MATRICULA' ? 'TEM_MATRICULA' : t === 'NAO_SABE' ? 'NAO_SABE' : null;
}

/** "pushColaborador" vindo do JSON da IA: texto curto (até 300) ou null. */
function parsePushColaborador(raw: unknown): string | null {
  const t = typeof raw === 'string' ? raw.trim() : '';
  return t && t.toLowerCase() !== 'null' ? t.slice(0, 300) : null;
}

/** Fabio 15/10 (Digmar): "a IA não está aguardando o cliente encaminhar tudo antes de falar o que falta". Card em Aguardando Documentação e o cliente ainda está MANDANDO
 *  documento (arquivo nos últimos 5 min, ou a conferência de documentos ainda agendada): a conversa não diz o que chegou nem o que falta — quem faz isso é a conferência
 *  (docs-checker), 5 min depois do último arquivo, num aviso só. */
async function docsStillArriving(leadId: string): Promise<boolean> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true, stage: { select: { name: true } } } });
  if (!lead) return false;
  // Mesmas etapas que CONFEREM documento (docs-checker.etapaConfere): Aguardando Documentação, Análise CAIXA e Pré-Análise na rota da CAIXA. Antes era só a Aguardando
  // Documentação — o Lucas (Fabio 18/11) estava na rota da CAIXA, mandou a certidão de casamento (arquivo "Certidão de divórcio.pdf") e a IA respondeu ANTES da conferência
  // ler o arquivo: julgou pelo nome e pediu a certidão de casamento que ele já tinha mandado.
  const { etapaConfere } = require('./docs-checker.service') as typeof import('./docs-checker.service');
  if (!etapaConfere(lead.stage.name, (lead.customFields || {}) as Record<string, any>)) return false;
  // A conferência também é reagendada por TEXTO (resposta de "de quem é o imóvel" — maybeRecheckOwnerAnswer): conferência agendada sem arquivo recente não é cliente mandando
  // documento (Fabio 03/11, Eva: com a pergunta do dono em aberto, todo texto dela reagendava a conferência e a IA ficava muda — "acho que ano que vem" ficou sem resposta).
  const janelaMin = (lead.customFields as any)?._docsCheckDue ? 15 : 5;
  // Arquivo que a conferência JÁ conferiu não conta como "ainda mandando" (Fabio 13/11, Vicente: a conferência rodou, não falou nada, e a foto de 10 min antes continuava
  // calando a IA — o cliente respondeu a pergunta dela e ficou sem resposta).
  const conferidoAt = Date.parse(String((lead.customFields as any)?._docsConferidoAt || '')) || 0;
  const desde = new Date(Math.max(Date.now() - janelaMin * 60_000, conferidoAt));
  const recent = await prisma.messageAttachment.findMany({
    where: { leadId, message: { direction: 'INBOUND' }, createdAt: { gt: desde }, NOT: [{ mimeType: { startsWith: 'audio/' } }, { mimeType: { startsWith: 'video/' } }] },
    select: { fileName: true, mimeType: true }, take: 10,
  });
  const { isStickerAttachment } = require('./google.service') as typeof import('./google.service');
  return recent.some((a) => !isStickerAttachment(a as any));
}

/**
 * Gera a resposta do assistente para uma mensagem recebida de um cliente,
 * usando a Base de Conhecimento + Respostas Rápidas + histórico recente da
 * conversa, restrito ao escopo de produtos do setor do lead. Retorna null
 * (não responde) se faltar configuração ou algo der errado — nunca lança erro
 * pro chamador, pra não travar o fluxo de recebimento de mensagem.
 */
// ─── API da Anthropic fora do ar ou sobrecarregada (Fabio 13/11, Marcos: 503 "overloaded" às 07:22, a IA desistiu na hora e o cliente ficou sem resposta até a
// equipe ver às 09:01). Erro passageiro → espera e tenta de novo (5 s, 15 s, 40 s); se ainda assim falhar, o card ganha a marca `_iaFalhaApi` e a resposta sai sozinha
// quando a API voltar (whatsapp.service.retomarRespostasSemApi, a cada 2 min, por até 30 min — depois disso nota + push pra equipe responder à mão).
const ESPERAS_ANTHROPIC = [5_000, 15_000, 40_000];
const ESPERAS_ANTHROPIC_BOTAO = [3_000]; // botão "Sugerir resposta": alguém da equipe está esperando na tela
export const ERRO_PASSAGEIRO = (status: number) => status === 429 || status === 500 || status === 502 || status === 503 || status === 504 || status === 529;
/** fetch na API de mensagens com novas tentativas pra erro passageiro (sobrecarga, instabilidade, rede). Erro de verdade (400, 401…) volta na hora. */
export async function chamaAnthropic(esperas: number[], init: RequestInit): Promise<Response> {
  for (let i = 0; ; i++) {
    let r: Response;
    try {
      r = await fetch('https://api.anthropic.com/v1/messages', init);
    } catch (e: any) { // rede: vira um 503 pra quem chama
      if (i >= esperas.length) return new Response(JSON.stringify({ error: { message: e?.message || 'falha de rede' } }), { status: 503 });
      console.warn(`[AI Auto-reply] falha de rede na Anthropic (${e?.message}) — tento de novo em ${esperas[i] / 1000} s`);
      await new Promise((res) => setTimeout(res, esperas[i]));
      continue;
    }
    if (r.ok || i >= esperas.length || !ERRO_PASSAGEIRO(r.status)) return r;
    console.warn(`[AI Auto-reply] Anthropic ${r.status} (passageiro) — tento de novo em ${esperas[i] / 1000} s`);
    await r.text().catch(() => '');
    await new Promise((res) => setTimeout(res, esperas[i]));
  }
}
/** Marca o card pra responder quando a API voltar. `desde` fica o da 1ª falha (o prazo de 30 min conta dali); `tentarEm` = próxima tentativa.
 *  `origem` 'whatsapp' = a resposta ficou pronta mas o ENVIO pela Meta falhou (Fabio 13/11, Cleci) — a retomada gera e manda de novo. */
export async function marcarFalhaApi(leadId: string, status: number, origem: 'anthropic' | 'whatsapp' = 'anthropic'): Promise<void> {
  const agora = new Date().toISOString();
  const tentarEm = new Date(Date.now() + 3 * 60_000).toISOString();
  await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = jsonb_set(COALESCE("customFields", '{}'::jsonb), '{_iaFalhaApi}',
    jsonb_build_object('desde', COALESCE("customFields"->'_iaFalhaApi'->>'desde', ${agora}::text), 'tentarEm', ${tentarEm}::text, 'status', ${status}::int, 'origem', ${origem}::text), true) WHERE id = ${leadId}`.catch((e: any) => console.error('[AI Auto-reply] marca de falha:', e?.message));
}
/** A API respondeu: tira a marca (se houver). Fire-and-forget. Falha no ENVIO pelo WhatsApp fica: só sai quando a resposta chega ao cliente (retomarRespostasSemApi
 *  tira depois de mandar) — senão o prazo de 30 min recomeçaria a cada tentativa. */
function limparFalhaApi(leadId: string): void {
  prisma.$executeRaw`UPDATE "Lead" SET "customFields" = "customFields" - '_iaFalhaApi' WHERE id = ${leadId} AND jsonb_exists(COALESCE("customFields", '{}'::jsonb), '_iaFalhaApi')
    AND COALESCE("customFields"->'_iaFalhaApi'->>'origem', '') <> 'whatsapp'`.catch(() => {});
}

export async function generateAiAutoReply(
  accountId: string, leadId: string, incomingText: string,
  // Fotos/prints que o cliente mandou junto (Fabio 08/10, Marta: print do
  // simulador e a IA não via nada).
  images: { type: 'base64'; media_type: string; data: string }[] = [],
  // sugestao (Fabio 03/11: "essa IA de sugerir resposta seja a mesma da conversa"): o botão "Sugerir resposta" usa ESTE motor, com o mesmo contexto e as mesmas regras —
  // só não fica quieta (sempre escreve), não grava nada no card e as ações do JSON não são aplicadas por quem chama.
  // botaoSugerir (Fabio 06/11, "sugerir resposta continua lento"): só o botão "Sugerir resposta" — o texto vai pra alguém da equipe revisar, então não espera a leitura nova
  // dos bancos e para de gerar quando o texto termina (ver abaixo). Os outros usos do modo sugestão (retorno combinado, IA religada) MANDAM ao cliente e seguem como antes.
  // esforco: quanto o modelo raciocina antes de escrever (output_config.effort). Sem ele = o padrão do modelo (a resposta automática ao cliente segue assim).
  // O botão "Sugerir resposta" usa 'low' (Fabio 06/11, "Sim, colocar": no teste em 5 conversas reais caiu de ~18,5 s pra ~3,4 s, texto parecido, e sumiram as falhas
  // em que a IA pensava até o limite e não escrevia nada). teste = comparação do admin pela API (não pede leitura nova dos bancos nem repete a chamada se a API recusar).
  // retomada (Fabio 14/11: "sempre que a IA estiver desligada e eu a ligar, ela precisa ler a conversa inteira do cliente, analisar e, se necessário, encaminhar msg com base
  // nas últimas conversas, sem solicitar algo que o cliente já mandou ou mandar algo que já havia mandado"): instruções da retomada (retomarComIa) que vão no topo do prompt.
  // Com ela não valem os atalhos de "ok"/despedida — a IA analisa a conversa inteira — e, no modo sugestão, ela pode ficar quieta (reply "NADA").
  opts: { sugestao?: boolean; botaoSugerir?: boolean; esforco?: 'low' | 'medium' | 'high'; teste?: boolean; retomada?: string } = {},
): Promise<AiAutoReplyResult | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey || !incomingText.trim()) return null;

  // Cronômetro por etapa (Fabio 06/11: "sugerir resposta continua lento"): uma linha "[AI Tempo]" no log por sugestão (e por resposta automática que passe de 15 s).
  const tIni = Date.now();
  const tempos: string[] = [];
  const medir = async <T>(nome: string, p: Promise<T>): Promise<T> => { const s0 = Date.now(); try { return await p; } finally { tempos.push(`${nome}=${Date.now() - s0}`); } };
  try {
    // "Ok" depois de a gente explicar que a operação não dá (imóvel em
    // usufruto, sem matrícula, parcela atrasada…): não é só confirmação — a
    // IA precisa ver pra marcar Perdido (Fabio 08/10, Marcelo).
    const NOT_VIABLE_RE = /n[aã]o (é|e|seria|fica) (aceit|poss[ií]vel|vi[aá]vel)|n[aã]o d[aá] (pra|para) (seguir|fazer)|n[aã]o (conseguimos|consegue|vai dar)|precisa(ria)? (estar|ser) [^.]{0,40}(quitad|em dia|regulari|sem usufruto)|sem (matr[ií]cula|registro)/i;
    const closing = opts.sugestao || opts.retomada ? null : farewellReply(incomingText);
    if (closing) {
      const lastOut = await prisma.message.findFirst({
        where: { leadId, direction: 'OUTBOUND', callWaCallId: null, deleted: false },
        orderBy: { createdAt: 'desc' },
        select: { content: true },
      });
      // Nossa última mensagem fez uma pergunta de verdade: o "ok, obrigado"
      // pode ser a resposta — segue o fluxo normal. Já fechamos: não repete.
      if ((!lastOut || !hasRealQuestion(lastOut.content)) && !NOT_VIABLE_RE.test(lastOut?.content || '')) {
        // Card esperando documento: o fecho leva "Fico no aguardo da documentação." (uma vez só; nunca quando quem escreveu "aguardo" foi o cliente — Gilvano 17/11)
        const espera = (await aguardaDocumentacao(leadId)) && !jaDisseAguardo(lastOut?.content) && !CLIENTE_AGUARDA_RX.test(incomingText);
        if (lastOut && /disponha/i.test(lastOut.content)) return espera ? { reply: FICO_NO_AGUARDO, handoff: false } : { reply: '', handoff: false, noReply: true };
        console.log(`[AI Auto-reply] cliente encerrou ("${incomingText.trim().slice(0, 40)}") — fechando com "${closing}"`);
        return { reply: espera ? `${closing} ${FICO_NO_AGUARDO}` : closing, handoff: false };
      }
    }
    if (!opts.sugestao && !opts.retomada && isAcknowledgmentOnly(incomingText)) {
      const lastOut = await prisma.message.findFirst({
        where: { leadId, direction: 'OUTBOUND', callWaCallId: null, deleted: false },
        orderBy: { createdAt: 'desc' },
        select: { content: true, createdAt: true },
      });
      // "No aguardo" depois de a gente prometer algo que não chegou (Gilvano 17/11): o cliente está cobrando — a IA lê a conversa e responde (não é só um "ok").
      const cobrando = !!lastOut && clienteEsperaPromessa(incomingText, lastOut.content) && Date.now() - lastOut.createdAt.getTime() >= PROMESSA_ATRASADA_MS;
      if (cobrando) console.log(`[AI Auto-reply] cliente esperando o que a gente prometeu ("${incomingText.trim().slice(0, 40)}") — a IA responde`);
      else if ((!lastOut || !hasRealQuestion(lastOut.content)) && !NOT_VIABLE_RE.test(lastOut?.content || '')) {
        // "Entendi"/"Ok" com o card esperando documento: fecha com "Fico no aguardo da documentação." (uma vez só). "Aguardo/aguardando" do cliente nunca: seria devolver a frase dele.
        if (!CLIENTE_AGUARDA_RX.test(incomingText) && (await aguardaDocumentacao(leadId)) && !jaDisseAguardo(lastOut?.content)) { console.log(`[AI Auto-reply] cliente só confirmou ("${incomingText.trim().slice(0, 40)}") — fico no aguardo da documentação`); return { reply: FICO_NO_AGUARDO, handoff: false }; }
        console.log(`[AI Auto-reply] cliente só confirmou ("${incomingText.trim().slice(0, 40)}") — sem resposta`);
        return { reply: '', handoff: false, noReply: true };
      }
    }

    // Cliente ainda mandando documento: legenda/aviso solto ("comprovante de endereço", "tá aí") não recebe resposta; dúvida de verdade (com "?") é respondida SEM listar o que chegou/falta.
    const chegando = await medir('docsChegando', docsStillArriving(leadId).catch(() => false));
    if (chegando && !opts.sugestao && !incomingText.includes('?')) {
      console.log(`[AI Auto-reply] cliente ainda mandando documentos ("${incomingText.trim().slice(0, 40)}") — sem resposta, a conferência avisa depois`);
      // A conferência PROMETE falar depois: se ela terminar sem dizer nada ao cliente, a IA responde o que ficou parado (docs-checker.depoisDaConferencia — Fabio 13/11, Vicente).
      await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = jsonb_set(COALESCE("customFields", '{}'::jsonb), '{_iaEsperaConferencia}', to_jsonb(${new Date().toISOString()}::text), true) WHERE id = ${leadId}`.catch(() => {});
      return { reply: '', handoff: false, noReply: true };
    }

    // Partes do contexto em PARALELO (Fabio 06/11, "sugerir resposta continua lento") — antes uma depois da outra. Duas levas, pra manter a ordem que importa: tudo que vem
    // depois da leitura nova dos bancos (análises, escolha pendente, SCR, aprovação…) só lê o banco quando ela termina, como antes.
    const [ctx, camposTexto, duvidasEquipe, ligacao, conversasPorTelefone] = await Promise.all([
      medir('contexto', buildSharedAiContext(accountId, leadId, incomingText, {
        fullHistory: true,
        citaveis: true,
        historyRoleLabels: { inbound: 'Cliente', outbound: 'Atendente' },
      })),
      medir('campos', buildFillableFieldsText(accountId)),
      medir('duvidas', teamQuestionsContext(leadId)),
      medir('ligacao', callPermissionContext(accountId, leadId, incomingText)),
      medir('telefone', callSummaryContext(leadId).catch(() => '')),
      // Pergunta de status: pede leitura NOVA nos bancos (extensão) e espera até ~2 min; depois monta o bloco com o que está mais recente.
      // No botão "Sugerir resposta" não espera (Fabio 06/11): ficava até 2 min girando sempre que a última mensagem do cliente falava de proposta/crédito/banco/parcela — a
      // sugestão usa a última leitura salva; o pedido de leitura nova sai igual e vale pro próximo clique/resposta.
      // No teste de esforço não pede leitura nova (vários cliques seguidos não podem encher a fila das extensões); o contexto é o mesmo (o botão já não espera).
      opts.teste ? Promise.resolve(null) : medir('leituraBancos', refreshAnalysesForAi(prisma, { accountId, leadId, text: incomingText, ...(opts.botaoSugerir ? { maxWaitMs: 0 } : {}) }).catch(() => null)),
    ]);
    if (!ctx) return null;

    const [analiseCredito, reentrada, cessao, combinados, escolhaPendente, documentos, scrCreditas, emailsProcesso, cadDiv, ocorrencias, vfLead, arquivosPasta] = await Promise.all([
      medir('analise', aiCreditContext(prisma, leadId).catch(() => '')),
      medir('reentrada', (require('./reentry.service') as typeof import('./reentry.service')).aiReentryContext(leadId).catch(() => '')),
      medir('cessao', (require('./reentry.service') as typeof import('./reentry.service')).aiCessaoContext(leadId).catch(() => '')),
      medir('combinados', (require('./bancos-combinados.service') as typeof import('./bancos-combinados.service')).aiBancosCombinadosContext(leadId).catch(() => '')),
      medir('escolha', (require('./approval-notice.service') as typeof import('./approval-notice.service')).aiEscolhaPendenteContext(leadId).catch(() => '')),
      medir('documentos', aiDocsContext(leadId).catch(() => '')),
      medir('scr', (require('./creditas-scr.service') as typeof import('./creditas-scr.service')).scrCreditasContext(leadId).catch(() => '')),
      medir('emails', aiEmailsContext(leadId).catch(() => '')),
      medir('cadDiv', (require('./cadastro-divergente.service') as typeof import('./cadastro-divergente.service')).aiCadDivContext(leadId).catch(() => '')),
      medir('ocorrencias', (require('./caixa-ocorrencias.service') as typeof import('./caixa-ocorrencias.service')).aiOcorrenciasContext(leadId).catch(() => '')),
      medir('vendaFutura', prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true, stage: { select: { name: true } } } }).catch(() => null)),
      // Cliente pedindo um documento: a lista da pasta do card vai pro prompt e a IA pode encaminhar o arquivo ("sendDocs" — Fabio 19/11, Deborah)
      medir('arquivos', (require('./ai-send-docs.service') as typeof import('./ai-send-docs.service')).aiArquivosContext(accountId, leadId, incomingText).catch(() => '')),
    ]);

    const hojeTxt = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);
    const vfAt = String(((vfLead?.customFields || {}) as Record<string, any>)._vendaFuturaAt || '');
    const retomadaTxt = /^\d{4}-\d{2}-\d{2}$/.test(vfAt) ? vfAt.split('-').reverse().join('/') : null;
    const naVendaFutura = /venda futura/i.test(vfLead?.stage?.name || '');
    const vfAprovado = await medir('temAprovacao', (require('./caixa-screening.service') as typeof import('./caixa-screening.service')).temAprovacao(leadId, (vfLead?.customFields || {}) as Record<string, any>).catch(() => true));
    // Parte FIXA (igual pra todos os clientes: vai pro CACHE de prompt — nas chamadas seguintes, em até 5 min, as ~14 mil tokens de regras custam ~10%) e parte que muda por cliente/momento.
    // As regras condicionais (venda futura, documentos chegando/lidos, campos do card) e o formato de saída ficam na parte que muda, logo antes do contexto.
    const coreRules = await medir('regras', fixedRule(accountId, 'CORE_RULES', CORE_RULES));
    // Regras de negócio vivem na Base de Conhecimento (fonte única, Fabio 29/10); o texto do código abaixo é só a semente/plano B. OUTPUT_FORMAT e SAFETY_RULES ficam no código (estrutura/segurança).
    const R = await medir('regras2', fixedRules(accountId, { ROLE_FRAMING, HANDOFF_RULES, ASK_TEAM_RULES, MOVE_STAGE_RULES, NEW_VALUE_RULES, PROPERTY_DOCS_RULES, RETENTION_RULES, UNSURE_FUTURE_RULES, OUTRO_CANAL_RULES, APARTMENT_APPRAISAL_RULES, MARK_LOST_RULES, STOP_FOLLOWUP_RULES, FORM_FIRST_RULES, CONVERSE_BEFORE_LINK_RULES, PROPOSAL_REVIEW_RULES, CREDIT_ANALYSIS_RULES, NO_RECEIPT_LIST_RULES, NO_REPLY_RULES, REPLY_QUOTE_RULES, DOCS_ARRIVING_RULES, EMAIL_RELAY_RULES }));
    const systemFixed = `${R.ROLE_FRAMING}

${coreRules}
${SAFETY_RULES}
${R.HANDOFF_RULES}

${R.ASK_TEAM_RULES}

${R.MOVE_STAGE_RULES}

${R.NEW_VALUE_RULES}
${R.PROPERTY_DOCS_RULES}
${R.RETENTION_RULES}

${R.UNSURE_FUTURE_RULES}

${R.OUTRO_CANAL_RULES}

${R.APARTMENT_APPRAISAL_RULES}

${R.MARK_LOST_RULES}

${R.STOP_FOLLOWUP_RULES}

${R.FORM_FIRST_RULES}

${R.CONVERSE_BEFORE_LINK_RULES}

${R.PROPOSAL_REVIEW_RULES}

${R.CREDIT_ANALYSIS_RULES}

${R.NO_RECEIPT_LIST_RULES}

${R.NO_REPLY_RULES}

${R.REPLY_QUOTE_RULES}`;
    const systemDynamic = `${opts.retomada ? `${opts.retomada}\n\n` : opts.sugestao ? 'MODO SUGESTÃO: a equipe pediu uma sugestão de resposta pra mandar à mão. Escreva SEMPRE a "reply" com a melhor mensagem pro cliente agora ("noReply": false), mesmo que normalmente você ficasse quieta ou levasse a dúvida pra equipe — nesse caso escreva o que a equipe pode responder. As ações do JSON não serão aplicadas.\n\n' : ''}${ventaFuturaRules(hojeTxt, retomadaTxt, naVendaFutura, vfAprovado, String(((vfLead?.customFields || {}) as Record<string, any>)._vendaFuturaDe || '') || null)}

${chegando ? R.DOCS_ARRIVING_RULES + '\n\n' : ''}${documentos ? DOCS_REVIEW_RULES + '\n\n' : ''}${buildContextBlocks(ctx, { semRespostasRapidas: true })}${reentrada ? `

${reentrada}` : ''}${cessao ? `

${cessao}` : ''}${combinados ? `

${combinados}` : ''}${escolhaPendente ? `

${escolhaPendente}` : ''}${analiseCredito ? `

${analiseCredito}` : ''}${documentos ? `

${documentos}` : ''}${arquivosPasta ? `

${arquivosPasta}` : ''}${scrCreditas ? `

${scrCreditas}` : ''}${emailsProcesso ? `

${R.EMAIL_RELAY_RULES}

${emailsProcesso}` : ''}${cadDiv ? `

${cadDiv}` : ''}${ocorrencias ? `

${ocorrencias}` : ''}${duvidasEquipe ? `

${duvidasEquipe}` : ''}${ligacao ? `

${ligacao}` : ''}${conversasPorTelefone ? `

${conversasPorTelefone}` : ''}`;
    // Parte IGUAL PRA TODO O SETOR (Fabio 20/11, "onde mais dá pra economizar"): campos do card, formato da resposta e respostas rápidas — ~7 mil tokens que iam
    // sem cache em toda resposta. Vai num 2º bloco em cache, logo depois das regras fixas (as regras seguem valendo pra todos os setores).
    const systemSetor = `${buildFillFieldsRules(camposTexto)}

${OUTPUT_FORMAT}

${respostasRapidasBloco(ctx.respostasRapidasTexto)}`;
    const systemPrompt = `${systemFixed}\n\n${systemSetor}\n\n${systemDynamic}`; // texto completo (só pra referência)

    // Até 2 tentativas: resposta fora do formato (sem JSON, JSON quebrado) ou com cara de RACIOCÍNIO INTERNO nunca vai ao cliente (Fabio 26/10, Selma: "isso não deve existir de forma alguma").
    const { pareceRaciocinio } = require('./ai-shared.service') as typeof import('./ai-shared.service');
    let result: AiAutoReplyResult | null = null;
    let rawFalho = '';
    // Botão "Sugerir resposta": a geração PARA quando o texto ("reply", 1º campo do JSON) termina (Fabio 06/11, "sugerir resposta continua lento"). Os ~20 campos de ações
    // que vinham depois são jogados fora na sugestão e custavam segundos a mais; com o pedido e o prompt iguais, o texto é o mesmo. parseReply lê o "reply" do JSON cortado.
    // Corte que não trouxe o texto (ou erro da API) → a 2ª tentativa vai sem corte, como antes. O que vai direto ao cliente nunca é cortado (precisa de askTeam/handoff etc.).
    let semCorte = !opts.botaoSugerir;
    // O raciocínio gastou o max_tokens inteiro (Fabio 11/11: Marcelina e Ivânia ficaram sem resposta — saída 4096, texto VAZIO, descartado em silêncio; 3 de 10 respostas no log).
    // A 2ª tentativa vai com pouco raciocínio (effort low) e, se falhar de novo, a equipe é avisada (nota + push) em vez de o cliente ficar no vácuo.
    let estourou = false;
    let vazio = false; // a tentativa anterior terminou sem escrever nada (sem estourar o limite)
    for (let tentativa = 0; tentativa < 2; tentativa++) {
      const lembrete = tentativa && vazio && !estourou ? '\n\n[ATENÇÃO: a tentativa anterior terminou sem escrever a resposta. Responda SOMENTE com o objeto JSON pedido. Se não for pra falar com o cliente, use "noReply": true e "reply" vazio — mas escreva o JSON.]' : tentativa && estourou ?'\n\n[ATENÇÃO: a tentativa anterior gastou todo o limite raciocinando e não chegou a escrever a resposta. Pense pouco e responda direto, SOMENTE com o objeto JSON pedido.]' : tentativa ? '\n\n[ATENÇÃO: a resposta anterior veio fora do formato. Responda SOMENTE com o objeto JSON pedido — nada antes nem depois dele. O campo "reply" é a mensagem que vai ao cliente: fale COM ele, nunca descreva a conversa nem o que você pretende fazer.]' : '';
      const tChamada = Date.now();
      const response = await chamaAnthropic(opts.botaoSugerir || opts.teste ? ESPERAS_ANTHROPIC_BOTAO : ESPERAS_ANTHROPIC, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: 'claude-sonnet-5',
          // O modelo pensa antes de responder e o raciocínio conta nesse
          // limite: com 1024 às vezes acabava tudo no raciocínio e a resposta
          // vinha VAZIA (cliente ficava sem resposta, achado 2026-09-25).
          // 4096 ainda não bastava (11/11): o raciocínio sozinho chegava a 4096 e a resposta vinha vazia.
          max_tokens: 8192,
          ...(semCorte ? {} : { stop_sequences: ['"noReply"'] }),
          ...(opts.esforco ? { output_config: { effort: opts.esforco } } : estourou ? { output_config: { effort: 'low' } } : {}),
          // Regras fixas no cache por 1 h (Fabio 20/11, "faz o cache"): com 5 min, 1 em cada 3 respostas pagava pra gravar as ~38 mil palavras das regras de novo.
          system: cachedSystem([systemFixed, systemSetor], systemDynamic, '1h'),
          messages: [{
            role: 'user',
            content: images.length
              ? [
                ...images.map((source) => ({ type: 'image', source })),
                { type: 'text', text: `${incomingText}\n\n[O cliente mandou ${images.length > 1 ? 'as imagens acima' : 'a imagem acima'} (foto ou print de tela). Olhe com atenção e responda com base no que aparece nela — nunca diga que não consegue ver imagem.]${lembrete}` },
              ]
              : `${incomingText}${lembrete}`,
          }],
        }),
      });
      if (!response.ok) {
        console.error('[AI Auto-reply] Erro Anthropic:', response.status, (await response.text().catch(() => '')).slice(0, 300));
        if (!semCorte && tentativa === 0 && !opts.teste) { semCorte = true; continue; }
        // API fora/sobrecarregada mesmo depois das esperas: a resposta ao cliente fica marcada pra sair sozinha quando a API voltar (retomarRespostasSemApi).
        if (!opts.sugestao && !opts.teste && ERRO_PASSAGEIRO(response.status)) await marcarFalhaApi(leadId, response.status);
        return null;
      }
      if (!opts.sugestao && !opts.teste) limparFalhaApi(leadId);
      const data = await response.json() as { content: { type: string; text?: string }[]; stop_reason?: string; usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } };
      const u = data.usage || {};
      tempos.push(`anthropic${tentativa + 1}=${Date.now() - tChamada}(entrada ${u.input_tokens ?? '?'}+cache ${u.cache_read_input_tokens ?? 0}/${u.cache_creation_input_tokens ?? 0}, saída ${u.output_tokens ?? '?'}, ${data.stop_reason || '?'})`);
      // TODOS os blocos de texto (antes só o 1º: se o modelo escrevia um texto antes do JSON, o 1º bloco era esse texto).
      const raw = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text || '').join('\n').trim();
      const cortado = !semCorte && data.stop_reason === 'stop_sequence';
      if (!raw) {
        if (cortado) { semCorte = true; continue; }
        if (data.stop_reason === 'max_tokens') { estourou = true; console.warn('[AI Auto-reply] o raciocínio gastou o limite e a resposta veio vazia — tentativa', tentativa + 1); continue; }
        // Fim normal SEM texto nenhum, só raciocínio (Fabio 23/11, Kellen: "Mas tem q esperar essa questão que está fazendo inventário" ficou 1 h sem resposta — saída de 1215
        // tokens, end_turn, texto vazio, descartado em silêncio). Vale como falha: 2ª tentativa com o lembrete e, vazio de novo, a equipe é avisada (nota + push).
        vazio = true; console.warn('[AI Auto-reply] resposta veio sem texto (fim', data.stop_reason || '?', ') — tentativa', tentativa + 1); continue;
      }
      if (data.stop_reason === 'max_tokens') estourou = true; // JSON cortado no meio: a 2ª tentativa também vai com pouco raciocínio
      // Cortado com o texto VAZIO = a IA ia ficar quieta (noReply): mesmo resultado de antes, sem gerar o resto (quem chama usa a sugestão de reserva).
      if (cortado && /^\{\s*"reply"\s*:\s*""\s*,?\s*$/.test(raw)) { result = { reply: '', noReply: true, handoff: false }; break; }
      const r = parseReply(cortado ? `${raw.replace(/,\s*$/, '')}}` : raw); // cortado termina em `{"reply": "…",` — fecha o JSON
      if (!r.formatError && !(r.reply && pareceRaciocinio(r.reply))) { result = r; break; }
      // Botão (Fabio 06/11, "Sim, colocar"): ~1 em 4 vezes a IA escreve só a mensagem, sem o JSON — antes isso virava uma 2ª chamada inteira (+5 a 11 s, custo em dobro).
      // No botão o texto passa pela revisão de alguém da equipe, então a mensagem solta serve, se tiver cara de mensagem ao cliente (ver textoSoltoServe).
      if (opts.botaoSugerir && r.formatError && textoSoltoServe(raw)) { result = { reply: stripOpeningInterjection(raw.trim()), handoff: false }; tempos.push('textoSolto'); break; }
      if (cortado) semCorte = true;
      rawFalho = raw;
      console.warn('[AI Auto-reply] resposta fora do formato/raciocínio — tentativa', tentativa + 1, raw.slice(0, 200));
    }
    if (!result) {
      if (opts.sugestao) return null;
      // As 2 tentativas falharam: o cliente não recebe nada; a equipe é avisada pra responder à mão.
      const semTexto = (estourou || vazio) && !rawFalho; // as 2 tentativas terminaram sem escrever nada (limite gasto raciocinando ou fim sem texto)
      await prisma.note.create({ data: { leadId, type: 'COMMENT', content: semTexto
        ? `⚠️ A IA não conseguiu escrever a resposta (${estourou ? 'o raciocínio dela gastou o limite de tamanho' : 'ela terminou sem escrever nada'} nas 2 tentativas) — não mandei nada. Responda o cliente à mão.`
        : `⚠️ A IA respondeu fora do formato 2 vezes (texto que não podia ir ao cliente) — não mandei nada. Responda o cliente à mão.\nO que veio: "${rawFalho.replace(/\s+/g, ' ').slice(0, 400)}"` } }).catch(() => {});
      try {
        const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { name: true, accountId: true } });
        if (lead) (require('./push.service') as typeof import('./push.service')).sendPushToAccount(lead.accountId, { title: 'IA não respondeu o cliente', body: `${lead.name}: ${semTexto ? 'a IA não conseguiu escrever a resposta' : 'a resposta da IA saiu fora do formato'} e não foi enviada. Responda à mão.`, leadId }).catch(() => {});
      } catch { /* aviso */ }
      return null;
    }
    // Responder EM CIMA de uma mensagem (Fabio 18/11): o número que a IA devolveu vira a mensagem citada; inválido, sem wamid ou a própria última mensagem → sem citação.
    // O número (#57) nunca vai no texto ao cliente.
    result.citar = result.reply ? resolverCitacao(result.replyTo, ctx.citaveis, ctx.ultimaRef) : null;
    if (result.reply) result.reply = semRefsNoTexto(result.reply, ctx.citaveis);
    // Tom (Fabio 23/10, caso Pedro Luis): com o cliente de ficar de mandar a documentação, "Alguma dificuldade pra enviar?" é rude — o filtro tira essa pergunta (o prompt sozinho não segurava).
    if (result.reply) {
      const limpo = semCobrancaRude(result.reply);
      if (limpo !== result.reply) result.reply = limpo || FICO_NO_AGUARDO;
    }
    // "Fico no aguardo…" uma vez só (Fabio 17/11, amostra de conversas): já dito nas últimas 24 h → a frase sai; se só sobrava ela, não responde.
    if (result.reply && /\bfico no aguardo\b/i.test(result.reply)) {
      const jaDisse = !!(await prisma.message.findFirst({ where: { leadId, direction: 'OUTBOUND', deleted: false, content: { contains: 'no aguardo', mode: 'insensitive' }, createdAt: { gte: new Date(Date.now() - 86_400_000) } }, select: { id: true } }).catch(() => null));
      const sem = semAguardoRepetido(result.reply, jaDisse);
      if (sem !== result.reply) { result.reply = sem; if (!sem) result.noReply = true; }
    }
    // Prova Social numa mensagem só dela (Fabio 17/12).
    if (result.reply) result.reply = isolarProvaSocial(result.reply);
    // Quando manda a dúvida pra equipe, a IA não fala nada pro cliente
    // (Fabio 30/09) — mas às vezes ela escreve "deixa eu confirmar com a
    // equipe, já te retorno" junto (Marcelo 08/10). Trava fixa: descarta.
    // Visita ao escritório é a exceção (Fabio 09/11): o cliente ouve "vou ver um horário e já te retorno" enquanto a pergunta vai pra equipe.
    const avisoDeVisita = /escrit[oó]rio/i.test(result.askTeam || '') && /vou ver (um|o)( melhor)? hor[aá]rio/i.test(result.reply || '') && !/com a equipe/i.test(result.reply || '');
    if (result.askTeam && result.reply && !avisoDeVisita && /(vou|deixa eu|deixe-me|deixa eu s[oó]) (verificar|confirmar|checar|conferir|ver)|com a equipe|j[aá] te (retorno|respondo|falo)|te retorno|retorno por aqui/i.test(result.reply)) {
      result.reply = '';
      result.noReply = true;
    }
    // Trava 2 (Fabio 29/10, Floriza: a IA respondeu "dá pra tentar sim usar o terreno rural como garantia" E mandou a mesma dúvida pra equipe, que disse "não fazemos
    // imóvel rural"): se a resposta fala do MESMO assunto que foi pra equipe, ela não sai — o cliente recebe só a resposta da equipe, pelo balão.
    if (result.askTeam && result.reply && !avisoDeVisita && respondeOQueFoiPraEquipe(result.reply, result.askTeam)) {
      console.log(`[AI Auto-reply] resposta descartada: falava do mesmo assunto da pergunta pra equipe ("${result.askTeam.slice(0, 80)}")`);
      result.reply = '';
      result.noReply = true;
    }
    // Trava: card que ainda não foi aprovado nunca recebe "parabéns, foi
    // aprovado" (Berenice 30/09: pediu a lista de documentos na Prospecção e
    // a IA mandou a Resposta Rápida inteira, que abre com a frase de aprovação).
    const aprovado = /aprovad|aguardando document|document|contrata|conclu|fechad/i.test(ctx.etapaTexto.split('→').pop() || '');
    if (!aprovado && result.reply) result.reply = stripApprovalClaims(result.reply);
    // Trava (Fabio 24/11, Elionete: a IA disse 3× "vou emitir e te aviso" / "já está sendo providenciada" sem perguntar se podia emitir, sem falar do valor e sem nenhum pedido no ONR): sem o aceite
    // do cliente (oferta com valor + PIX respondida, ou pedido já andando) a promessa de emitir a certidão sai da resposta e entra a pergunta com valor e PIX.
    if (result.reply && !opts.teste) {
      const offer = require('./certidao-offer.service') as typeof import('./certidao-offer.service');
      if (offer.semPromessaDeEmissao(result.reply, false).mudou) {
        const liberada = await offer.emissaoAutorizada(leadId).catch(() => true) || await offer.conversaTemOfertaDeEmissaoRespondida(leadId).catch(() => true);
        const t = offer.semPromessaDeEmissao(result.reply, liberada);
        if (t.mudou) { console.log(`[AI Auto-reply] promessa de emitir a certidão sem aceite do cliente trocada pela pergunta (${leadId})`); result.reply = t.reply; }
      }
    }
    await medir('fim', (async () => {
      await addDocsDoubtQuestions(leadId, incomingText, ctx.etapaTexto, result!);
      await addFollowPrazoQuestion(leadId, incomingText, ctx.etapaTexto, result!);
      if (!opts.sugestao) await addSeguirAprovadoQuestion(leadId, incomingText, ctx.etapaTexto, result!);
    })());
    return result;
  } catch (err) {
    console.error('[AI Auto-reply] Erro ao gerar resposta:', err);
    return null;
  } finally {
    const total = Date.now() - tIni;
    if (opts.botaoSugerir || total > 15_000) console.log(`[AI Tempo] ${opts.botaoSugerir ? 'sugestão (botão)' : opts.sugestao ? 'mensagem automática (modo sugestão)' : 'resposta automática'}${opts.esforco || opts.teste ? ` [${opts.teste ? 'teste ' : ''}esforço=${opts.esforco || 'normal'}]` : ''} ${leadId}: total=${total}ms | ${tempos.join(' ')}`);
  }
}

// Fabio 15/10 (Ricardo Pereira): mandamos a lista de documentos e o cliente diz "vou enviar em breve" → a IA, além do "fico no aguardo", pergunta se
// ficou alguma dúvida e se a parcela coube no orçamento — UMA vez só por cliente (se alguém já perguntou na conversa, não repete).
const DOCS_PROMISE_SEND_RX = /(mand|envi|encaminh|pass(o|ar)|trag|junt|separ|entreg|consigo|escane|fotograf)/i;
const DOCS_PROMISE_LATER_RX = /(\bvou\b|\bvamos\b|\birei\b|\bte (mand|envi|encaminh|pass)|\bj[aá] (te )?(mand|envi|encaminh)|\bem breve\b|\blogo\b|\bmais tarde\b|\bquando\b|amanh[ãa]|\bdepois\b|\b[àa] noite\b|\bhoje\b|segunda|ter[çc]a|quarta|quinta|sexta|s[áa]bado|domingo|semana que vem)/i;
const DOCS_PROMISE_PAST_RX = /\b(mandei|enviei|encaminhei|passei|j[aá] (mandou|enviou)|enviado|mandado)\b/i;
const DOCS_PROMISE_NEG_RX = /(n[ãa]o (tenho|quero|vou) (mais )?(interesse|seguir|continuar)|desist|cancel)/i;
const DOUBT_Q = 'Se ficou alguma dúvida, é só me falar.'; // oferta, não pergunta (Fabio 17/11: uma pergunta por mensagem)
const PRAZO_Q = 'Até quando você consegue me mandar?';
// Data/prazo no texto do cliente (aí não precisa perguntar): dia da semana, amanhã, "dia 5", "05/11", "semana que vem", "fim do mês"…
const DOCS_PRAZO_RX = /(amanh[ãa]|hoje|\bdia \d{1,2}\b|\b\d{1,2}\/\d{1,2}\b|segunda|ter[çc]a|quarta|quinta|sexta|s[áa]bado|domingo|semana que vem|pr[óo]xima semana|fim d[oa] m[êe]s|final d[oa] m[êe]s|fim de semana|mais tarde|[àa] noite|daqui)/i;
const BUDGET_Q = 'A parcela coube no seu orçamento?';

export function promisesDocsSoon(text: string): boolean {
  const t = (text || '').trim();
  return !!t && t.length <= 220 && DOCS_PROMISE_SEND_RX.test(t) && DOCS_PROMISE_LATER_RX.test(t) && !DOCS_PROMISE_PAST_RX.test(t) && !DOCS_PROMISE_NEG_RX.test(t);
}

// Fabio 29/10 (loop do Follow Up): em Prospecção/Follow Up o cliente diz que preenche depois ("agora não", "mais tarde", "vou ver") sem dizer quando →
// a IA pergunta quando fica bom; a data que ele der segura o Follow Up (follow-loop.maybeSetFollowPrazo). Uma vez a cada 2 dias.
const FOLLOW_LATER_RX = /(agora n[ãa]o|depois|mais tarde|outra hora|outro dia|vou (preencher|fazer|ver|pensar|analisar)|quando (eu )?(puder|der|tiver tempo)|sem tempo)/i;
const FOLLOW_PRAZO_Q = 'Quando fica bom pra você preencher a proposta?';
async function addFollowPrazoQuestion(leadId: string, incomingText: string, etapaTexto: string, result: AiAutoReplyResult): Promise<void> {
  try {
    if (result.handoff || result.askTeam || result.markLost || result.resumeOn) return;
    const etapa = (etapaTexto.split('→').pop() || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
    if (!/^(prospec|follow up)/.test(etapa)) return;
    const t = (incomingText || '').trim();
    if (!t || t.length > 220 || !FOLLOW_LATER_RX.test(t) || DOCS_PRAZO_RX.test(t) || /n[ãa]o (tenho|quero) (mais )?interesse|desist/i.test(t)) return;
    if (/quando (fica|voc[êe]|seria|consegue)|qual (o )?melhor (dia|hor[áa]rio)/i.test(result.reply || '')) return;
    const ja = await prisma.message.findFirst({ where: { leadId, direction: 'OUTBOUND', deleted: false, content: { contains: FOLLOW_PRAZO_Q }, createdAt: { gte: new Date(Date.now() - 2 * 86_400_000) } }, select: { id: true } });
    if (ja) return;
    if ((result.reply || '').trim()) result.reply = `${(result.reply || '').trim()}\n\n${FOLLOW_PRAZO_Q}`;
    else if (result.noReply) { result.reply = FOLLOW_PRAZO_Q; result.noReply = false; }
  } catch (err) {
    console.error('[AI Auto-reply] Pergunta do prazo (Follow Up) não adicionada:', err);
  }
}

// Fabio 29/10 (Iranildes: aprovada no Santander, "Muito caro ainda" → a IA fechou com "fico à disposição se quiser retomar depois" e o card ficou parado):
// cliente APROVADO que reclama do preço não recebe despedida — a IA pergunta se ele quer seguir com o aprovado. Sem resposta em 1 dia → Perdidos
// com "Aprovado sem andamento" (prosseguir.processSeguirAprovado). Uma vez a cada 2 dias.
export const SEGUIR_APROVADO_Q = 'Você deseja seguir com o crédito aprovado?';
// "Esse valor não me atende" (Paloma 05/11) também é hesitação com o aprovado.
export const HESITA_RX = /(car[oa]s?\b|taxa|juros|parcela|alt[oa]s?\b|pesad|n[ãa]o (cabe|coube|compensa|d[aá] pra)|n[ãa]o (me )?atende|or[çc]amento|vou pensar|deixa (pra|para) l[aá]|n[ãa]o sei se)/i;
const DESPEDIDA_RX = /(fico [àa] disposi|estou [àa] disposi|qualquer (coisa|d[uú]vida),? (é só|me) (chamar|falar)|se (quiser|mudar de ideia|precisar)|retomar (depois|mais tarde|futuramente)|quando quiser|porta (fica )?aberta)/i;
// Recusa com todas as letras: aí o Perdido da IA vale. Só "achou caro" (Iranildes 29/10: "Muito caro ainda" → a IA marcou Perdido direto) vira a pergunta.
const RECUSA_RX = /(n[ãa]o (quero|tenho (mais )?interesse|vou (querer|seguir|fazer|continuar))|desist|n[ãa]o,? obrigad|deixa quieto|pode (cancelar|encerrar|parar)|n[ãa]o precis|esquece)/i;
async function addSeguirAprovadoQuestion(leadId: string, incomingText: string, etapaTexto: string, result: AiAutoReplyResult): Promise<void> {
  try {
    if (result.handoff || result.askTeam || result.resumeOn || result.sendApproval || result.chooseBank || result.caixaPedido || result.caixaRota || result.moveToStage || result.simulate) return;
    const reply = (result.reply || '').trim();
    if (!reply || reply.includes('?') || (!result.markLost && !DESPEDIDA_RX.test(reply))) return;
    const t = (incomingText || '').trim();
    if (!t || t.length > 300 || !HESITA_RX.test(t) || promisesDocsSoon(t) || (result.markLost && RECUSA_RX.test(t))) return;
    const etapa = (etapaTexto.split('→').pop() || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
    const aprovado = /aguardando document/.test(etapa)
      || !!(await prisma.creditAnalysis.findFirst({ where: { leadId, dryRun: false, status: 'APPROVED', approvedValue: { gt: 0 } }, select: { id: true } }));
    if (!aprovado) return;
    const ja = await prisma.message.findFirst({ where: { leadId, direction: 'OUTBOUND', deleted: false, content: { contains: SEGUIR_APROVADO_Q }, createdAt: { gte: new Date(Date.now() - 2 * 86_400_000) } }, select: { id: true } });
    if (ja) return;
    // Tira a frase de despedida e pergunta no lugar dela.
    const resto = reply.split(/(?<=[.!…])\s+/).filter((f) => !DESPEDIDA_RX.test(f)).join(' ').trim();
    result.reply = resto ? `${resto}\n\n${SEGUIR_APROVADO_Q}` : SEGUIR_APROVADO_Q;
    result.noReply = false;
    result.stopFollowUp = false;
    result.markLost = null; // a resposta dele decide (Não → Perdido; sem resposta em 1 dia → Perdidos)
    const l = await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true } });
    await prisma.lead.update({ where: { id: leadId }, data: { customFields: { ...((l?.customFields || {}) as Record<string, unknown>), _seguirAprovadoAt: new Date().toISOString() } as any } });
  } catch (err) {
    console.error('[AI Auto-reply] Pergunta "seguir com o aprovado" não adicionada:', err);
  }
}

async function addDocsDoubtQuestions(leadId: string, incomingText: string, etapaTexto: string, result: AiAutoReplyResult): Promise<void> {
  try {
    if (result.handoff || result.askTeam || result.markLost) return;
    if (!/aguardando document/i.test((etapaTexto.split('→').pop() || '').normalize('NFD').replace(/[̀-ͯ]/g, ''))) return;
    if (!promisesDocsSoon(incomingText)) return;
    // Prometeu mandar sem dizer quando (ex.: botão "Vou enviar" do lembrete): pergunta o prazo (Fabio 28/10) — a data que ele der segura o loop de lembretes.
    const prazoPerguntado = await prisma.message.findFirst({ where: { leadId, direction: 'OUTBOUND', deleted: false, content: { contains: PRAZO_Q }, createdAt: { gte: new Date(Date.now() - 2 * 86_400_000) } }, select: { id: true } });
    // UMA pergunta por mensagem (Fabio 17/11, amostra de conversas: saía "Fico no aguardo. / Até quando você consegue me mandar? / Ficou com alguma dúvida? A parcela
    // coube no seu orçamento?" — três perguntas coladas, cara de robô). O prazo vem primeiro; a do orçamento fica pra próxima vez que ele disser que vai mandar.
    if (!prazoPerguntado && !DOCS_PRAZO_RX.test(incomingText) && !/at[ée] quando|qual (o )?prazo|quando (voc[êe] )?consegue/i.test(result.reply || '')) {
      if ((result.reply || '').trim()) result.reply = `${(result.reply || '').trim()}\n\n${PRAZO_Q}`;
      else if (result.noReply) { result.reply = PRAZO_Q; result.noReply = false; }
      return;
    }
    const jaPerguntou = await prisma.message.findFirst({ where: { leadId, direction: 'OUTBOUND', deleted: false, content: { contains: 'coube no seu orçamento', mode: 'insensitive' } }, select: { id: true } });
    if (jaPerguntou) return;
    const reply = (result.reply || '').trim();
    if (reply.includes('?')) return; // a resposta já faz uma pergunta: não empilha outra
    // Dúvida vira oferta (sem "?") e a única pergunta é a do orçamento.
    const falta = [!/d[uú]vida/i.test(reply) && DOUBT_Q, !/(parcela[^.?!]*(coube|cabe)|(coube|cabe)[^.?!]*or[cç]amento)/i.test(reply) && BUDGET_Q].filter(Boolean) as string[];
    if (!falta.length) return;
    if (reply) { result.reply = `${reply}\n\n${falta.join(' ')}`; return; }
    if (result.noReply) { result.reply = falta.join(' '); result.noReply = false; }
  } catch (err) {
    console.error('[AI Auto-reply] Perguntas de dúvida/orçamento não adicionadas:', err);
  }
}

/** O modelo deve responder só com JSON, mas por segurança extrai o primeiro
 *  bloco {...} do texto (cobre o caso raro de markdown/texto extra ao redor).
 *
 *  INCIDENTE REAL (16/09/2026): quando o JSON vem cortado/malformado (ex.:
 *  estourou o max_tokens no meio do extractedFields), o fallback antigo
 *  mandava o TEXTO INTEIRO — chaves, "extractedFields", CPF etc. — como se
 *  fosse a mensagem, e isso foi parar de verdade no WhatsApp de um cliente.
 *  Agora, se o JSON completo não parsear, tenta recuperar só o VALOR de
 *  "reply" na marra (ele normalmente vem primeiro, antes do resto quebrar);
 *  se nem isso der, usa uma mensagem genérica seria — nunca mais o texto
 *  cru. moveToStage/extractedFields são sempre opcionais e validados de
 *  verdade só em applyAiExtractedActions — aqui só extrai o que veio, sem
 *  confiar cegamente no formato. */
/** Tira frases de "parabéns / foi aprovado" (Resposta Rápida de documentos
 *  usada antes da aprovação). */
export function stripApprovalClaims(text: string): string {
  const out = text
    .split('\n')
    .map((line) => line.replace(/[^.!?\n]*(parab[ée]ns|foi aprovad|aprovad[oa] na pr[ée]-?\s?an[áa]lise)[^.!?\n]*[.!?]?\s*/gi, ''))
    .join('\n')
    .replace(/^\s+/, '')
    .replace(/\n{3,}/g, '\n\n');
  return out.trim() ? out.charAt(0).toUpperCase() + out.slice(1) : text;
}

/** Mensagem solta (sem o JSON) que o botão "Sugerir resposta" pode aproveitar (Fabio 06/11). Só texto com cara de mensagem ao cliente: sem pedaço de JSON, sem
 *  raciocínio da IA, sem orientação ao vendedor e sem marca do histórico ("(áudio) …", "[…]", "Cliente: …"). Nunca usado na resposta automática. Pura (testável). */
export function textoSoltoServe(raw: string): boolean {
  const t = String(raw || '').trim();
  if (t.length < 2 || t.length > 1500) return false;
  if (/[{}]|"reply"|"noReply"|```/.test(t)) return false;
  if (/^[([]/.test(t) || /^(cliente|vendedor|ia|equipe|atendente)\s*:/im.test(t)) return false;
  const { pareceRaciocinio } = require('./ai-shared.service') as typeof import('./ai-shared.service');
  const { pareceOrientacaoAoVendedor } = require('./ai-reply-suggestion.service') as typeof import('./ai-reply-suggestion.service');
  return !pareceRaciocinio(t) && !pareceOrientacaoAoVendedor(t);
}

function parseReply(raw: string): AiAutoReplyResult {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) {
    // Sem JSON nenhum: NÃO é "resposta livre segura de mandar". Em 26/10 (Selma) o texto cru era o RACIOCÍNIO da IA ("A cliente disse…", "Preciso continuar a conversa…")
    // e foi ao cliente em 4 mensagens. Fora do formato = nada vai ao cliente (generateAiAutoReply tenta de novo uma vez).
    return { reply: '', noReply: true, handoff: false, formatError: true };
  }

  try {
    const parsed = JSON.parse(match[0]);
    const extractedFields = parsed?.extractedFields && typeof parsed.extractedFields === 'object' && !Array.isArray(parsed.extractedFields)
      ? parsed.extractedFields
      : null;
    // pushColaborador (Fabio 11/11): "não informar nada ao cliente" — vale como noReply mesmo que a IA tenha escrito um texto.
    const pushColaborador = parsePushColaborador(parsed?.pushColaborador);
    if (parsed && (parsed.noReply === true || pushColaborador)) {
      return {
        pushColaborador,
        reply: '',
        noReply: true,
        handoff: false,
        askTeam: typeof parsed.askTeam === 'string' && parsed.askTeam.trim() && parsed.askTeam.trim().toLowerCase() !== 'null' ? parsed.askTeam.trim().slice(0, 1000) : null,
        moveToStage: typeof parsed.moveToStage === 'string' && parsed.moveToStage.trim() ? parsed.moveToStage.trim() : null,
        markLost: typeof parsed.markLost === 'string' && parsed.markLost.trim() ? parsed.markLost.trim() : null,
        stopFollowUp: parsed.stopFollowUp === true,
        moveReason: typeof parsed.moveReason === 'string' && parsed.moveReason.trim() ? parsed.moveReason.trim() : null,
        resumeOn: parseResumeOn(parsed.resumeOn),
        extractedFields,
        runAnalysis: parsed.runAnalysis === true,
        runBanks: parseRunBanks(parsed.runBanks),
        sendSimulation: parseSendSimulation(parsed.sendSimulation),
        sendApproval: parsed.sendApproval === true,
        simulate: parseSimulate(parsed.simulate),
        chooseBank: parseChooseBank(parsed.chooseBank),
        caixaPedido: parsed.caixaPedido === true,
        caixaRota: parsed.caixaRota === true,
        caixaConcorrente: parsed.caixaConcorrente === true,
        certidaoPorEndereco: parseCertidaoPorEndereco(parsed.certidaoPorEndereco),
        imovelSemRegistro: parsed.imovelSemRegistro === true,
        caixaToken: parsed.caixaToken === true,
      };
    }
    if (parsed && typeof parsed.reply === 'string' && parsed.reply.trim()) {
      return {
        reply: stripOpeningInterjection(parsed.reply.trim()),
        callRequest: parsed.callRequest && typeof parsed.callRequest === 'object' && typeof parsed.callRequest.when === 'string' && parsed.callRequest.when.trim()
          ? { when: parsed.callRequest.when.trim(), isoDateTime: typeof parsed.callRequest.isoDateTime === 'string' ? parsed.callRequest.isoDateTime : null }
          : null,
        handoff: parsed.handoff === true,
        handoffReason: parsed.handoff === true && typeof parsed.handoffReason === 'string' && parsed.handoffReason.trim() ? parsed.handoffReason.trim().slice(0, 200) : null,
        askTeam: parsed.handoff !== true && typeof parsed.askTeam === 'string' && parsed.askTeam.trim() && parsed.askTeam.trim().toLowerCase() !== 'null' ? parsed.askTeam.trim().slice(0, 1000) : null,
        moveToStage: typeof parsed.moveToStage === 'string' && parsed.moveToStage.trim() ? parsed.moveToStage.trim() : null,
        markLost: typeof parsed.markLost === 'string' && parsed.markLost.trim() ? parsed.markLost.trim() : null,
        stopFollowUp: parsed.stopFollowUp === true,
        moveReason: typeof parsed.moveReason === 'string' && parsed.moveReason.trim() ? parsed.moveReason.trim() : null,
        resumeOn: parseResumeOn(parsed.resumeOn),
        extractedFields,
        runAnalysis: parsed.runAnalysis === true,
        runBanks: parseRunBanks(parsed.runBanks),
        sendSimulation: parseSendSimulation(parsed.sendSimulation),
        sendApproval: parsed.sendApproval === true,
        simulate: parseSimulate(parsed.simulate),
        chooseBank: parseChooseBank(parsed.chooseBank),
        caixaPedido: parsed.caixaPedido === true,
        caixaRota: parsed.caixaRota === true,
        caixaConcorrente: parsed.caixaConcorrente === true,
        certidaoPorEndereco: parseCertidaoPorEndereco(parsed.certidaoPorEndereco),
        imovelSemRegistro: parsed.imovelSemRegistro === true,
        caixaToken: parsed.caixaToken === true,
        replyTo: normalizarRefCitacao(parsed.replyTo),
        sendDocs: (require('./ai-send-docs.service') as typeof import('./ai-send-docs.service')).parseSendDocs(parsed.sendDocs),
      };
    }
  } catch {
    // JSON malformado/cortado — segue pro resgate abaixo, NUNCA usa `raw`
    // (que contém as chaves { } e o resto do JSON) como mensagem.
  }

  const replyMatch = raw.match(/"reply"\s*:\s*"((?:\\.|[^"\\])*)"/);
  if (replyMatch) {
    try {
      const reply = (JSON.parse(`"${replyMatch[1]}"`) as string).trim();
      if (reply) return { reply: stripOpeningInterjection(reply), handoff: false };
    } catch {
      // segue pro fallback genérico abaixo
    }
  }

  // JSON quebrado sem "reply" recuperável: nada vai ao cliente (antes saía "Recebi sua mensagem! Só um instante…", uma promessa vazia).
  return { reply: '', noReply: true, handoff: false, formatError: true };
}
