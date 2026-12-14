import { Router, Response } from 'express';
import { z } from 'zod';
import { authMiddleware, AuthRequest } from '../middleware/auth';
import { loadPerms } from '../middleware/permission';
import { validate } from '../middleware/validate';
import { getMessages, createMessage, getConversations, sendOutboundWhatsApp, sendOutboundWhatsAppTemplate, retryTemplateMessage, markConversationRead, getAttachment, sendOutboundMedia, forwardMessage, findOrCreateLeadByPhone, deleteMessage, reactToMessage, setMessagePinned, setMessageStarred, getScopeNumberIds, getInboxSectors } from '../services/message.service';
import { downloadDriveFile } from '../services/google.service';
import { getScopeDepartmentIds } from '../services/department.service';
import { runAutomations } from '../services/automation.service';
import { logActivity } from '../services/activity.service';
import { sendGenericEmail } from '../services/email.service';
import { PrismaClient } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { recordSendOrigin, saveSendLocation, listSendLocations, getSendLocationSetting, promptAllowedFor, setSendLocationSetting, recordLocationPing, listLocationEvents } from '../services/send-location.service';

/* Localização da equipe (Configurações → Localização): só o Fabio vê e mexe (Fabio 23/11: "deixa a aba localizacao mostrando apenas para mim, fabio").
 * Outros admins (Andreia) ficam de fora. LOCALIZACAO_EMAILS no ambiente troca a lista (vírgula). O front esconde a aba pela mesma regra. */
const LOCALIZACAO_EMAILS = (process.env.LOCALIZACAO_EMAILS || 'fabio@aefsolucoesfinanceiras.com.br').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
async function podeVerLocalizacao(req: AuthRequest): Promise<boolean> {
  if (req.user!.role !== 'ADMIN') return false;
  const u = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { email: true } }).catch(() => null);
  return !!u?.email && LOCALIZACAO_EMAILS.includes(u.email.trim().toLowerCase());
}


/** Registro silencioso: "Fulano respondeu <cliente>". Fire-and-forget.
 *  Também desliga a IA da conversa (pedido do Fabio): alguém do time
 *  respondeu, então um humano assumiu — a IA não fala por cima dele. As
 *  automações de etapa (ex.: entrar em Aguardando Documentação) podem
 *  religar depois. */
function logClientReply(req: AuthRequest, leadId: string) {
  logActivity({
    accountId: req.user!.accountId,
    userId: req.user!.id,
    action: 'client_replied',
    leadId,
    summary: 'respondeu o cliente',
    channel: 'WHATSAPP',
  });
  // Mandou o que a IA sugeriu (keepAi — Fabio 03/11: "isso sem desativar a IA do card do cliente"): a IA segue ligada.
  if (!req.body?.keepAi) turnOffAiOnHumanReply(req, leadId).catch((err) => console.error('[IA] Falha ao desligar a IA após resposta humana:', err));
}

async function turnOffAiOnHumanReply(req: AuthRequest, leadId: string) {
  // Vale em QUALQUER etapa (Fabio 29/10: "qualquer pessoa da equipe que responde à mão, a IA desliga sozinha — essa regra continua"). O que liga a IA
  // de volta é o card ENTRAR em Aguardando Documentação (lead.service.updateLeadStage / automação "Ativar IA"); a lista de quem está nessa etapa com a
  // IA desligada vai na Supervisão de sexta.
  const { count } = await prisma.lead.updateMany({
    where: { id: leadId, accountId: req.user!.accountId, aiAutoReplyActive: true },
    data: { aiAutoReplyActive: false },
  });
  if (!count) return;
  const io = (req as any).app.get('io');
  io?.to(`lead:${leadId}`).emit('lead_ai_toggled', { leadId, active: false });
  await prisma.note.create({ data: { leadId, type: 'COMMENT', content: 'IA desligada automaticamente: alguém da equipe respondeu o cliente.' } }).catch(() => {});
}

const router = Router();

/** Mensagens que as extensões dos bancos leem como a proposta preenchida (mesmas marcas de buildData nas extensões). */
const PROPOSTA_MARCAS = ['Proposta preenchida no site', '[PROPOSTA RECEBIDA]', 'Preenchi a proposta', 'Proposta manual'];
const PROPOSTA_RX = /Proposta preenchida no site|\[PROPOSTA RECEBIDA\]|Preenchi a proposta|Proposta manual/i;
router.use(authMiddleware);

/** Diagnóstico temporário (16/09/2026) — guarda só o ÚLTIMO áudio de voz que
 *  passou pelo /send-media com transcodeAudio (bruto + convertido), pra dar
 *  pra investigar por que a Meta recusa mesmo depois da conversão no
 *  servidor. Sem persistência (cai ao reiniciar), só ADMIN acessa. Remover
 *  as rotas /debug/last-audio* junto com isto depois de resolvido. */
