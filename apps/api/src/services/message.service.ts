import { PrismaClient, Direction, Channel } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { sendWhatsAppMessage, sendWhatsAppTemplateMessage, sendWhatsAppButtonsMessage, sendWhatsAppCtaUrlMessage, sendWhatsAppReaction, sendWhatsAppMedia, normalizeBrazilianWhatsAppPhone, formatWhatsAppPhoneDisplay } from './whatsapp.service';
import { downloadDriveFile } from './google.service';
import { sendGenericEmail } from './email.service';
import { normalizeClientName } from '../lib/text';
import { brandSimulationPdf } from './simulation-pdf.service';


/** Telefone "puro" (E.164, sem sufixo @lid/@s.whatsapp.net/@g.us) — a API
 *  Oficial da Meta exige isso e rejeita qualquer outra coisa com "Message
 *  Undeliverable" (código 131026). Contatos que só têm um @lid (herdados do
 *  extinto canal QR/Baileys) não têm telefone de verdade pra API conseguir
 *  mandar — precisam do telefone cadastrado manualmente no card. */
function plainPhone(contact?: { phone?: string | null; whatsappPhone?: string | null } | null): string | undefined {
  const wp = contact?.whatsappPhone?.trim();
  if (wp && !wp.includes('@')) return wp;
  const p = contact?.phone?.trim();
  return p && !p.includes('@') ? p : undefined;
}

/**
 * Mensagens de uma conversa. Confere que o lead é da conta e (se o usuário
 * for de setor(es) específico(s)) de algum deles — senão devolve null, como
 * se a conversa não existisse pra quem está pedindo.
 *
 * Paginado (achado real 2026-09-24: sem limite, uma conversa com meses de
 * histórico mandava milhares de mensagens de uma vez — travava o celular do
 * usuário, e travamento forte o bastante fazia o próprio SO matar a aba,
 * parecendo "o CRM reiniciou sozinho"). `before` = cursor (createdAt de uma
 * mensagem já carregada) pra pedir a leva ANTERIOR a ela — sem `before`,
 * devolve as `limit` mais recentes. Sempre em ordem cronológica (mais antiga
 * primeiro), igual antes — só o TAMANHO do retorno mudou.
 */
