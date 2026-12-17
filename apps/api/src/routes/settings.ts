import { Router, Response } from 'express';
import { z } from 'zod';
import crypto from 'crypto';
import { PrismaClient } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { authMiddleware, AuthRequest } from '../middleware/auth';
import { loadPerms } from '../middleware/permission';
import { validate } from '../middleware/validate';
import { getWhatsAppConfig, saveWhatsAppConfig, listMetaTemplates, createMetaTemplate, deleteMetaTemplate } from '../services/whatsapp.service';
import { createCallPermissionTemplate, findCallPermissionTemplate } from '../services/whatsapp-calling.service';

/** Lê o departmentId de query/body — string vazia ou ausente vira undefined
 *  ("genérica ou a primeira que achar", mesmo comportamento de antes dos
 *  departamentos existirem). */
function readDeptQuery(req: AuthRequest): string | undefined {
  const v = req.query.departmentId;
  return typeof v === 'string' && v ? v : undefined;
}
function readDeptBody(req: AuthRequest): string | null {
  const v = (req.body as { departmentId?: unknown })?.departmentId;
  return typeof v === 'string' && v ? v : null;
}

const router = Router();
router.use(authMiddleware);

// Auditoria de segurança (Fabio 14/12, antes de abrir o CRM pra parceiros): o router só tinha o authMiddleware — qualquer usuário logado (até AGENT, que não tem
// "settings") trocava o token do WhatsApp oficial, lia a chave do formulário do site etc. Só o front escondia a tela. Agora:
// - leituras que a Inbox/Templates/Automações usam ficam abertas (o GET /whatsapp esconde o verifyToken de quem não tem "settings");
// - criar/apagar template de mensagem pede "templates";
// - todo o resto (gravar o número, registrar, assinar WABA, chave do site, Meta leads, teste) pede "settings".
const LEITURA_LIVRE = new Set(['/whatsapp', '/whatsapp/alert', '/whatsapp/templates', '/empresa', '/whatsapp/call-permission-template']);
router.use(async (req: AuthRequest, res: Response, next) => {
  if (req.method === 'GET' && LEITURA_LIVRE.has(req.path)) return next();
  const chave = req.path.startsWith('/whatsapp/templates') ? 'templates' : 'settings';
  try {
    const perms = await loadPerms(req);
    if (!perms[chave]) return res.status(403).json({ error: 'Você não tem permissão para alterar as configurações.' });
    next();
  } catch {
    res.status(500).json({ error: 'Erro ao verificar permissão' });
  }
});

const whatsappSchema = z.object({
  phoneNumberId: z.string().min(1),
  accessToken: z.string().min(1),
  verifyToken: z.string().min(6),
  active: z.boolean(),
});

// GET /api/settings/whatsapp?departmentId=xxx — sem departmentId, pega a
// config "genérica" (ou a única que a conta tiver — contas com 1 setor só).
router.get('/whatsapp', async (req: AuthRequest, res: Response) => {
  try {
    const config = await getWhatsAppConfig(req.user!.accountId, readDeptQuery(req));
    if (!config) return res.json(null);

    // Mask token for security — o verifyToken só pra quem tem "settings" (a Inbox só usa o "active").
    const podeVer = (await loadPerms(req)).settings;
    res.json({
      phoneNumberId: config.phoneNumberId,
      accessToken: podeVer ? config.accessToken.slice(0, 8) + '••••••••••••••••' : '',
      verifyToken: podeVer ? config.verifyToken : '',
      active: config.active,
      departmentId: config.departmentId,
      webhookUrl: `${process.env.PUBLIC_API_URL || 'https://af-crm-production.up.railway.app'}/api/webhooks/whatsapp`,
    });
  } catch {
    res.status(500).json({ error: 'Erro ao buscar configurações' });
  }
});

