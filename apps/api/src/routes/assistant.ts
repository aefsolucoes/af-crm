import { Router, Response } from 'express';
import { authMiddleware, AuthRequest } from '../middleware/auth';
import { requirePermission } from '../middleware/permission';
import { prisma } from '../lib/prisma';
import { assistantChat, assistantSimulationStatus, assistantSimulationPdf, dueReminders, ChatMsg } from '../services/assistant.service';
import { confirmPendingAction, cancelPendingAction, guardarUploadDoChat, UPLOAD_MAX } from '../services/assistant-actions.service';
import { supervisionTts, JARVIS_VOICES } from '../services/supervision.service';

/** Assistente do CRM (chat da equipe) — ver services/assistant.service.ts. */
const router = Router();
router.use(authMiddleware);
router.use(requirePermission('inbox_view'));

router.post('/chat', async (req: AuthRequest, res: Response) => {
  try {
    const messages = (Array.isArray(req.body?.messages) ? req.body.messages : []) as ChatMsg[];
    const user = await prisma.user.findUnique({ where: { id: req.user!.id }, select: { name: true } });
    res.json(await assistantChat({ accountId: req.user!.accountId, userId: req.user!.id, userName: user?.name || 'a equipe', token: String(req.headers.authorization || ''), voice: req.body?.voice === true, messages, tela: String(req.body?.tela || '').slice(0, 300) }));
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'O assistente não respondeu agora' });
  }
});

// Ação preparada pelo assistente (mensagem, mover card, ganho/perdido, análise, vistoria, certidão): só roda aqui, com o clique/"sim" da pessoa.
router.post('/confirm/:id', async (req: AuthRequest, res: Response) => {
  try { res.json(await confirmPendingAction({ accountId: req.user!.accountId, userId: req.user!.id, token: String(req.headers.authorization || ''), id: req.params.id })); }
  catch (err: any) { res.status(400).json({ error: err?.message || 'Não consegui fazer' }); }
});
// Arquivo anexado no chat (Fabio 23/11: "colocar documentação" pelo chat): fica na memória do servidor até a pessoa mandar pro card (anexar_documento / criar_card,
// com confirmação, pela rota documentos-equipe). Só PDF e foto; HEIC vira JPEG aqui pra a leitura e a conferência entenderem.
router.post('/upload', async (req: AuthRequest, res: Response) => {
  try {
    const nome = String(req.body?.nome || '').trim() || 'documento';
    let mimeType = String(req.body?.mimeType || '').toLowerCase().trim();
    if (!mimeType && /\.pdf$/i.test(nome)) mimeType = 'application/pdf';
    if (!/^application\/pdf$|^image\//.test(mimeType)) return res.status(400).json({ error: 'Só PDF ou foto' });
    let buffer: Buffer = Buffer.from(String(req.body?.base64 || '').replace(/^data:[^,]*,/, ''), 'base64');
    if (buffer.length < 200) return res.status(400).json({ error: 'Arquivo vazio' });
    if (buffer.length > UPLOAD_MAX) return res.status(413).json({ error: 'Arquivo grande demais (máx. 20 MB)' });
    if (/heic|heif/.test(mimeType)) {
      const { convertHeicIfNeeded } = require('../services/google.service') as typeof import('../services/google.service');
      ({ buffer, mimeType } = await convertHeicIfNeeded(buffer, mimeType));
    }
    res.json(guardarUploadDoChat({ accountId: req.user!.accountId, userId: req.user!.id, nome: /heic|heif/i.test(nome) && mimeType === 'image/jpeg' ? nome.replace(/\.(heic|heif)$/i, '.jpg') : nome, mimeType, buffer }));
  } catch (err: any) { res.status(400).json({ error: err?.message || 'Não consegui receber o arquivo' }); }
});
router.post('/cancel/:id', (req: AuthRequest, res: Response) => { res.json(cancelPendingAction(req.user!.accountId, req.user!.id, req.params.id)); });

// Voz natural (ElevenLabs, a mesma da supervisão); sem crédito = 503 e o balão usa a voz do navegador.
router.post('/tts', async (req: AuthRequest, res: Response) => {
  try { const audio = await supervisionTts(String(req.body?.text || ''), req.body?.voiceId ? String(req.body.voiceId) : undefined); res.setHeader('Content-Type', 'audio/mpeg'); res.send(audio); }
  catch (err: any) { res.status(err?.status || 500).json({ error: err?.message || 'Erro na voz' }); }
});

// Vozes brasileiras pra pessoa escolher na bolinha (a escolha fica no navegador dela).
router.get('/voices', (_req: AuthRequest, res: Response) => { res.json(JARVIS_VOICES); });

// Lembretes que venceram agora — o balão abre e fala.
router.get('/reminders/due', async (req: AuthRequest, res: Response) => { res.json(await dueReminders(req.user!.id)); });

router.get('/simulation/:id', async (req: AuthRequest, res: Response) => {
  const r = await assistantSimulationStatus(req.user!.accountId, req.params.id);
  if (!r) return res.status(404).json({ error: 'Simulação não encontrada' });
  res.json(r);
});

router.get('/simulation/:id/pdf', async (req: AuthRequest, res: Response) => {
  const r = await assistantSimulationPdf(req.user!.accountId, req.params.id);
  if (!r) return res.status(404).json({ error: 'O PDF ainda não está pronto (ou já saiu do CRM depois de 3 dias)' });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(r.fileName)}"`);
  res.send(r.pdf);
});

// Documento do cliente mostrado no balão do Jarvis (Fabio 29/10: "espelhe o documento no balão"). Só arquivo da conversa do card ou da pasta do Drive DELE.
router.get('/document', async (req: AuthRequest, res: Response) => {
  try {
    const { arquivosDoCliente, baixarArquivo } = require('../services/assistant-actions.service') as typeof import('../services/assistant-actions.service');
    const leadId = String(req.query.leadId || ''), source = String(req.query.source || ''), ref = String(req.query.ref || '');
    const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId: req.user!.accountId }, select: { id: true, customFields: true } });
    if (!lead) return res.status(404).json({ error: 'Card não encontrado' });
    const item = (await arquivosDoCliente(req.user!.accountId, lead)).find((a) => a.source === source && a.ref === ref);
    if (!item) return res.status(404).json({ error: 'Documento não encontrado neste cliente' });
    const { buffer, mimeType } = await baixarArquivo(req.user!.accountId, item);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(item.fileName.split('/').pop() || 'documento')}"`);
    res.send(buffer);
  } catch (err: any) { res.status(400).json({ error: err?.message || 'Erro ao abrir o documento' }); }
});

export default router;