export async function getMessages(leadId: string, accountId: string, scopeDepartmentIds: string[] = [], scopeNumberIds: string[] | null = null, limit = 50, before?: Date) {
  const lead = await prisma.lead.findFirst({
    where: { id: leadId, accountId },
    include: { pipeline: { select: { departmentId: true } } },
  });
  if (!lead) return null;
  if (scopeDepartmentIds.length && lead.pipeline.departmentId && !scopeDepartmentIds.includes(lead.pipeline.departmentId)) return null;

  // Mesma restrição por número do getConversations() (lista), aplicada aqui
  // também — senão dava pra abrir uma conversa fora do escopo direto pelo
  // link (leadId), sem passar pela lista filtrada.
  if (scopeNumberIds) {
    const whatsappMsgs = await prisma.message.findMany({
      where: { leadId, channel: 'WHATSAPP' },
      select: { whatsappNumberId: true },
      take: 50,
    });
    if (whatsappMsgs.length > 0) {
      const usedApi = whatsappMsgs.some((m) => !m.whatsappNumberId);
      const usedNumbers = whatsappMsgs.map((m) => m.whatsappNumberId).filter((v): v is string => !!v);
      const allowed = usedNumbers.some((id) => scopeNumberIds.includes(id)) || (usedApi && scopeNumberIds.includes('API'));
      if (!allowed) return null;
    }
  }

  // Busca as mais recentes primeiro (desc, com limit) pra pegar exatamente a
  // LEVA certa mesmo numa conversa gigante, depois inverte pra ordem
  // cronológica de exibição — mesmo truque já usado em checkInactivityAutomations
  // pra pegar só a última mensagem sem escanear tudo.
  const rows = await prisma.message.findMany({
    where: { leadId, ...(before ? { createdAt: { lt: before } } : {}) },
    orderBy: { createdAt: 'desc' },
    take: limit,
    include: {
      attachments: {
        select: { id: true, fileName: true, mimeType: true, driveFileId: true },
      },
      // Nome de quem enviou (só nas mensagens enviadas pela Inbox do CRM).
      sentBy: { select: { id: true, name: true } },
    },
  });
  // E-mail na conversa: quem mandou, pra quem e os anexos vêm do e-mail original (Fabio 30/10).
  const emails = rows.filter((r) => r.channel === 'EMAIL' && r.externalId).map((r) => r.externalId!);
  if (emails.length) {
    const { emailMetaFor, emailLinksFor } = require('./email-inbox.service') as typeof import('./email-inbox.service');
    const { porLinksNoTexto } = require('./email-links') as typeof import('./email-links');
    // E-mail que entrou na conversa sem o endereço dos links ("Clique aqui" sem o href — antes de 14/11): o endereço vem do HTML guardado, só na tela.
    const semLink = rows.filter((r) => r.channel === 'EMAIL' && r.externalId && !/https?:\/\//i.test(r.content)).map((r) => r.externalId!);
    const [meta, links] = await Promise.all([
      emailMetaFor(accountId, leadId, emails).catch(() => null),
      semLink.length ? emailLinksFor(accountId, semLink).catch(() => null) : Promise.resolve(null),
    ]);
    if (meta?.size || links?.size) {
      return rows.reverse().map((r) => {
        if (r.channel !== 'EMAIL' || !r.externalId) return r;
        const l = links?.get(r.externalId);
        const m = meta?.get(r.externalId);
        return { ...r, ...(l?.length ? { content: porLinksNoTexto(r.content, l) } : {}), ...(m ? { email: m } : {}) };
      });
    }
  }
  return rows.reverse();
}

export async function createMessage(data: {
  content: string;
  direction: Direction;
  channel: Channel;
  leadId: string;
  whatsappNumberId?: string;
  sentByUserId?: string;
  externalId?: string;
  status?: string;
  replyToExternalId?: string;
  replyToContent?: string;
  replyToSender?: string;
  templateName?: string;
  templateLanguage?: string;
  templateParams?: string[];
}) {
  return prisma.message.create({
    data: data as any,
    include: { sentBy: { select: { id: true, name: true } } },
  });
}

/** Só dígitos, com DDI: Brasil ganha o 55 (e o 9º dígito); estrangeiro (+34…) fica com o DDI dele (Fabio 15/12) — mesma regra do envio. */
function normalizeBRPhone(raw: string): string {
  return normalizeBrazilianWhatsAppPhone(raw);
}

/** Formata para exibição no card: (61) 99999-9999; estrangeiro +34612345678 */
function formatPhoneDisplay(digits: string): string {
  return formatWhatsAppPhoneDisplay(digits);
}

/**
 * Resolve um funil/estágio de destino para o accountId. Aceita id do estágio
 * (preferido — já define o funil) ou id do funil (usa o 1º estágio dele).
 * Retorna null se os ids não pertencerem à conta / não existirem.
 */
export async function resolveStageTarget(
  accountId: string,
  pipelineId?: string,
  stageId?: string
): Promise<{ pipelineId: string; stageId: string } | null> {
  if (stageId) {
    const stage = await prisma.stage.findFirst({ where: { id: stageId, pipeline: { accountId } } });
    if (stage) return { pipelineId: stage.pipelineId, stageId: stage.id };
  }
  if (pipelineId) {
    const pipeline = await prisma.pipeline.findFirst({
      where: { id: pipelineId, accountId },
      include: { stages: { orderBy: { order: 'asc' }, take: 1 } },
    });
    if (pipeline?.stages.length) return { pipelineId: pipeline.id, stageId: pipeline.stages[0].id };
  }
  return null;
}

/**
 * Encontra (ou cria) um lead a partir de um número de telefone.
 * Preenche os campos do card (participante_1 + telefone_1) para que o
 * telefone apareça no detalhe do lead. Retorna o leadId ou null se não
 * houver funil/usuário configurado.
 * Se `target` (funil/estágio já resolvido) for informado, cria o card nesse
 * estágio — e, se o lead já existir, move-o para lá.
 */
export async function findOrCreateLeadByPhone(
  accountId: string,
  rawPhone: string,
  name?: string,
  target?: { pipelineId: string; stageId: string }
): Promise<{ leadId: string; created: boolean } | null> {
  const phone = normalizeBRPhone(rawPhone);
  const last8 = phone.slice(-8);

  let contact = await prisma.contact.findFirst({
    where: { accountId, OR: [{ whatsappPhone: phone }, { phone: { contains: last8 } }] },
    include: { leads: { take: 1, orderBy: { updatedAt: 'desc' } } },
  });

  const displayName = normalizeClientName(name?.trim() || formatPhoneDisplay(phone));

  if (!contact) {
    contact = await prisma.contact.create({
      data: { name: displayName, whatsappPhone: phone, phone: `+${phone}`, accountId },
      include: { leads: { take: 1, orderBy: { updatedAt: 'desc' } } },
    });
  } else if (!contact.whatsappPhone) {
    await prisma.contact.update({ where: { id: contact.id }, data: { whatsappPhone: phone } });
  }

  const existing = (contact as any).leads?.[0];
  if (existing) {
    // Lead já existe: se pediram um funil/estágio específico, move o card para lá.
    if (target) {
      await prisma.lead.update({
        where: { id: existing.id },
        data: { pipelineId: target.pipelineId, stageId: target.stageId },
      }).catch(() => {});
    }
    return { leadId: existing.id, created: false };
  }

  // Destino do card: o funil/estágio pedido (target) ou a CAIXA DE ENTRADA (regra de 10/09: todo número novo cai nela). Antes era "o 1º funil da conta" — que
  // é o Vendas do Financiamento —, e o card do corretor do Jaime nasceu no fluxo de financiamento (Fabio 11/11: "esse card não deve ir para o fluxo de financiamento").
  let pipelineId = target?.pipelineId;
  let stageId = target?.stageId;
  if (!pipelineId || !stageId) {
    const { getOrCreateInboxPipeline } = require('./department.service') as typeof import('./department.service');
    const inbox = await getOrCreateInboxPipeline(accountId).catch(() => null);
    const pipeline = inbox?.stages?.length ? inbox : await prisma.pipeline.findFirst({
      where: { accountId },
      include: { stages: { orderBy: { order: 'asc' }, take: 1 } },
    });
    if (!pipeline?.stages.length) return null;
    pipelineId = pipeline.id;
    stageId = pipeline.stages[0].id;
  }
  const admin = await prisma.user.findFirst({ where: { accountId } });
  if (!admin) return null;

  const lead = await prisma.lead.create({
    data: {
      name: contact.name,
      accountId,
      pipelineId,
      stageId,
      userId: admin.id,
      contactId: contact.id,
      status: 'OPEN',
      customFields: {
        participante_1: contact.name,
        telefone_1: formatPhoneDisplay(phone),
      } as any,
    },
  });
  return { leadId: lead.id, created: true };
}

/**
 * Envia uma mensagem WhatsApp de saída para o lead pela API Oficial da Meta,
 * grava o registro e emite os eventos de socket — mesma lógica usada tanto
 * pelo envio manual (Inbox) quanto pelo agente de IA.
 */
export async function sendOutboundWhatsApp(params: {
  accountId: string;
  leadId: string;
  content: string;
  /** Usuário do CRM que está enviando (para carimbar "enviado por" na mensagem). */
  userId?: string;
  /** Resposta com citação (como no WhatsApp): id/remetente/conteúdo da mensagem
   *  original, "congelados" no momento do envio — não é uma relação de verdade. */
  replyToExternalId?: string;
  replyToFromMe?: boolean;
  replyToContent?: string;
  replyToSender?: string;
  /** Botões de resposta rápida (ex.: ["Sim","Não"], máx. 3) — usado pelo
   *  Respostas rápidas com botão. Nunca junto com `ctaButton`
   *  — a API do WhatsApp só aceita um tipo por mensagem avulsa. */
  buttons?: string[];
  /** Botão único de link (Respostas rápidas com botão "URL"). */
  ctaButton?: { text: string; url: string };
  io?: { to: (room: string) => { emit: (event: string, payload: unknown) => void } };
}): Promise<{ success: true; message: Awaited<ReturnType<typeof createMessage>> } | { success: false; error: string; code?: string }> {
  const { accountId, leadId, content, userId, replyToExternalId, replyToContent, replyToSender, buttons, ctaButton, io } = params;

  const lead = await prisma.lead.findFirst({
    where: { id: leadId, accountId },
    include: { contact: true, pipeline: { select: { departmentId: true } } },
  });
  if (!lead) return { success: false, error: 'Lead não encontrado' };
  // STOP TOTAL do cliente (botão "Parar" na Análise de Crédito, Fabio 14/10): nada AUTOMÁTICO (sem usuário) vai pra ele — IA, avisos, lembretes, automações. A equipe segue podendo escrever.
  if (!userId && (lead.customFields as any)?._autoPaused) return { success: false, code: 'LEAD_STOPPED', error: 'Cliente PARADO (Stop total): envio automático bloqueado' };
  // Trava final (Fabio 26/10, Selma): envio AUTOMÁTICO (sem pessoa) com cara de raciocínio interno da IA ("A cliente disse…", "Preciso continuar a conversa…") ou pedaço de JSON não sai.
  if (!userId && (require('./ai-shared.service') as typeof import('./ai-shared.service')).pareceRaciocinio(content)) {
    await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `⚠️ Bloqueei uma mensagem automática que parecia raciocínio interno da IA (não foi ao cliente): "${String(content).replace(/\s+/g, ' ').slice(0, 300)}"` } }).catch(() => {});
    return { success: false, code: 'AI_REASONING_BLOCKED', error: 'Mensagem automática bloqueada: parecia raciocínio interno da IA' };
  }

  // A API Oficial exige um número de verdade — @lid (só existia por Baileys/QR) não serve.
  const cloudPhone = plainPhone(lead.contact);
  if (!cloudPhone) {
    return { success: false, code: 'NO_REAL_PHONE', error: 'Este contato só tem um identificador do WhatsApp (@lid), sem telefone de verdade cadastrado — a API Oficial não consegue enviar. Cadastre o telefone no card.' };
  }

  let externalId: string | undefined;
  // A Meta recusou a citação e a mensagem saiu sem ela (sendWhatsAppMessage manda de novo sem citar): não grava a citação na Inbox.
  let citou = !!replyToExternalId;
  // O que fica gravado na Inbox como o texto da mensagem — igual a `content`,
  // exceto quando há botões: eles são um elemento à parte na API Oficial,
  // então anexamos só como registro legível do que foi oferecido.
  let savedContent = content;

  const result = buttons?.length
    ? await sendWhatsAppButtonsMessage(cloudPhone, content, buttons, accountId, lead.pipeline.departmentId)
    : ctaButton
    ? await sendWhatsAppCtaUrlMessage(cloudPhone, content, ctaButton.text, ctaButton.url, accountId, lead.pipeline.departmentId)
    : await sendWhatsAppMessage(cloudPhone, content, accountId, lead.pipeline.departmentId, replyToExternalId);
  if (result.success) {
    externalId = result.externalId;
    if ((result as { semCitacao?: boolean }).semCitacao) citou = false;
    if (buttons?.length) savedContent = `${content}\n\n${buttons.map((b) => `[${b}]`).join('  ')}`;
    else if (ctaButton) savedContent = `${content}\n\n[${ctaButton.text} → ${ctaButton.url}]`;
  } else {
    return { success: false, error: result.error || 'Falha ao enviar mensagem WhatsApp' };
  }

  const message = await createMessage({
    content: savedContent,
    direction: 'OUTBOUND',
    channel: 'WHATSAPP',
    leadId,
    sentByUserId: userId,
    externalId,
    status: 'SENT',
    replyToExternalId: (citou && replyToExternalId) || undefined,
    replyToContent: (citou && replyToContent) || undefined,
    replyToSender: (citou && replyToSender) || undefined,
  });

  if (io) {
    io.to(`lead:${leadId}`).emit('new_message', message);
    io.to(`account_${accountId}`).emit('new_notification', { leadId, message });
  }

  return { success: true, message };
}

