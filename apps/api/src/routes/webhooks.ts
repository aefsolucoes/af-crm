import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { PrismaClient } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { processIncomingWhatsApp, processWhatsAppStatus } from '../services/whatsapp.service';
import { processIncomingWhatsAppCall } from '../services/whatsapp-calling.service';
import { createLeadFromSiteForm } from '../services/site-lead.service';

const router = Router();

// ─── Meta Lead Ads ────────────────────────────────────────────────────────────
// Canal desativado a pedido do usuário (2026-08-10) — a tela de configuração
// foi removida e este webhook agora é um "no-op" (responde 200/403 sem
// processar nada), como trava extra além da config já estar inativa no banco.

// GET /api/webhooks/meta-leads — Verificação do webhook pela Meta (desativado)
router.get('/meta-leads', async (_req: Request, res: Response) => {
  res.status(403).end();
});

// POST /api/webhooks/meta-leads — Recebe novo lead de formulário (desativado)
router.post('/meta-leads', async (_req: Request, res: Response) => {
  // Meta exige resposta 200 imediata; canal desativado, então não processa nada.
  // Lógica original (criar contato/lead a partir do formulário) preservada no
  // histórico do git — buscar o commit anterior a esta mudança se precisar
  // reativar um dia.
  res.status(200).end();
});

// WhatsApp Cloud API webhook — verification
router.get('/whatsapp', async (req: Request, res: Response) => {
  const mode      = req.query['hub.mode']         as string | undefined;
  const token     = req.query['hub.verify_token'] as string | undefined;
  const challenge = req.query['hub.challenge']    as string | undefined;

  console.log(`[WhatsApp] Webhook verify — mode=${mode} token=${token} challenge=${challenge}`);

  if (mode !== 'subscribe' || !token || !challenge) {
    console.warn('[WhatsApp] Verificação inválida: parâmetros ausentes');
    return res.status(403).end();
  }

  // 1) Fallback: check against env var (works even before DB is set up)
  const envToken = process.env.WHATSAPP_VERIFY_TOKEN;
  if (envToken && token === envToken) {
    console.log('[WhatsApp] Webhook verificado via env var!');
    return res.status(200).send(challenge);
  }

  // 2) DB lookup — find any account config that has this verify token
  try {
    const config = await prisma.whatsAppConfig.findFirst({
      where: { verifyToken: token },
    });

    if (config) {
      console.log(`[WhatsApp] Webhook verificado via DB! accountId=${config.accountId}`);
      return res.status(200).send(challenge);
    }
  } catch (err) {
    console.error('[WhatsApp] Erro ao buscar config no DB:', err);
  }

  console.warn(`[WhatsApp] Token não encontrado: "${token}"`);
  return res.status(403).end();
});

// Assinatura da Meta (auditoria de segurança, Fabio 14/12): sem isso qualquer um na internet fazia POST aqui com o phone_number_id e injetava
// mensagens "do cliente" (a IA respondia, o card andava). A Meta assina o corpo com o App Secret (X-Hub-Signature-256 = sha256=HMAC).
// META_APP_SECRET no Railway (pode ter mais de um, separados por vírgula). Sem a variável, ainda aceita (não derruba o recebimento) e avisa no log.
let avisoSemSegredo = 0;
function assinaturaMetaOk(req: Request): boolean {
  const segredos = String(process.env.META_APP_SECRET || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!segredos.length) {
    if (Date.now() - avisoSemSegredo > 3_600_000) { avisoSemSegredo = Date.now(); console.warn('[WhatsApp] META_APP_SECRET não configurado: webhook aceito SEM conferir a assinatura da Meta.'); }
    return true;
  }
  const raw = (req as any).rawBody as Buffer | undefined;
  const veio = String(req.headers['x-hub-signature-256'] || '');
  if (!raw || !veio.startsWith('sha256=')) return false;
  const recebido = Buffer.from(veio.slice(7), 'hex');
  return segredos.some((s) => {
    const esperado = crypto.createHmac('sha256', s).update(raw).digest();
    return esperado.length === recebido.length && crypto.timingSafeEqual(esperado, recebido);
  });
}