// POST /api/settings/whatsapp — body.departmentId escolhe pra QUAL setor é
// esse número (vazio/ausente = config "genérica", compatível com contas de
// um setor só).
router.post('/whatsapp', async (req: AuthRequest, res: Response) => {
  try {
    const { phoneNumberId, accessToken, verifyToken, active } = req.body;
    const departmentId = readDeptBody(req);

    if (!phoneNumberId || !verifyToken || verifyToken.length < 6) {
      return res.status(400).json({ error: 'phoneNumberId e verifyToken são obrigatórios (min 6 chars)' });
    }
    if (departmentId) {
      const dept = await prisma.department.findFirst({ where: { id: departmentId, accountId: req.user!.accountId } });
      if (!dept) return res.status(400).json({ error: 'Departamento inválido' });
    }

    const existing = await getWhatsAppConfig(req.user!.accountId, departmentId);

    // If accessToken contains mask chars (••), keep the existing token
    const finalToken = (accessToken && !accessToken.includes('•'))
      ? accessToken
      : (existing?.accessToken ?? accessToken ?? '');

    if (!finalToken) {
      return res.status(400).json({ error: 'accessToken é obrigatório na primeira configuração' });
    }

    const config = await saveWhatsAppConfig(req.user!.accountId, departmentId, {
      phoneNumberId,
      accessToken: finalToken,
      verifyToken,
      active: active === true || active === 'true',
    });

    const webhookUrl = `${process.env.PUBLIC_API_URL || 'https://af-crm-production.up.railway.app'}/api/webhooks/whatsapp`;
    res.json({ success: true, active: config.active, webhookUrl });
  } catch (err) {
    console.error('[Settings] Erro ao salvar WhatsApp config:', err);
    res.status(500).json({ error: 'Erro ao salvar configurações' });
  }
});

// GET /api/settings/whatsapp/test — testa se o token + phoneNumberId estão corretos
// Aviso vermelho do WhatsApp (a Meta bloqueou o envio) — o banner do CRM consulta aqui.
router.get('/whatsapp/alert', async (req: AuthRequest, res: Response) => {
  try {
    const { getWhatsAppAlert } = require('../services/whatsapp-alert.service') as typeof import('../services/whatsapp-alert.service');
    res.json(await getWhatsAppAlert(req.user!.accountId));
  } catch {
    res.json({ active: false });
  }
});

router.get('/whatsapp/test', async (req: AuthRequest, res: Response) => {
  try {
    const config = await getWhatsAppConfig(req.user!.accountId, readDeptQuery(req));
    if (!config) return res.status(400).json({ ok: false, error: 'WhatsApp não configurado' });
    if (!config.active) return res.status(400).json({ ok: false, error: 'WhatsApp inativo nas configurações' });

    // Chama a API da Meta para verificar o phoneNumberId (endpoint de perfil do número)
    const testRes = await fetch(
      `https://graph.facebook.com/v19.0/${config.phoneNumberId}?fields=display_phone_number,verified_name`,
      { headers: { Authorization: `Bearer ${config.accessToken}` } }
    );
    const testJson = await testRes.json() as any;

    if (!testRes.ok || testJson.error) {
      const code = testJson.error?.code ?? testRes.status;
      const msg  = testJson.error?.message ?? 'Erro desconhecido';
      return res.json({ ok: false, error: `${msg} (código: ${code})`, code });
    }

    return res.json({
      ok: true,
      phoneNumber: testJson.display_phone_number,
      name: testJson.verified_name,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Falha na conexão com a API da Meta' });
  }
});

// POST /api/settings/whatsapp/register — registra (ativa) o número na Cloud API com o PIN
router.post('/whatsapp/register', async (req: AuthRequest, res: Response) => {
  try {
    const { pin } = req.body as { pin?: string };
    if (!pin || !/^\d{6}$/.test(pin)) {
      return res.status(400).json({ ok: false, error: 'Informe o PIN de 6 dígitos (verificação em duas etapas).' });
    }
    const config = await getWhatsAppConfig(req.user!.accountId, readDeptBody(req));
    if (!config?.phoneNumberId || !config.accessToken) {
      return res.status(400).json({ ok: false, error: 'Configure o Phone Number ID e o Access Token primeiro (e salve).' });
    }
    // Ativa o número na Cloud API. Tira do "Offline" e coloca "Online".
    const r = await fetch(`https://graph.facebook.com/v20.0/${config.phoneNumberId}/register`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', pin }),
    });
    const j = await r.json() as any;
    if (!r.ok || j.error) {
      const code = j.error?.code ?? r.status;
      const msg  = j.error?.error_user_msg || j.error?.message || 'Erro desconhecido';
      return res.json({ ok: false, error: `${msg} (código: ${code})`, code });
    }
    return res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Falha ao ativar o número na Meta' });
  }
});

// POST /api/settings/whatsapp/request-code — envia código de verificação (SMS/voz)
router.post('/whatsapp/request-code', async (req: AuthRequest, res: Response) => {
  try {
    const method = (req.body?.method === 'VOICE' ? 'VOICE' : 'SMS');
    const config = await getWhatsAppConfig(req.user!.accountId, readDeptBody(req));
    if (!config?.phoneNumberId || !config.accessToken) {
      return res.status(400).json({ ok: false, error: 'Configure o Phone Number ID e o Access Token primeiro (e salve).' });
    }
    const r = await fetch(`https://graph.facebook.com/v20.0/${config.phoneNumberId}/request_code`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.accessToken}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code_method: method, language: 'pt_BR' }).toString(),
    });
    const j = await r.json() as any;
    if (!r.ok || j.error) {
      const code = j.error?.code ?? r.status;
      const msg  = j.error?.error_user_msg || j.error?.message || 'Erro desconhecido';
      return res.json({ ok: false, error: `${msg} (código: ${code})`, code });
    }
    return res.json({ ok: true, method });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Falha ao enviar o código de verificação' });
  }
});