/** Envia uma mensagem de TEMPLATE aprovado pela Meta (API oficial) — funciona
 *  mesmo fora da janela de 24h de atendimento gratuito, ao contrário do texto
 *  livre. Só disponível pela API (templates não existem no WhatsApp pessoal/QR). */
export async function sendOutboundWhatsAppTemplate(params: {
  accountId: string;
  leadId: string;
  templateName: string;
  language: string;
  bodyParams: string[];
  /** Texto final (com as variáveis já preenchidas), para exibir na conversa. */
  previewText: string;
  userId?: string;
  io?: { to: (room: string) => { emit: (event: string, payload: unknown) => void } };
}): Promise<{ success: true; message: Awaited<ReturnType<typeof createMessage>> } | { success: false; error: string; code?: string }> {
  const { accountId, leadId, templateName, language, bodyParams, previewText, userId, io } = params;

  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, include: { contact: true, pipeline: { select: { departmentId: true } } } });
  if (!lead) return { success: false, error: 'Lead não encontrado' };
  if (!userId && (lead.customFields as any)?._autoPaused) return { success: false, code: 'LEAD_STOPPED', error: 'Cliente PARADO (Stop total): envio automático bloqueado' };

  // Template só vai pela API Oficial — precisa de telefone de verdade, não @lid.
  const phone = plainPhone(lead.contact);
  if (!phone) return { success: false, code: 'NO_REAL_PHONE', error: 'Este contato só tem um identificador do WhatsApp (@lid), sem telefone de verdade cadastrado — a API Oficial não consegue enviar. Cadastre o telefone no card.' };

  const result = await sendWhatsAppTemplateMessage(phone, templateName, language, bodyParams, accountId, lead.pipeline.departmentId);
  if (!result.success) return { success: false, error: result.error || 'Falha ao enviar template' };

  const message = await createMessage({
    // Template com imagem no topo: a conversa mostra que foi com imagem (o arquivo fica no template).
    content: result.withImage && !previewText.startsWith('🖼️') ? `🖼️ [imagem]\n${previewText}` : previewText,
    direction: 'OUTBOUND',
    channel: 'WHATSAPP',
    leadId,
    sentByUserId: userId,
    externalId: result.externalId,
    status: 'SENT',
    templateName,
    templateLanguage: language,
    templateParams: bodyParams,
  });

  if (io) {
    io.to(`lead:${leadId}`).emit('new_message', message);
    io.to(`account_${accountId}`).emit('new_notification', { leadId, message });
  }

  return { success: true, message };
}