// WhatsApp Cloud API webhook — receive messages
router.post('/whatsapp', async (req: Request, res: Response) => {
  if (!assinaturaMetaOk(req)) {
    console.warn('[WhatsApp] Webhook com assinatura inválida — ignorado.');
    return res.status(401).end();
  }
  // Always respond 200 immediately (Meta requires it)
  res.status(200).end();

  try {
    const body = req.body;
    if (body?.object !== 'whatsapp_business_account') return;

    // Find which account this phone belongs to
    const phoneNumberId = body?.entry?.[0]?.changes?.[0]?.value?.metadata?.phone_number_id;
    const config = await prisma.whatsAppConfig.findFirst({
      where: { phoneNumberId },
    });

    if (!config) {
      console.warn('[WhatsApp] Nenhuma conta encontrada para phoneNumberId:', phoneNumberId);
      return;
    }

    const io = (req as any).app.get('io');

    // Processa status updates (delivered/read) — não precisa de config de conta
    await processWhatsAppStatus(body, io);

    // Processa mensagens recebidas — no MESMO setor do número que recebeu
    // (cada departamento pode ter seu próprio número na API Oficial).
    await processIncomingWhatsApp(body, config.accountId, io, config.departmentId);

    // Processa sinalização de chamada de voz (Calling API) — mesmo padrão,
    // no-op se o payload não tiver `calls`.
    await processIncomingWhatsAppCall(body, config.accountId, io, config.departmentId);
  } catch (err) {
    console.error('[WhatsApp] Webhook POST error:', err);
  }
});

// ─── Formulário do site (fora do CRM) ──────────────────────────────────────
// Site externo (campanha do Meta Ads leva o cliente até lá) chama isso
// direto do SERVIDOR dele quando o formulário é preenchido — sem
// authMiddleware (não é um usuário logado no CRM), autenticado por uma
// chave própria (Account.leadIntakeApiKey, gerada em Configurações → Site).
router.post('/site-lead', async (req: Request, res: Response) => {
  try {
    const apiKey = req.header('X-Api-Key');
    if (!apiKey) return res.status(401).json({ error: 'X-Api-Key ausente' });

    const account = await prisma.account.findFirst({ where: { leadIntakeApiKey: apiKey }, select: { id: true } });
    if (!account) return res.status(401).json({ error: 'Chave inválida' });

    const { name, phone, email, department, customFields } = req.body || {};
    const io = (req as any).app.get('io');
    const result = await createLeadFromSiteForm(account.id, { name, phone, email, department, customFields }, io);

    if (!result.ok) return res.status(result.status).json({ error: result.error });
    // Ecoa o que foi de fato recebido em customFields — serve pra quem está
    // implementando o lado do site confirmar na hora, pela própria resposta
    // do POST, se os valores (valor_imovel, valor_credito etc.) chegaram ou
    // não, sem precisar abrir o CRM pra checar o card.
    const receivedCustomFieldKeys = customFields && typeof customFields === 'object' ? Object.keys(customFields) : [];
    res.status(201).json({
      ok: true,
      leadId: result.leadId,
      created: result.created,
      receivedCustomFieldKeys,
      warning: receivedCustomFieldKeys.length === 0
        ? 'Nenhum campo extra recebido em "customFields" — só nome/telefone/e-mail/setor chegaram. Se o formulário captura valor do imóvel, entrada, prazo etc., confira se o POST do site está mandando um objeto "customFields" com essas chaves.'
        : undefined,
    });
  } catch (err) {
    console.error('[Site Lead] Webhook POST error:', err);
    res.status(500).json({ error: 'Erro ao processar o lead' });
  }
});

// Instagram Graph API webhook
router.get('/instagram', (req: Request, res: Response) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === process.env.INSTAGRAM_VERIFY_TOKEN) {
    res.status(200).send(challenge);
  } else {
    res.status(403).end();
  }
});

router.post('/instagram', (req: Request, res: Response) => {
  console.log('[Instagram webhook]', JSON.stringify(req.body, null, 2));
  res.status(200).end();
});

// Telegram Bot webhook
router.post('/telegram', (req: Request, res: Response) => {
  console.log('[Telegram webhook]', JSON.stringify(req.body, null, 2));
  res.status(200).end();
});

export default router;