let lastAudioDebug: { raw: Buffer; transcoded: Buffer | null; mimeType: string; error: string | null; at: Date } | null = null;

// Teste pontual do SMTP recém configurado (Titan) — ADMIN manda um e-mail de
// teste pra si mesmo. Remover depois de confirmado.
router.post('/debug/test-email', async (req: AuthRequest, res: Response) => {
  if (req.user!.role !== 'ADMIN') return res.status(403).json({ error: 'Só admin' });
  const to = String(req.body?.to || '');
  if (!to) return res.status(400).json({ error: 'to é obrigatório' });
  console.log(`[EmailTest] Tentando enviar pra ${to} via ${process.env.SMTP_HOST}:${process.env.SMTP_PORT}...`);
  try {
    await sendGenericEmail(
      to,
      'Teste de envio — AF CRM',
      'Este é um e-mail de teste do envio automático de follow-up do AF CRM.\n\nSe você recebeu isso, o SMTP está funcionando certinho.',
      undefined,
      req.user!.accountId,
    );
    console.log(`[EmailTest] Enviado com sucesso pra ${to}`);
    res.json({ ok: true });
  } catch (err: any) {
    console.error('[EmailTest] Falha:', err?.code, err?.message, err?.command);
    res.status(500).json({ error: err?.message || 'Falha ao enviar', code: err?.code });
  }
});

router.get('/debug/last-audio/info', (req: AuthRequest, res: Response) => {
  if (req.user!.role !== 'ADMIN') return res.status(403).json({ error: 'Só admin' });
  if (!lastAudioDebug) return res.status(404).json({ error: 'Nenhum áudio capturado ainda' });
  res.json({
    mimeType: lastAudioDebug.mimeType,
    rawLength: lastAudioDebug.raw.length,
    rawHeaderHex: lastAudioDebug.raw.subarray(0, 32).toString('hex'),
    transcodedLength: lastAudioDebug.transcoded?.length ?? null,
    transcodedHeaderHex: lastAudioDebug.transcoded?.subarray(0, 32).toString('hex') ?? null,
    error: lastAudioDebug.error,
    at: lastAudioDebug.at,
  });
});

router.get('/debug/last-audio', (req: AuthRequest, res: Response) => {
  if (req.user!.role !== 'ADMIN') return res.status(403).json({ error: 'Só admin' });
  if (!lastAudioDebug) return res.status(404).json({ error: 'Nenhum áudio capturado ainda' });
  const which = req.query.which === 'transcoded' ? 'transcoded' : 'raw';
  const buf = which === 'transcoded' ? lastAudioDebug.transcoded : lastAudioDebug.raw;
  if (!buf) return res.status(404).json({ error: 'Não disponível' });
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${which}.bin"`);
  res.send(buf);
});