/** Reenvia o MESMO template de uma mensagem que já foi enviada antes (falhou
 *  ou não) — usado pelo botão "Tentar de novo" numa mensagem com status
 *  FAILED. Precisa que a mensagem original tenha sido um envio de template
 *  pela Inbox (templateName preenchido); mensagens de texto/mídia comuns não
 *  têm como reenviar "o mesmo template" porque não são um template. */
export async function retryTemplateMessage(params: {
  accountId: string;
  messageId: string;
  userId?: string;
  io?: { to: (room: string) => { emit: (event: string, payload: unknown) => void } };
}): Promise<{ success: true; message: Awaited<ReturnType<typeof createMessage>> } | { success: false; error: string; code?: string }> {
  const { accountId, messageId, userId, io } = params;

  const original = await prisma.message.findFirst({
    where: { id: messageId, lead: { accountId } },
    select: { leadId: true, templateName: true, templateLanguage: true, templateParams: true, content: true },
  });
  if (!original) return { success: false, error: 'Mensagem não encontrada' };
  if (!original.templateName) return { success: false, error: 'Essa mensagem não foi um template — não dá pra reenviar "o mesmo template".' };

  return sendOutboundWhatsAppTemplate({
    accountId,
    leadId: original.leadId,
    templateName: original.templateName,
    language: original.templateLanguage || 'pt_BR',
    bodyParams: Array.isArray(original.templateParams) ? (original.templateParams as string[]) : [],
    previewText: original.content,
    userId,
    io,
  });
}

/** Envia um e-mail de follow-up (automações) e grava na própria conversa do
 *  lead como uma mensagem de canal EMAIL — mesmo padrão do WhatsApp, pra
 *  ficar tudo visível num lugar só sem precisar de uma tela separada. */
export async function sendOutboundEmail(params: {
  accountId: string;
  leadId: string;
  subject: string;
  body: string;
  /** HTML pronto (ex.: e-mail dos lembretes de documentação); sem ele, o layout simples a partir do texto. */
  html?: string;
  io?: { to: (room: string) => { emit: (event: string, payload: unknown) => void } };
  /** Padrão: o lembrete com o mesmo assunto vai por e-mail só uma vez por cliente (loops de documentos e Follow Up repetem; Fabio 13/11). */
  repetirAssunto?: boolean;
}): Promise<{ success: true; message: Awaited<ReturnType<typeof createMessage>> } | { success: false; error: string; code?: string }> {
  const { accountId, leadId, subject, body, html, io } = params;

  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, include: { contact: true } });
  if (!lead) return { success: false, error: 'Lead não encontrado' };

  const to = lead.contact?.email?.trim();
  if (!to) return { success: false, code: 'NO_EMAIL', error: 'Este contato não tem e-mail cadastrado — cadastre no card do cliente.' };

  // Endereço que já voltou não recebe os lembretes automáticos (Fabio 09/11) + travas de 13/11.
  const { motivoBloqueioEmail, emailJaEnviado } = require('./email-bounce.service') as typeof import('./email-bounce.service');
  if (!params.repetirAssunto && (await emailJaEnviado(leadId, subject))) return { success: false, code: 'EMAIL_REPEATED', error: 'E-mail não enviado: o cliente já recebeu esse e-mail.' };
  const bloqueio = await motivoBloqueioEmail(accountId, to, { automatico: true });
  if (bloqueio) return { success: false, code: 'EMAIL_BLOCKED', error: `E-mail não enviado: ${bloqueio}.` };

  try {
    await sendGenericEmail(to, subject, body, html, accountId);
  } catch (err) {
    return { success: false, error: (err as Error)?.message || 'Falha ao enviar o e-mail' };
  }

  const message = await createMessage({
    content: `📧 ${subject}\n\n${body}`,
    direction: 'OUTBOUND',
    channel: 'EMAIL',
    leadId,
    status: 'SENT',
  });

  if (io) {
    io.to(`lead:${leadId}`).emit('new_message', message);
    io.to(`account_${accountId}`).emit('new_notification', { leadId, message });
  }

  return { success: true, message };
}