// POST /api/settings/whatsapp/verify-code — verifica o código e ativa (registra) com o PIN
router.post('/whatsapp/verify-code', async (req: AuthRequest, res: Response) => {
  try {
    const { code, pin } = req.body as { code?: string; pin?: string };
    if (!code || !/^\d{4,8}$/.test(code)) {
      return res.status(400).json({ ok: false, error: 'Informe o código recebido por SMS/ligação.' });
    }
    if (!pin || !/^\d{6}$/.test(pin)) {
      return res.status(400).json({ ok: false, error: 'Informe um PIN novo de 6 dígitos.' });
    }
    const config = await getWhatsAppConfig(req.user!.accountId, readDeptBody(req));
    if (!config?.phoneNumberId || !config.accessToken) {
      return res.status(400).json({ ok: false, error: 'Configure o Phone Number ID e o Access Token primeiro (e salve).' });
    }
    const auth = { Authorization: `Bearer ${config.accessToken}` };
    // 1) Verifica o código de posse do número
    const vr = await fetch(`https://graph.facebook.com/v20.0/${config.phoneNumberId}/verify_code`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code }).toString(),
    });
    const vj = await vr.json() as any;
    if (!vr.ok || vj.error) {
      const c = vj.error?.code ?? vr.status;
      const m = vj.error?.error_user_msg || vj.error?.message || 'Erro ao verificar o código';
      return res.json({ ok: false, error: `${m} (código: ${c})`, code: c });
    }
    // 2) Registra (ativa) definindo o PIN
    const rr = await fetch(`https://graph.facebook.com/v20.0/${config.phoneNumberId}/register`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', pin }),
    });
    const rj = await rr.json() as any;
    if (!rr.ok || rj.error) {
      const c = rj.error?.code ?? rr.status;
      const m = rj.error?.error_user_msg || rj.error?.message || 'Erro ao ativar';
      return res.json({ ok: false, error: `Código verificado, mas falhou ao ativar: ${m} (código: ${c})`, code: c, verified: true });
    }
    return res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Falha ao verificar/ativar o número' });
  }
});