// Roda o ffmpeg de verdade em cima do áudio capturado e devolve o que ele
// "vê" (duração, stream, codec) — `ffmpeg -i` sem saída sempre "falha" (não
// gerou arquivo nenhum), mas o stderr tem o dump de metadados que queremos.
// Bem mais confiável que só olhar os primeiros bytes do arquivo.
router.get('/debug/last-audio/probe', async (req: AuthRequest, res: Response) => {
  if (req.user!.role !== 'ADMIN') return res.status(403).json({ error: 'Só admin' });
  if (!lastAudioDebug) return res.status(404).json({ error: 'Nenhum áudio capturado ainda' });
  const which = req.query.which === 'transcoded' ? 'transcoded' : 'raw';
  const buf = which === 'transcoded' ? lastAudioDebug.transcoded : lastAudioDebug.raw;
  if (!buf) return res.status(404).json({ error: 'Não disponível' });
  try {
    const { execFile } = require('child_process') as typeof import('child_process');
    const { promisify } = require('util') as typeof import('util');
    const { mkdtemp, writeFile, rm } = require('fs/promises') as typeof import('fs/promises');
    const { tmpdir } = require('os') as typeof import('os');
    const path = require('path') as typeof import('path');
    const ffmpegPath = require('ffmpeg-static') as string;
    const execFileAsync = promisify(execFile);
    const dir = await mkdtemp(path.join(tmpdir(), 'af-probe-'));
    const inputPath = path.join(dir, which === 'transcoded' ? 'input.ogg' : 'input.bin');
    try {
      await writeFile(inputPath, buf);
      let stderr = '';
      try {
        await execFileAsync(ffmpegPath, ['-i', inputPath], { timeout: 15_000 });
      } catch (err: any) {
        stderr = err?.stderr || err?.message || String(err);
      }
      res.json({ which, length: buf.length, ffmpegOutput: stderr });
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  } catch (err: any) {
    res.status(500).json({ error: err?.message || String(err) });
  }
});

const messageSchema = z.object({
  content: z.string().min(1),
  direction: z.enum(['INBOUND', 'OUTBOUND']),
  channel: z.enum(['WHATSAPP', 'INSTAGRAM', 'TELEGRAM', 'WEBCHAT', 'EMAIL']),
  leadId: z.string(),
  // Resposta com citação (como no WhatsApp) — id/remetente/conteúdo da
  // mensagem original, escolhida pelo usuário na Inbox.
  replyToExternalId: z.string().optional(),
  replyToFromMe: z.boolean().optional(),
  replyToContent: z.string().optional(),
  replyToSender: z.string().optional(),
  // Botão de uma Resposta rápida com botão — um OU outro, nunca os dois (ver
  // sendOutboundWhatsApp). Vem da tela de Templates → Respostas rápidas.
  buttons: z.array(z.string().min(1).max(20)).max(3).optional(),
  ctaButton: z.object({ text: z.string().min(1).max(20), url: z.string().min(1) }).optional(),
  // Mensagem/template que veio de uma SUGESTÃO da IA (Sugerir resposta / chat do Resumo): a IA do card continua ligada (Fabio 03/11).
  keepAi: z.boolean().optional(),
});

router.get('/', async (req: AuthRequest, res: Response) => {
  const { leadId, limit, before } = req.query;
  const scopeDepartmentIds = await getScopeDepartmentIds(req.user!.accountId, req.user!.id, req.user!.role);
  const scopeNumberIds = await getScopeNumberIds(req.user!.accountId, req.user!.id, req.user!.role);
  if (leadId) {
    try {
      // Paginado (ver comentário em getMessages) — `limit` e `before`
      // opcionais, default cobre o caso de sempre (conversa aberta pela
      // primeira vez, sem cursor).
      const parsedBefore = before ? new Date(String(before)) : undefined;
      // Extensões dos bancos (pedem limit=200, sem cursor) recebem a CONVERSA INTEIRA (Fabio 05/11: "pode ajustar para que receba a conversa inteira" — a proposta
      // da Fernanda Karita estava antes das 200 últimas). A Inbox pede 50 e pagina com `before`: continua igual.
      const conversaInteira = !parsedBefore && Number(limit) >= 200;
      const parsedLimit = conversaInteira ? 3000 : limit ? Math.min(Math.max(Number(limit) || 50, 1), 200) : 50;
      const messages = await getMessages(leadId as string, req.user!.accountId, scopeDepartmentIds, scopeNumberIds, parsedLimit, parsedBefore);
      if (messages === null) { res.status(404).json({ error: 'Conversa não encontrada' }); return; }
      // Conversa com mais de 3.000 mensagens: a proposta mais nova vem junto mesmo assim, no começo da lista (sem ela a extensão dá "não achei a proposta preenchida na conversa").
      if (conversaInteira && !messages.some((m) => m.direction === 'INBOUND' && PROPOSTA_RX.test(m.content || ''))) {
        const props = await prisma.message.findMany({
          where: { leadId: leadId as string, direction: 'INBOUND', deleted: false, OR: PROPOSTA_MARCAS.map((c) => ({ content: { contains: c, mode: 'insensitive' as const } })), NOT: { content: { contains: 'aefsolucoesfinanceiras.com.br/proposta' } } },
          orderBy: { createdAt: 'desc' }, take: 2,
          include: { attachments: { select: { id: true, fileName: true, mimeType: true, driveFileId: true } }, sentBy: { select: { id: true, name: true } } },
        });
        if (props.length) { res.json([...props.reverse(), ...messages]); return; }
      }
      res.json(messages);
    } catch {
      res.status(500).json({ error: 'Erro ao buscar mensagens' });
    }
  } else {
    try {
      const conversations = await getConversations(req.user!.accountId, scopeDepartmentIds, scopeNumberIds);
      res.json(conversations);
    } catch {
      res.status(500).json({ error: 'Erro ao buscar conversas' });
    }
  }
});

// Serve os bytes de um anexo (imagem/documento) recebido no WhatsApp
// GET /api/messages/search?q= — conversas que têm o texto (ou o número, sem
// pontuação: CPF, telefone) em alguma mensagem. A Inbox junta com a busca por
// nome/telefone/CPF do card (Fabio 01/10). Devolve o trecho achado.
router.get('/search', async (req: AuthRequest, res: Response) => {
  try {
    const q = String(req.query.q || '').trim().slice(0, 100);
    const digits = q.replace(/\D/g, '');
    const isNumber = digits.length >= 6 && /^[\d\s.\-/()]+$/.test(q);
    if (q.length < 3) return res.json([]);
    const rows: { leadId: string; content: string }[] = isNumber
      ? await prisma.$queryRawUnsafe(
          `SELECT DISTINCT ON (m."leadId") m."leadId", m.content FROM "Message" m JOIN "Lead" l ON l.id = m."leadId"
           WHERE l."accountId" = $1 AND m.deleted = false AND regexp_replace(m.content, '\\D', '', 'g') LIKE $2
           ORDER BY m."leadId", m."createdAt" DESC LIMIT 100`,
          req.user!.accountId, `%${digits}%`)
      : await prisma.$queryRawUnsafe(
          `SELECT DISTINCT ON (m."leadId") m."leadId", m.content FROM "Message" m JOIN "Lead" l ON l.id = m."leadId"
           WHERE l."accountId" = $1 AND m.deleted = false AND m.content ILIKE $2
           ORDER BY m."leadId", m."createdAt" DESC LIMIT 100`,
          req.user!.accountId, `%${q.replace(/[%_\\]/g, (c) => '\\' + c)}%`);
    const snippet = (content: string) => {
      const text = content.replace(/\s+/g, ' ');
      let i = isNumber ? -1 : text.toLowerCase().indexOf(q.toLowerCase());
      if (isNumber) {
        // acha a posição do número no texto original (com pontuação)
        let acc = '';
        for (let k = 0; k < text.length && i < 0; k++) { if (/\d/.test(text[k])) { acc += text[k]; if (acc.endsWith(digits)) i = k; } }
        if (i >= 0) i = Math.max(0, i - 15);
      }
      const start = Math.max(0, (i < 0 ? 0 : i) - 30);
      return (start > 0 ? '…' : '') + text.slice(start, start + 110) + (text.length > start + 110 ? '…' : '');
    };
    res.json(rows.map((r) => ({ leadId: r.leadId, snippet: snippet(r.content) })));
  } catch (err: any) {
    console.error('[Inbox] busca nas mensagens:', err?.message);
    res.status(500).json({ error: 'Erro ao buscar nas mensagens' });
  }
});

// GET /api/messages/inbox-sectors — abas por funil da Inbox (menu lateral)
// com o número de conversas não lidas de cada uma.
router.get('/inbox-sectors', async (req: AuthRequest, res: Response) => {
  try {
    const scopeDepartmentIds = await getScopeDepartmentIds(req.user!.accountId, req.user!.id, req.user!.role);
    const scopeNumberIds = await getScopeNumberIds(req.user!.accountId, req.user!.id, req.user!.role);
    res.json(await getInboxSectors(req.user!.accountId, scopeDepartmentIds, scopeNumberIds));
  } catch (err: any) {
    console.error('[Inbox] setores:', err?.message);
    res.status(500).json({ error: 'Erro ao buscar os funis da Inbox' });
  }
});

router.get('/attachment/:id', async (req: AuthRequest, res: Response) => {
  try {
    const att = await getAttachment(req.params.id, req.user!.accountId);
    if (!att) return res.status(404).json({ error: 'Anexo não encontrado' });
    const isImage = att.mimeType.startsWith('image/');

    // Bytes ainda no banco → serve direto.
    if (att.data) {
      res.setHeader('Content-Type', att.mimeType);
      res.setHeader('Content-Disposition', `${isImage ? 'inline' : 'attachment'}; filename="${encodeURIComponent(att.fileName)}"`);
      return res.send(Buffer.from(att.data as any));
    }

    // Já arquivado no Drive → busca de volta e serve (miniatura inline / download).
    if (att.driveFileId) {
      try {
        const buf = await downloadDriveFile(req.user!.accountId, att.driveFileId, att.mimeType);
        res.setHeader('Content-Type', att.mimeType);
        res.setHeader('Content-Disposition', `${isImage ? 'inline' : 'attachment'}; filename="${encodeURIComponent(att.fileName)}"`);
        res.setHeader('Cache-Control', 'private, max-age=86400');
        return res.send(buf);
      } catch (err) {
        console.error('[Attachment] Falha ao baixar do Drive:', (err as any)?.message);
        return res.status(410).json({ error: 'Arquivo no Google Drive', driveFileId: att.driveFileId });
      }
    }

    return res.status(410).json({ error: 'Arquivo indisponível', driveFileId: att.driveFileId });
  } catch {
    res.status(500).json({ error: 'Erro ao carregar anexo' });
  }
});

// Envia um documento/imagem pelo WhatsApp (base64). Limite de corpo elevado só aqui.
router.post('/send-media', async (req: AuthRequest, res: Response) => {
  const { leadId, fileName, mimeType, dataBase64, caption, transcodeAudio } = req.body as {
    leadId?: string; fileName?: string; mimeType?: string; dataBase64?: string; caption?: string;
    /** true = veio do gravador de voz da Inbox (microfone), não de um arquivo
     *  já pronto — precisa passar pelo ffmpeg do servidor antes de ir pro
     *  WhatsApp (ver services/audio-transcode.service.ts). */
    transcodeAudio?: boolean;
  };
  if (!leadId || !fileName || !mimeType || !dataBase64) {
    return res.status(400).json({ error: 'leadId, fileName, mimeType e dataBase64 são obrigatórios' });
  }
  try {
    const perms = await loadPerms(req);
    if (!perms.inbox_reply) return res.status(403).json({ error: 'Você não tem permissão para enviar mensagens.' });
    let buffer: Buffer = Buffer.from(dataBase64, 'base64');
    if (buffer.length > 25 * 1024 * 1024) {
      return res.status(413).json({ error: 'Arquivo muito grande (máx. 25 MB)' });
    }
    let finalFileName = fileName;
    let finalMimeType = mimeType;
    if (transcodeAudio) {
      // Diagnóstico temporário (16/09/2026): a Meta segue recusando o áudio
      // (131053) mesmo depois da conversão rodar no servidor — precisa ver o
      // arquivo de verdade pra saber por quê. Ver GET /debug/last-audio* logo
      // abaixo. Remover depois de resolvido.
      console.log(`[Audio] recebido do gravador: ${buffer.length} bytes, mimeType="${mimeType}", header=${buffer.subarray(0, 16).toString('hex')}`);
      lastAudioDebug = { raw: buffer, transcoded: null, mimeType, error: null, at: new Date() };
      try {
        const { transcodeToOggOpus } = require('../services/audio-transcode.service') as typeof import('../services/audio-transcode.service');
        buffer = await transcodeToOggOpus(buffer, mimeType);
        console.log(`[Audio] convertido: ${buffer.length} bytes, header=${buffer.subarray(0, 16).toString('hex')}`);
        lastAudioDebug.transcoded = buffer;
        finalFileName = `audio-${Date.now()}.ogg`;
        // O WhatsApp só reconhece como NOTA DE VOZ de verdade (tocável, com
        // forma de onda) com esse mimetype EXATO, "codecs=opus" incluído —
        // sem isso a Meta aceita o envio (fica ✓ no CRM) mas o áudio não
        // toca no destinatário. Incidente real: "audio/ogg" sozinho passava
        // pela validação de upload mas nunca virava um áudio reproduzível.
        finalMimeType = 'audio/ogg; codecs=opus';
      } catch (err) {
        console.error('[Audio] Falha ao converter áudio gravado:', err);
        lastAudioDebug.error = (err as Error)?.message || String(err);
        return res.status(422).json({ error: 'Não consegui converter o áudio gravado. Tente gravar de novo.' });
      }
    }
    const io = req.app.get('io');
    const result = await sendOutboundMedia({
      accountId: req.user!.accountId, leadId, buffer, fileName: finalFileName, mimeType: finalMimeType, caption, userId: req.user!.id, io,
    });
    if (!result.success) return res.status(400).json({ error: result.error });
    await recordSendOrigin(req, (result.message as any)?.id, leadId);
    res.status(201).json(result.message);
    logClientReply(req, leadId);
  } catch {
    res.status(500).json({ error: 'Erro ao enviar o arquivo' });
  }
});

// Recado pra quando o cliente responder (Fabio 14/11, Cleci): conversa de 24 h fechada → o texto fica guardado no card e sai sozinho quando ele responder
// (recado-ao-abrir.service). Reabrir a conversa (template de atualização) continua sendo um envio à parte. `iaDepois` ('ligada' | 'desligada'): como a IA do card
// fica depois que o recado sai (Fabio 18/11). Gravar de novo = editar; DELETE cancela.
router.post('/recado-ao-abrir', async (req: AuthRequest, res: Response) => {
  const { leadId, content, docsSemRespostaHoras, iaDepois } = (req.body || {}) as { leadId?: string; content?: string; docsSemRespostaHoras?: number; iaDepois?: string };
  if (!leadId || !String(content || '').trim()) return res.status(400).json({ error: 'leadId e content são obrigatórios' });
  if (iaDepois !== undefined && iaDepois !== 'ligada' && iaDepois !== 'desligada') return res.status(400).json({ error: 'iaDepois deve ser "ligada" ou "desligada"' });
  try {
    const perms = await loadPerms(req);
    if (!perms.inbox_reply) return res.status(403).json({ error: 'Você não tem permissão para enviar mensagens.' });
    const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId: req.user!.accountId }, select: { id: true } });
    if (!lead) return res.status(404).json({ error: 'Card não encontrado' });
    const u = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { name: true } });
    const { guardarRecadoAoAbrir } = require('../services/recado-ao-abrir.service') as typeof import('../services/recado-ao-abrir.service');
    await guardarRecadoAoAbrir(lead.id, String(content), u?.name || 'equipe', { docsSemRespostaHoras: Number(docsSemRespostaHoras) || 0, ia: iaDepois as any });
    res.json({ ok: true });
  } catch (err: any) { res.status(500).json({ error: err?.message || 'Erro ao guardar o recado' }); }
});