/** Envia um documento/imagem/vídeo/áudio pelo WhatsApp (API Oficial) e salva
 *  na conversa com o anexo. */
export async function sendOutboundMedia(params: {
  accountId: string;
  leadId: string;
  buffer: Buffer;
  fileName: string;
  mimeType: string;
  caption?: string;
  /** Usuário do CRM que está enviando (para carimbar "enviado por"). */
  userId?: string;
  io?: { to: (room: string) => { emit: (event: string, payload: unknown) => void } };
}): Promise<{ success: true; message: any } | { success: false; error: string; code?: string }> {
  const { accountId, leadId, fileName, mimeType, caption, userId, io } = params;
  let buffer = params.buffer;

  const lead = await prisma.lead.findFirst({
    where: { id: leadId, accountId },
    include: { contact: true, pipeline: { select: { departmentId: true } } },
  });
  if (!lead) return { success: false, error: 'Lead não encontrado' };

  // "Evolução das parcelas" original do portal vai pro cliente com a logo A&F (qualquer caminho: Inbox, IA, encaminhar).
  // Só mexe no modelo do portal; qualquer outro PDF segue intacto.
  if (/pdf/i.test(mimeType) || /\.pdf$/i.test(fileName)) {
    try {
      const branded = await brandSimulationPdf(buffer);
      if (branded.recognized) buffer = branded.pdf;
    } catch (err: any) {
      console.error('[SimulationPdf] não consegui pôr a logo, enviando o PDF como veio:', err?.message);
    }
  }

  const cloudPhone = plainPhone(lead.contact);
  if (!cloudPhone) {
    return { success: false, code: 'NO_REAL_PHONE', error: 'Este contato só tem um identificador do WhatsApp (@lid), sem telefone de verdade cadastrado — a API Oficial não consegue enviar. Cadastre o telefone no card.' };
  }

  const result = await sendWhatsAppMedia(cloudPhone, buffer, fileName, mimeType, caption || '', accountId, lead.pipeline.departmentId);
  if (!result.success) return { success: false, error: result.error || 'Falha ao enviar o arquivo pelo WhatsApp.' };
  const externalId = result.externalId;

  const content = `📎 ${fileName}${caption ? ` — ${caption}` : ''}`;
  const message = await prisma.message.create({
    data: {
      content, direction: 'OUTBOUND', channel: 'WHATSAPP', leadId,
      sentByUserId: userId ?? null, read: true, externalId, status: 'SENT',
      attachments: { create: { leadId, fileName, mimeType, data: buffer } },
    },
    include: {
      attachments: { select: { id: true, fileName: true, mimeType: true, driveFileId: true } },
      sentBy: { select: { id: true, name: true } },
    },
  });

  if (io) {
    io.to(`lead:${leadId}`).emit('new_message', message);
    io.to(`account_${accountId}`).emit('new_notification', { leadId, message });
  }

  // Anexo sobe pro Drive na hora e os bytes saem do banco. Sem isso o Postgres
  // enchia (incidentes de 2026-08-05 e 2026-08-26 — disco 100%, CRM fora do ar).
  // Fire-and-forget: falha/Drive desconectado não pode atrapalhar o envio (a
  // mensagem JÁ saiu pro cliente neste ponto) — nesse caso os bytes ficam no
  // banco mesmo, e o arquivamento periódico pega depois. A rota do anexo já
  // sabe servir do Drive quando `data` está vazio.
  for (const att of message.attachments || []) {
    const { autoUploadAttachmentToDrive } = require('./google.service') as typeof import('./google.service');
    autoUploadAttachmentToDrive(accountId, leadId, att.id).catch((err: any) =>
      console.error('[Drive] Auto-upload do anexo falhou:', err?.message));
  }

  return { success: true, message };
}

/** Encaminha uma mensagem (texto ou anexo) para OUTRA conversa/lead — reenvia
 *  de verdade pelo WhatsApp (não é só copiar no banco) e marca de onde veio,
 *  para aparecer com a etiqueta "Encaminhada de X" na conversa de destino. */