// POST /api/settings/whatsapp/subscribe-waba — inscreve o app na conta (WABA)
// para RECEBER as mensagens no webhook. Sem isso, o webhook nunca é chamado.
router.post('/whatsapp/subscribe-waba', async (req: AuthRequest, res: Response) => {
  try {
    const { wabaId } = req.body as { wabaId?: string };
    if (!wabaId || !/^\d{6,}$/.test(wabaId)) {
      return res.status(400).json({ ok: false, error: 'Informe o ID da conta do WhatsApp Business (WABA).' });
    }
    const departmentId = readDeptBody(req);
    const config = await getWhatsAppConfig(req.user!.accountId, departmentId);
    if (!config?.accessToken) {
      return res.status(400).json({ ok: false, error: 'Salve o Access Token primeiro.' });
    }
    const r = await fetch(`https://graph.facebook.com/v20.0/${wabaId}/subscribed_apps`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.accessToken}` },
    });
    const j = await r.json() as any;
    if (!r.ok || j.error) {
      const code = j.error?.code ?? r.status;
      const msg  = j.error?.error_user_msg || j.error?.message || 'Erro desconhecido';
      return res.json({ ok: false, error: `${msg} (código: ${code})`, code });
    }
    // Salva o WABA ID — reaproveitado depois para listar/criar templates, sem
    // precisar digitar de novo. update() por id (não pela chave composta —
    // o Prisma não deixa usar essa lookup com departmentId NULL).
    if (config.id) {
      await prisma.whatsAppConfig.update({ where: { id: config.id }, data: { wabaId } }).catch(() => {});
    }
    return res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Falha ao inscrever o app na WABA' });
  }
});

// ─── Templates do WhatsApp (Meta) ────────────────────────────────────────────
// Templates precisam ser aprovados pela Meta antes de poder enviar mensagem
// fora da janela de 24h de atendimento. Lógica de chamar a Graph API mora em
// whatsapp.service.ts (compartilhada com o assistente de IA, que também sabe
// listar/criar templates pelo chat).

const templateSchema = z.object({
  name: z.string().min(1).max(120),
  category: z.enum(['MARKETING', 'UTILITY', 'AUTHENTICATION']),
  language: z.string().min(2).default('pt_BR'),
  // Obrigatório para MARKETING/UTILITY; ignorado em AUTHENTICATION (a Meta
  // gera o texto do código sozinha — não aceita corpo customizado).
  body: z.string().max(1024).optional(),
  // Exemplo de cada variável {{1}}, {{2}}… do corpo, na ordem. A Meta exige
  // quando o corpo tem variável (senão rejeita com INVALID_FORMAT). Pode vir
  // parcial/vazio — a validação de verdade é no createMetaTemplate.
  bodyExamples: z.array(z.string().max(200)).max(10).optional(),
  footer: z.string().max(60).optional(),
  // Só usado em AUTHENTICATION: minutos até o código expirar (padrão 10).
  codeExpirationMinutes: z.number().int().min(1).max(90).optional(),
  // Botões (MARKETING/UTILITY — ignorado em AUTHENTICATION, que tem o
  // próprio botão fixo de copiar código). url.url não é validado como link
  // estrito de propósito: pode terminar em "{{1}}" pra um sufixo dinâmico.
  buttons: z.object({
    quickReplies: z.array(z.string().min(1).max(25)).max(3).optional(),
    url: z.object({ text: z.string().min(1).max(25), url: z.string().min(1).max(2000) }).nullable().optional(),
    phone: z.object({ text: z.string().min(1).max(25), phoneNumber: z.string().min(1).max(20) }).nullable().optional(),
  }).optional(),
  // Imagem no topo (Fabio 17/12) — base64 do JPG/PNG, até 5 MB (validado no createMetaTemplate).
  headerImage: z.object({ base64: z.string().min(1).max(8_000_000), mimeType: z.string().min(1).max(40), fileName: z.string().max(200).optional() }).nullable().optional(),
});

// GET /api/settings/whatsapp/templates — lista os templates da conta (com status de aprovação)
router.get('/whatsapp/templates', async (req: AuthRequest, res: Response) => {
  try {
    res.json({ templates: await listMetaTemplates(req.user!.accountId, readDeptQuery(req)) });
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'Erro ao buscar templates' });
  }
});

// POST /api/settings/whatsapp/templates — envia um novo template para aprovação da Meta
router.post('/whatsapp/templates', validate(templateSchema), async (req: AuthRequest, res: Response) => {
  try {
    const result = await createMetaTemplate(req.user!.accountId, req.body, readDeptBody(req));
    res.status(201).json(result);
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'Erro ao enviar template para aprovação' });
  }
});

// GET /api/settings/whatsapp/templates/:name/image — a imagem do topo guardada no CRM (prévia na tela Templates/Remarketing).
router.get('/whatsapp/templates/:name/image', async (req: AuthRequest, res: Response) => {
  const img = await prisma.whatsAppTemplateImage.findUnique({ where: { accountId_templateName: { accountId: req.user!.accountId, templateName: req.params.name } }, select: { data: true, mimeType: true } });
  if (!img) return res.status(404).json({ error: 'Template sem imagem guardada no CRM' });
  res.setHeader('Content-Type', img.mimeType);
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.send(Buffer.from(img.data));
});

// GET /api/settings/whatsapp/call-permission-template — se já existe um
// template APROVADO com o componente de pedido de permissão de ligação.
router.get('/whatsapp/call-permission-template', async (req: AuthRequest, res: Response) => {
  try {
    const template = await findCallPermissionTemplate(req.user!.accountId, readDeptQuery(req));
    res.json({ template });
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'Erro ao buscar template' });
  }
});

const callPermissionTemplateSchema = z.object({ body: z.string().min(1).max(1024) });

// POST /api/settings/whatsapp/call-permission-template — cria o template
// especial de pedido de permissão de ligação (fica pendente de aprovação da
// Meta, como qualquer template novo).
router.post('/whatsapp/call-permission-template', validate(callPermissionTemplateSchema), async (req: AuthRequest, res: Response) => {
  const result = await createCallPermissionTemplate(req.user!.accountId, readDeptBody(req), req.body.body);
  if (!result.ok) return res.status(400).json({ error: result.error });
  res.status(201).json({ ok: true });
});

// DELETE /api/settings/whatsapp/templates/:name — exclui um template já criado na Meta
router.delete('/whatsapp/templates/:name', async (req: AuthRequest, res: Response) => {
  try {
    await deleteMetaTemplate(req.user!.accountId, req.params.name, readDeptQuery(req));
    res.json({ success: true });
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'Erro ao excluir template' });
  }
});

// ─── Meta Lead Ads Settings ──────────────────────────────────────────────────
// Canal desativado a pedido do usuário (2026-08-10) — a tela de configuração
// foi removida e estas rotas agora só respondem 403, como trava extra (o
// webhook em webhooks.ts já é um no-op). Lógica original preservada no
// histórico do git — buscar o commit anterior a esta mudança se precisar
// reativar um dia.

router.get('/meta-leads', async (_req: AuthRequest, res: Response) => {
  res.status(403).json({ error: 'Meta Lead Ads foi desativado' });
});

router.post('/meta-leads', async (_req: AuthRequest, res: Response) => {
  res.status(403).json({ error: 'Meta Lead Ads foi desativado' });
});

router.get('/meta-leads/forms', async (_req: AuthRequest, res: Response) => {
  res.status(403).json({ error: 'Meta Lead Ads foi desativado' });
});

router.get('/meta-leads/forms/:formId/fields', async (_req: AuthRequest, res: Response) => {
  res.status(403).json({ error: 'Meta Lead Ads foi desativado' });
});

// ─── Captação de lead do site (Configurações → Site) ───────────────────────
// Chave pública pro POST /api/webhooks/site-lead — o site externo do usuário
// manda o formulário preenchido pra cá. Ver services/site-lead.service.ts.

router.get('/site-lead', async (req: AuthRequest, res: Response) => {
  const account = await prisma.account.findUnique({ where: { id: req.user!.accountId }, select: { leadIntakeApiKey: true } });
  res.json({ apiKey: account?.leadIntakeApiKey || null });
});

router.post('/site-lead/regenerate', async (req: AuthRequest, res: Response) => {
  const apiKey = crypto.randomBytes(24).toString('hex');
  await prisma.account.update({ where: { id: req.user!.accountId }, data: { leadIntakeApiKey: apiKey } });
  res.json({ apiKey });
});

// Rotas GET/PUT /api/settings/agent (prompt do balão flutuante "Assistente
// AF CRM") saíram junto com o próprio balão — ver routes/ai.ts e
// components/ui/support-chat.tsx (removidos). AgentConfig continua no schema
// (systemPrompt sem uso agora, knowledgeFolderId/-Name seguem usados pela
// Base de Conhecimento em routes/knowledge.ts) — tabela não é apagada sem
// pedido explícito.

// GET /api/settings/empresa — dados da empresa da conta (nome, assinatura, telefone, site, convênio CAIXA…); campo não gravado = o da A&F.
// PUT /api/settings/empresa { campo: valor } (administrador) — texto vazio volta ao padrão. Plano do piloto (Fabio 23/11).
router.get('/empresa', async (req: AuthRequest, res: Response) => {
  const { dadosDaConta } = require('../lib/empresa') as typeof import('../lib/empresa');
  res.json(await dadosDaConta(req.user!.accountId));
});
router.put('/empresa', async (req: AuthRequest, res: Response) => {
  if (req.user!.role !== 'ADMIN') return res.status(403).json({ error: 'Só administradores' });
  const { gravarDadosDaConta } = require('../lib/empresa') as typeof import('../lib/empresa');
  try {
    res.json(await gravarDadosDaConta(req.user!.accountId, (req.body || {}) as Record<string, unknown>));
  } catch {
    res.status(500).json({ error: 'Erro ao salvar os dados da empresa' });
  }
});

export default router;