router.delete('/recado-ao-abrir/:leadId', async (req: AuthRequest, res: Response) => {
  try {
    const perms = await loadPerms(req);
    if (!perms.inbox_reply) return res.status(403).json({ error: 'Você não tem permissão para enviar mensagens.' });
    const lead = await prisma.lead.findFirst({ where: { id: req.params.leadId, accountId: req.user!.accountId }, select: { id: true } });
    if (!lead) return res.status(404).json({ error: 'Card não encontrado' });
    const u = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { name: true } });
    const { cancelarRecadoAoAbrir } = require('../services/recado-ao-abrir.service') as typeof import('../services/recado-ao-abrir.service');
    const ok = await cancelarRecadoAoAbrir(lead.id, u?.name || 'equipe');
    res.json({ ok });
  } catch (err: any) { res.status(500).json({ error: err?.message || 'Erro ao cancelar o recado' }); }
});

// Envia um template aprovado pela Meta (API oficial) — único jeito de reabrir
// conversa fora da janela de 24h de atendimento gratuito.
router.post('/send-template', async (req: AuthRequest, res: Response) => {
  const { leadId, templateName, language, bodyParams, previewText } = req.body as {
    leadId?: string; templateName?: string; language?: string; bodyParams?: string[]; previewText?: string;
  };
  if (!leadId || !templateName || !previewText) {
    return res.status(400).json({ error: 'leadId, templateName e previewText são obrigatórios' });
  }
  try {
    const perms = await loadPerms(req);
    if (!perms.inbox_reply) return res.status(403).json({ error: 'Você não tem permissão para enviar mensagens.' });
    const io = req.app.get('io');
    const result = await sendOutboundWhatsAppTemplate({
      accountId: req.user!.accountId, leadId, templateName, language: language || 'pt_BR',
      bodyParams: Array.isArray(bodyParams) ? bodyParams.map(String) : [], previewText, userId: req.user!.id, io,
    });
    if (!result.success) return res.status(400).json({ error: result.error, code: (result as any).code });
    await recordSendOrigin(req, (result.message as any)?.id, leadId);
    res.status(201).json(result.message);
    logClientReply(req, leadId);
  } catch {
    res.status(500).json({ error: 'Erro ao enviar o template' });
  }
});