export async function forwardMessage(params: {
  accountId: string;
  messageId: string;
  toLeadId: string;
  userId?: string;
  io?: { to: (room: string) => { emit: (event: string, payload: unknown) => void } };
}): Promise<{ success: true; message: any } | { success: false; error: string }> {
  const { accountId, messageId, toLeadId, userId, io } = params;

  const source = await prisma.message.findUnique({
    where: { id: messageId },
    include: { attachments: true, lead: { select: { id: true, accountId: true, name: true } } },
  });
  if (!source || source.lead.accountId !== accountId) return { success: false, error: 'Mensagem não encontrada' };
  if (source.leadId === toLeadId) return { success: false, error: 'Escolha uma conversa diferente da atual' };

  const toLead = await prisma.lead.findFirst({ where: { id: toLeadId, accountId } });
  if (!toLead) return { success: false, error: 'Conversa de destino não encontrada' };

  let result: { success: true; message: any } | { success: false; error: string };

  const att = source.attachments[0];
  if (att) {
    let buffer: Buffer | null = null;
    try {
      buffer = att.data
        ? Buffer.from(att.data)
        : att.driveFileId
        ? await downloadDriveFile(accountId, att.driveFileId, att.mimeType)
        : null;
    } catch (err: any) {
      return { success: false, error: `Falha ao baixar o anexo original: ${err?.message || 'erro desconhecido'}` };
    }
    if (!buffer) return { success: false, error: 'Não foi possível recuperar o arquivo desta mensagem.' };
    const caption = source.content.includes(' — ') ? source.content.split(' — ').slice(1).join(' — ') : undefined;
    result = await sendOutboundMedia({ accountId, leadId: toLeadId, buffer, fileName: att.fileName, mimeType: att.mimeType, caption, userId, io });
  } else {
    result = await sendOutboundWhatsApp({ accountId, leadId: toLeadId, content: source.content, userId, io });
  }

  if (!result.success) return result;

  const patched = await prisma.message.update({
    where: { id: result.message.id },
    data: { forwardedFromLeadId: source.leadId, forwardedFromLeadName: source.lead.name },
    include: {
      attachments: { select: { id: true, fileName: true, mimeType: true, driveFileId: true } },
      sentBy: { select: { id: true, name: true } },
    },
  });

  // Nota: sendOutbound*/sendOutboundMedia já emitiram "new_message" (antes de
  // gravarmos forwardedFromLeadId); o front dedupa por id, então não reemitimos
  // aqui. Quem estiver com a conversa de destino aberta na hora vê a mensagem
  // no ato — só a etiqueta "Encaminhada de X" aparece ao reabrir/recarregar.

  return { success: true, message: patched };
}

type MessageActionIO = { to: (room: string) => { emit: (event: string, payload: unknown) => void } };
type MessageActionResult = { success: true; message: any } | { success: false; error: string };

/** "Apagar pra mim" (local, sempre) — a API Oficial não dá acesso a "apagar
 *  pra todos" de verdade (o WhatsApp de verdade também não deixa forçar
 *  apagar do celular de quem recebeu). */
export async function deleteMessage(params: { accountId: string; messageId: string; io?: MessageActionIO }): Promise<MessageActionResult> {
  const { accountId, messageId, io } = params;
  const msg = await prisma.message.findUnique({
    where: { id: messageId },
    include: { lead: { select: { id: true, accountId: true, contact: true } } },
  });
  if (!msg || msg.lead.accountId !== accountId) return { success: false, error: 'Mensagem não encontrada' };
  if (msg.deleted) return { success: true, message: msg };

  const updated = await prisma.message.update({ where: { id: messageId }, data: { deleted: true, deletedAt: new Date() } });
  if (io) io.to(`lead:${msg.leadId}`).emit('message_deleted', { id: messageId });
  return { success: true, message: updated };
}

/** Reage (ou remove a própria reação, emoji='') a uma mensagem — minha ou do
 *  cliente. Sempre grava local; a chamada de verdade pro WhatsApp é melhor
 *  esforço (não falha a operação toda se a API recusar). */
export async function reactToMessage(params: { accountId: string; messageId: string; emoji: string; io?: MessageActionIO }): Promise<MessageActionResult> {
  const { accountId, messageId, emoji, io } = params;
  const msg = await prisma.message.findUnique({
    where: { id: messageId },
    include: { lead: { select: { id: true, accountId: true, contact: true, pipeline: { select: { departmentId: true } } } } },
  });
  if (!msg || msg.lead.accountId !== accountId) return { success: false, error: 'Mensagem não encontrada' };
  if (!msg.externalId) return { success: false, error: 'Essa mensagem não pode receber reação.' };

  const phone = msg.lead.contact?.whatsappPhone || msg.lead.contact?.phone;
  if (phone) {
    const outcome = await sendWhatsAppReaction(phone, msg.externalId, emoji, accountId, msg.lead.pipeline?.departmentId ?? null);
    if (!outcome.success) console.warn(`[Messages] Reagir via API Oficial falhou: ${outcome.error}`);
  }

  const current = (Array.isArray(msg.reactions) ? msg.reactions : []) as { emoji: string; fromMe: boolean; at: string }[];
  const withoutMine = current.filter((r) => !r.fromMe);
  const next = emoji ? [...withoutMine, { emoji, fromMe: true, at: new Date().toISOString() }] : withoutMine;
  const updated = await prisma.message.update({ where: { id: messageId }, data: { reactions: next as any } });
  if (io) io.to(`lead:${msg.leadId}`).emit('message_reaction', { id: messageId, reactions: next });
  return { success: true, message: updated };
}

/** Fixar/Favoritar — só local, o WhatsApp de verdade também não sincroniza
 *  isso via API (é estado do app/cliente, não da conversa em si). */
export async function setMessagePinned(params: { accountId: string; messageId: string; pinned: boolean; io?: MessageActionIO }): Promise<MessageActionResult> {
  const { accountId, messageId, pinned, io } = params;
  const msg = await prisma.message.findUnique({ where: { id: messageId }, include: { lead: { select: { accountId: true } } } });
  if (!msg || msg.lead.accountId !== accountId) return { success: false, error: 'Mensagem não encontrada' };
  const updated = await prisma.message.update({ where: { id: messageId }, data: { pinned, pinnedAt: pinned ? new Date() : null } });
  if (io) io.to(`lead:${msg.leadId}`).emit('message_pinned', { id: messageId, pinned });
  return { success: true, message: updated };
}

export async function setMessageStarred(params: { accountId: string; messageId: string; starred: boolean; io?: MessageActionIO }): Promise<MessageActionResult> {
  const { accountId, messageId, starred, io } = params;
  const msg = await prisma.message.findUnique({ where: { id: messageId }, include: { lead: { select: { accountId: true } } } });
  if (!msg || msg.lead.accountId !== accountId) return { success: false, error: 'Mensagem não encontrada' };
  const updated = await prisma.message.update({ where: { id: messageId }, data: { starred } });
  if (io) io.to(`lead:${msg.leadId}`).emit('message_starred', { id: messageId, starred });
  return { success: true, message: updated };
}

export async function markMessagesRead(leadId: string) {
  return prisma.message.updateMany({
    where: { leadId, read: false, direction: Direction.INBOUND },
    data: { read: true },
  });
}

/** Números (WhatsAppNumber.id) + o pseudo-valor "API" que o usuário logado
 *  pode enxergar na Inbox — null = sem restrição (ADMIN, ou ninguém marcou
 *  nada pra esse usuário ainda em Usuários; mesma filosofia de
 *  getScopeDepartmentIds). Busca sempre fresca no banco (nunca vem do JWT) —
 *  mesmo motivo do fix de papel/setor: mudar isso pra alguém já logado
 *  precisa valer rápido, não só depois de relogar. */
export async function getScopeNumberIds(accountId: string, userId: string, role: string): Promise<string[] | null> {
  if (role === 'ADMIN') return null;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { whatsAppNumberIds: true } });
  if (!user || user.whatsAppNumberIds.length === 0) return null;
  return user.whatsAppNumberIds;
}

export async function getConversations(accountId: string, scopeDepartmentIds: string[] = [], scopeNumberIds: string[] | null = null) {
  // UMA consulta, só com o que a lista da Inbox mostra (Fabio 08/10: "o CRM
  // tá travando"). Antes era o Lead inteiro + contato + include de
  // mensagens com take:1 (o Prisma busca TODAS as mensagens e corta em
  // memória) + contagem — 2,5 a 6 s e 2,8 MB a cada mensagem nova, pra cada
  // pessoa com a Inbox aberta. Agora a última mensagem vem por LATERAL
  // (índice leadId+createdAt), a prévia vem cortada e customFields só com as
  // chaves que a busca da Inbox usa (nome, telefone, CPF dos participantes).
  // Mesmos filtros de antes: sem Status/Stories (status@broadcast), escopo
  // de setor do usuário (setor do funil, ou sem setor).
  const rows = await prisma.$queryRawUnsafe<any[]>(`
    SELECT l.id, l.name, l."updatedAt", l."isGroup", l.starred, l."whatsappNumberId", l."aiAutoReplyActive",
           jsonb_strip_nulls(jsonb_build_object(
             'participante_1', l."customFields"->'participante_1', 'participante_2', l."customFields"->'participante_2',
             'telefone_1', l."customFields"->'telefone_1', 'telefone_2', l."customFields"->'telefone_2',
             'cpf_1', l."customFields"->'cpf_1', 'cpf_2', l."customFields"->'cpf_2'
           )) AS "customFields",
           p."departmentId",
           c.id AS c_id, c.name AS c_name, c."whatsappPhone" AS c_wa, c.phone AS c_phone,
           lm.id AS m_id, lm.content AS m_content, lm."createdAt" AS m_at, lm.channel AS m_channel, lm.direction AS m_direction,
           COALESCE(u.n, 0)::int AS unread,
           -- Aba "Remarketing" (Fabio 17/12: o disparo não pode empurrar pra baixo quem a equipe já está atendendo): desde que o card entrou no
           -- remarketing já saiu mensagem nossa e o cliente NUNCA respondeu. Respondeu uma vez → volta pra lista normal de vez.
           CASE WHEN l."customFields"->>'_rmkStartedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}'
                THEN lm.direction = 'OUTBOUND' AND lm."createdAt" >= ((l."customFields"->>'_rmkStartedAt')::timestamptz AT TIME ZONE 'UTC')
                     AND NOT EXISTS (SELECT 1 FROM "Message" mi WHERE mi."leadId" = l.id AND mi.direction = 'INBOUND'
                                       AND mi."createdAt" >= ((l."customFields"->>'_rmkStartedAt')::timestamptz AT TIME ZONE 'UTC'))
                ELSE false END AS rmk
      FROM "Lead" l
      JOIN "Pipeline" p ON p.id = l."pipelineId"
      LEFT JOIN "Contact" c ON c.id = l."contactId"
      JOIN LATERAL (
        SELECT m.id, left(m.content, 160) AS content, m."createdAt", m.channel, m.direction
          FROM "Message" m WHERE m."leadId" = l.id ORDER BY m."createdAt" DESC LIMIT 1
      ) lm ON true
      LEFT JOIN (
        SELECT "leadId", COUNT(*) AS n FROM "Message" WHERE read = false AND direction = 'INBOUND' GROUP BY "leadId"
      ) u ON u."leadId" = l.id
     WHERE l."accountId" = $1
       AND (c.id IS NULL OR c."whatsappPhone" IS NULL OR c."whatsappPhone" NOT LIKE '%@broadcast')
       AND ($2::text[] IS NULL OR p."departmentId" IS NULL OR p."departmentId" = ANY($2::text[]))
     ORDER BY lm."createdAt" DESC`,
    accountId, scopeDepartmentIds.length ? scopeDepartmentIds : null);

  // Todo número de WhatsApp (ou API Oficial, quando whatsappNumberId é null)
  // que JÁ mandou/recebeu alguma mensagem de cada lead — só precisa disso pra
  // quem tem restrição por número (Usuários → "Números de WhatsApp que ele
  // enxerga"); admin pula essa varredura de todas as mensagens.
  const usedNumbersByLead = new Map<string, string[]>();
  const usedApiOficialLeads = new Set<string>();
  if (scopeNumberIds) {
    const numberUsage = await prisma.message.groupBy({
      by: ['leadId', 'whatsappNumberId'],
      where: { lead: { accountId }, channel: 'WHATSAPP' },
    });
    for (const row of numberUsage) {
      if (row.whatsappNumberId) {
        const list = usedNumbersByLead.get(row.leadId);
        if (list) list.push(row.whatsappNumberId);
        else usedNumbersByLead.set(row.leadId, [row.whatsappNumberId]);
      } else {
        usedApiOficialLeads.add(row.leadId);
      }
    }
  }

  const conversations = rows.map((r) => ({
    id: r.id as string,
    name: r.name as string,
    updatedAt: r.updatedAt as Date,
    isGroup: r.isGroup as boolean,
    starred: r.starred as boolean,
    whatsappNumberId: r.whatsappNumberId as string | null,
    aiAutoReplyActive: r.aiAutoReplyActive as boolean,
    customFields: r.customFields as Record<string, string>,
    pipeline: { departmentId: r.departmentId as string | null },
    contact: r.c_id ? { id: r.c_id as string, name: r.c_name as string | null, whatsappPhone: r.c_wa as string | null, phone: r.c_phone as string | null } : null,
    messages: [{ id: r.m_id as string, content: r.m_content as string, createdAt: r.m_at as Date, channel: r.m_channel as string, direction: r.m_direction as string }],
    _count: { messages: r.unread as number },
    usedNumberIds: usedNumbersByLead.get(r.id) || [],
    remarketing: r.rmk === true,
  }));

  // Restrição por número: um lead que nunca usou WhatsApp
  // (Instagram/Telegram/Webchat/e-mail) passa direto — a restrição é só
  // sobre canais de WhatsApp, não esconde o resto.
  if (!scopeNumberIds) return conversations;
  return conversations.filter((lead) => {
    const used = usedNumbersByLead.get(lead.id) || [];
    const usedApi = usedApiOficialLeads.has(lead.id);
    if (used.length === 0 && !usedApi) return true;
    return used.some((id) => scopeNumberIds.includes(id)) || (usedApi && scopeNumberIds.includes('API'));
  });
}