// Reenvia o MESMO template de uma mensagem já enviada (botão "Tentar de
// novo" numa mensagem com status FAILED) — não reabre o seletor de
// template, usa exatamente o mesmo nome/idioma/variáveis de antes.
router.post('/:id/retry-template', async (req: AuthRequest, res: Response) => {
  try {
    const perms = await loadPerms(req);
    if (!perms.inbox_reply) return res.status(403).json({ error: 'Você não tem permissão para enviar mensagens.' });
    const io = req.app.get('io');
    const result = await retryTemplateMessage({
      accountId: req.user!.accountId, messageId: req.params.id, userId: req.user!.id, io,
    });
    if (!result.success) return res.status(400).json({ error: result.error, code: (result as any).code });
    if ((result.message as any)?.leadId) await recordSendOrigin(req, (result.message as any).id, (result.message as any).leadId);
    res.status(201).json(result.message);
  } catch {
    res.status(500).json({ error: 'Erro ao reenviar o template' });
  }
});

// Encaminha uma mensagem (texto ou anexo) para outra conversa/lead — reenvia
// de verdade pelo WhatsApp da conversa de destino.
router.post('/:id/forward', async (req: AuthRequest, res: Response) => {
  const { toLeadId } = req.body as { toLeadId?: string };
  if (!toLeadId) return res.status(400).json({ error: 'toLeadId é obrigatório' });
  try {
    const perms = await loadPerms(req);
    if (!perms.inbox_reply) return res.status(403).json({ error: 'Você não tem permissão para enviar mensagens.' });
    const io = req.app.get('io');
    const result = await forwardMessage({
      accountId: req.user!.accountId, messageId: req.params.id, toLeadId, userId: req.user!.id, io,
    });
    if (!result.success) return res.status(400).json({ error: result.error });
    await recordSendOrigin(req, (result.message as any)?.id, toLeadId);
    res.status(201).json(result.message);
  } catch {
    res.status(500).json({ error: 'Erro ao encaminhar a mensagem' });
  }
});

// Localização do aparelho no envio (o navegador manda logo depois da mensagem sair; só lê o GPS se o aparelho já permitiu).
router.post('/:id/send-location', async (req: AuthRequest, res: Response) => {
  try {
    res.json({ ok: await saveSendLocation(req, req.params.id, req.body || {}) });
  } catch {
    res.status(500).json({ error: 'Erro ao gravar a localização' });
  }
});

// O navegador pergunta se pode pedir a permissão da localização a esta pessoa (chave geral + lista de quem fica de fora).
router.get('/send-location-config', async (req: AuthRequest, res: Response) => {
  try {
    res.json({ prompt: await promptAllowedFor(req.user!.accountId, req.user!.id) });
  } catch {
    res.json({ prompt: false });
  }
});

// Chaves do pedido de permissão (Configurações → Localização) — só admin.
router.get('/send-location-settings', async (req: AuthRequest, res: Response) => {
  if (!(await podeVerLocalizacao(req))) return res.status(403).json({ error: 'A localização da equipe é só do Fabio' });
  try {
    const [setting, users] = await Promise.all([
      getSendLocationSetting(req.user!.accountId),
      prisma.user.findMany({ where: { accountId: req.user!.accountId }, select: { id: true, name: true, role: true }, orderBy: { name: 'asc' } }),
    ]);
    res.json({ ...setting, users });
  } catch {
    res.status(500).json({ error: 'Erro ao carregar as chaves' });
  }
});