/** Abas por funil da Inbox (menu lateral): os setores que o usuário enxerga
 *  + "Caixa de Entrada" (lead sem setor), com quantas conversas não lidas
 *  cada um tem — mesmo critério do "Não lidas" da Inbox (conversa com
 *  mensagem recebida não lida, sem grupo/Status, respeitando setor e
 *  números de WhatsApp do usuário). Consulta leve: só os leads com não lida. */
export async function getInboxSectors(accountId: string, scopeDepartmentIds: string[] = [], scopeNumberIds: string[] | null = null) {
  const departments = await prisma.department.findMany({
    where: { accountId, ...(scopeDepartmentIds.length ? { id: { in: scopeDepartmentIds } } : {}) },
    select: { id: true, name: true },
    orderBy: { name: 'asc' },
  });
  const unreadLeads = await prisma.lead.findMany({
    where: {
      accountId,
      isGroup: false,
      messages: { some: { read: false, direction: 'INBOUND' } },
      OR: [
        { contactId: null },
        { contact: { whatsappPhone: null } },
        { contact: { NOT: { whatsappPhone: { endsWith: '@broadcast' } } } },
      ],
      ...(scopeDepartmentIds.length ? { pipeline: { OR: [{ departmentId: { in: scopeDepartmentIds } }, { departmentId: null }] } } : {}),
    },
    select: { id: true, contact: { select: { whatsappPhone: true } }, pipeline: { select: { departmentId: true } } },
  });
  let leads = unreadLeads.filter((l) => !l.contact?.whatsappPhone?.endsWith('@g.us'));
  if (scopeNumberIds && leads.length) {
    const usage = await prisma.message.groupBy({ by: ['leadId', 'whatsappNumberId'], where: { leadId: { in: leads.map((l) => l.id) }, channel: 'WHATSAPP' } });
    const used = new Map<string, { numbers: string[]; api: boolean }>();
    for (const row of usage) {
      const u = used.get(row.leadId) || { numbers: [], api: false };
      if (row.whatsappNumberId) u.numbers.push(row.whatsappNumberId); else u.api = true;
      used.set(row.leadId, u);
    }
    leads = leads.filter((l) => {
      const u = used.get(l.id);
      if (!u || (!u.numbers.length && !u.api)) return true;
      return u.numbers.some((id) => scopeNumberIds.includes(id)) || (u.api && scopeNumberIds.includes('API'));
    });
  }
  const count = (depId: string | null) => leads.filter((l) => (l.pipeline?.departmentId ?? null) === depId).length;
  return [
    { key: 'all', label: 'Todas as conversas', unread: leads.length },
    ...departments.map((d) => ({ key: d.id, label: d.name, unread: count(d.id) })),
    { key: 'none', label: 'Caixa de Entrada', unread: count(null) },
    // Conversas do remarketing ainda sem resposta (ver getConversations, coluna rmk) — sem contador: são só mensagens nossas.
    { key: 'remarketing', label: 'Remarketing', unread: 0 },
  ];
}

/** Busca um anexo (com bytes) garantindo que pertence à conta. */
export async function getAttachment(id: string, accountId: string) {
  const att = await prisma.messageAttachment.findUnique({ where: { id } });
  if (!att) return null;
  const lead = await prisma.lead.findFirst({ where: { id: att.leadId, accountId }, select: { id: true } });
  if (!lead) return null;
  return att;
}

/** Marca como lidas todas as mensagens recebidas (INBOUND) de um lead. */
export async function markConversationRead(leadId: string, accountId: string) {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { id: true } });
  if (!lead) return { updated: 0 };
  const res = await prisma.message.updateMany({
    where: { leadId, direction: 'INBOUND', read: false },
    data: { read: true },
  });
  return { updated: res.count };
}