router.put('/send-location-settings', async (req: AuthRequest, res: Response) => {
  if (!(await podeVerLocalizacao(req))) return res.status(403).json({ error: 'A localização da equipe é só do Fabio' });
  try {
    res.json(await setSendLocationSetting(req.user!.accountId, req.body || {}, req.user!.id));
  } catch {
    res.status(500).json({ error: 'Erro ao salvar as chaves' });
  }
});

// Localizador da equipe: um ponto ao abrir o CRM e de 1 em 1 min com o app aberto. O navegador manda; só grava se o aparelho já permite.
router.post('/location-ping', async (req: AuthRequest, res: Response) => {
  try {
    await recordLocationPing(req, req.body || {});
    res.json({ ok: true });
  } catch {
    res.json({ ok: false });
  }
});

// Trajeto (abrir o CRM + enviar mensagem) — só admin.
router.get('/location-events', async (req: AuthRequest, res: Response) => {
  if (!(await podeVerLocalizacao(req))) return res.status(403).json({ error: 'A localização da equipe é só do Fabio' });
  try {
    const d = (v: unknown) => { const t = v ? new Date(String(v)) : null; return t && !isNaN(t.getTime()) ? t : undefined; };
    res.json(await listLocationEvents(req.user!.accountId, { from: d(req.query.from), to: d(req.query.to), userId: req.query.userId ? String(req.query.userId) : undefined }));
  } catch {
    res.status(500).json({ error: 'Erro ao carregar o trajeto' });
  }
});

// Relatório de localização dos envios (Configurações → Localização) — só admin.
router.get('/send-locations', async (req: AuthRequest, res: Response) => {
  if (!(await podeVerLocalizacao(req))) return res.status(403).json({ error: 'A localização da equipe é só do Fabio' });
  try {
    const d = (v: unknown) => { const t = v ? new Date(String(v)) : null; return t && !isNaN(t.getTime()) ? t : undefined; };
    res.json(await listSendLocations(req.user!.accountId, { from: d(req.query.from), to: d(req.query.to), userId: req.query.userId ? String(req.query.userId) : undefined }));
  } catch {
    res.status(500).json({ error: 'Erro ao carregar o relatório' });
  }
});

// Menu de mensagem estilo WhatsApp: apagar/reagir/fixar/favoritar — mesmo
// gate de permissão das outras ações de escrever na conversa.
router.post('/:id/delete', async (req: AuthRequest, res: Response) => {
  try {
    const perms = await loadPerms(req);
    if (!perms.inbox_reply) return res.status(403).json({ error: 'Você não tem permissão para apagar mensagens.' });
    const io = req.app.get('io');
    const result = await deleteMessage({ accountId: req.user!.accountId, messageId: req.params.id, io });
    if (!result.success) return res.status(400).json({ error: result.error });
    res.json(result.message);
  } catch {
    res.status(500).json({ error: 'Erro ao apagar a mensagem' });
  }
});

router.post('/:id/react', async (req: AuthRequest, res: Response) => {
  const { emoji } = req.body as { emoji?: string };
  try {
    const perms = await loadPerms(req);
    if (!perms.inbox_reply) return res.status(403).json({ error: 'Você não tem permissão para reagir a mensagens.' });
    const io = req.app.get('io');
    const result = await reactToMessage({ accountId: req.user!.accountId, messageId: req.params.id, emoji: String(emoji || ''), io });
    if (!result.success) return res.status(400).json({ error: result.error });
    res.json(result.message);
  } catch {
    res.status(500).json({ error: 'Erro ao reagir à mensagem' });
  }
});

router.post('/:id/pin', async (req: AuthRequest, res: Response) => {
  const { pinned } = req.body as { pinned?: boolean };
  try {
    const perms = await loadPerms(req);
    if (!perms.inbox_reply) return res.status(403).json({ error: 'Você não tem permissão para fixar mensagens.' });
    const io = req.app.get('io');
    const result = await setMessagePinned({ accountId: req.user!.accountId, messageId: req.params.id, pinned: !!pinned, io });
    if (!result.success) return res.status(400).json({ error: result.error });
    res.json(result.message);
  } catch {
    res.status(500).json({ error: 'Erro ao fixar a mensagem' });
  }
});

router.post('/:id/star', async (req: AuthRequest, res: Response) => {
  const { starred } = req.body as { starred?: boolean };
  try {
    const perms = await loadPerms(req);
    if (!perms.inbox_reply) return res.status(403).json({ error: 'Você não tem permissão para favoritar mensagens.' });
    const io = req.app.get('io');
    const result = await setMessageStarred({ accountId: req.user!.accountId, messageId: req.params.id, starred: !!starred, io });
    if (!result.success) return res.status(400).json({ error: result.error });
    res.json(result.message);
  } catch {
    res.status(500).json({ error: 'Erro ao favoritar a mensagem' });
  }
});

// Resolve um contato compartilhado no WhatsApp (nome + telefone extraídos do
// cartão) pro botão "Conversar"/"Criar lead" na mensagem — acha o lead se já
// existir (pelo telefone) ou cria um novo, sem precisar digitar nada.
router.post('/contact-card/resolve', async (req: AuthRequest, res: Response) => {
  const { name, phone } = req.body as { name?: string; phone?: string };
  if (!phone?.trim()) return res.status(400).json({ error: 'phone é obrigatório' });
  try {
    const perms = await loadPerms(req);
    if (!perms.inbox_reply) return res.status(403).json({ error: 'Você não tem permissão para criar leads pela Inbox.' });
    const result = await findOrCreateLeadByPhone(req.user!.accountId, phone, name);
    if (!result) return res.status(400).json({ error: 'Não foi possível criar o lead (funil/usuário não configurado)' });
    res.json(result);
    if (result.created) {
      runAutomations({ accountId: req.user!.accountId, trigger: 'NEW_LEAD', leadId: result.leadId, io: (req as any).app.get('io') }).catch(() => {});
    }
  } catch {
    res.status(500).json({ error: 'Erro ao resolver o contato' });
  }
});

// Marca as mensagens recebidas de um lead como lidas (some o contador de não lidas)
router.post('/read', async (req: AuthRequest, res: Response) => {
  const leadId = (req.body?.leadId || req.query.leadId) as string | undefined;
  if (!leadId) return res.status(400).json({ error: 'leadId é obrigatório' });
  try {
    const result = await markConversationRead(leadId, req.user!.accountId);
    res.json(result);
  } catch {
    res.status(500).json({ error: 'Erro ao marcar como lida' });
  }
});

router.post('/', validate(messageSchema), async (req: AuthRequest, res: Response) => {
  try {
    // Segurança (14/12): mensagem do cliente (INBOUND) só nasce pelo canal (webhook/QR), nunca por usuário — dava pra forjar "o cliente disse" e
    // disparar a IA. E o card tem que ser da conta de quem manda.
    if (req.body.direction !== 'OUTBOUND') return res.status(403).json({ error: 'Só é possível enviar mensagens.' });
    const doCard = await prisma.lead.findFirst({ where: { id: String(req.body.leadId || ''), accountId: req.user!.accountId }, select: { id: true } });
    if (!doCard) return res.status(404).json({ error: 'Card não encontrado' });
    // Enviar mensagem exige permissão "responder no Inbox".
    if (req.body.direction === 'OUTBOUND') {
      const perms = await loadPerms(req);
      if (!perms.inbox_reply) return res.status(403).json({ error: 'Você não tem permissão para enviar mensagens.' });
    }
    // If sending OUTBOUND via WhatsApp, use the shared send helper
    if (req.body.direction === 'OUTBOUND' && req.body.channel === 'WHATSAPP') {
      const io = req.app.get('io');
      const result = await sendOutboundWhatsApp({
        accountId: req.user!.accountId,
        leadId: req.body.leadId,
        content: req.body.content,
        userId: req.user!.id,
        replyToExternalId: req.body.replyToExternalId,
        replyToFromMe: req.body.replyToFromMe,
        replyToContent: req.body.replyToContent,
        replyToSender: req.body.replyToSender,
        buttons: req.body.buttons,
        ctaButton: req.body.ctaButton,
        io,
      });
      if (!result.success) {
        return res.status(400).json({ error: result.error, code: (result as any).code });
      }
      await recordSendOrigin(req, (result.message as any)?.id, req.body.leadId);
      res.status(201).json(result.message);
      logClientReply(req, req.body.leadId);
      // Equipe combinou a CAIXA com o cliente na conversa (Fabio 11/11: "ele informar ou a gente"): consulta do nome na CAIXA antes de qualquer documento.
      if (typeof req.body.content === 'string') {
        const { detectarPedidoCaixa } = require('../services/caixa-screening.service') as typeof import('../services/caixa-screening.service');
        detectarPedidoCaixa(req.user!.accountId, req.body.leadId, req.body.content, 'equipe', io).catch((e: any) => console.warn('[CAIXA] pedido da equipe:', e?.message));
      }
      return;
    }

    const message = await createMessage(req.body);

    const io = req.app.get('io');
    if (io) {
      io.to(`lead:${message.leadId}`).emit('new_message', message);
      io.to(`account_${req.user!.accountId}`).emit('new_notification', { leadId: message.leadId, message });
    }

    res.status(201).json(message);
    if (req.body.direction === 'OUTBOUND') logClientReply(req, message.leadId);
  } catch {
    res.status(500).json({ error: 'Erro ao enviar mensagem' });
  }
});

export default router;
