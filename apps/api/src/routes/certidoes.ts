import express, { Router, Response, NextFunction } from 'express';
import { PrismaClient } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { authMiddleware, AuthRequest } from '../middleware/auth';
import { createCertidaoRequest, listCertidoes, claimCertidao, reportCertidao, finishCertidao, cancelCertidao, markCertidaoPaid, requestCollectNow, adoptCertidaoProtocol, validCertidaoSig } from '../services/certidao.service';

/** Certidão de matrícula pelo RI Digital/ONR — ver certidao.service.ts. A extensão "Certidão ONR" entra com o login normal do CRM. */
const router = Router();

const io = (req: AuthRequest) => (req as any).app.get('io');
const fail = (res: Response, err: any, fallback: string, code = 500) => res.status(code).json({ error: err?.message || fallback });

// PDF da certidão: abre com o link assinado das notas do card (sem login) ou com o login normal.
router.get('/:id/pdf', (req: AuthRequest, res: Response, next: NextFunction) => {
  if (validCertidaoSig(req.params.id, req.query.exp, req.query.sig)) return next();
  return authMiddleware(req, res, next);
}, async (req: AuthRequest, res: Response) => {
  try {
    const r = await prisma.certidaoRequest.findFirst({ where: { id: req.params.id, ...(req.user ? { accountId: req.user.accountId } : {}) }, select: { pdf: true, pdfName: true, driveUrl: true } });
    if (r?.driveUrl) return res.redirect(r.driveUrl); // o PDF mora no Drive (o CRM não guarda)
    if (!r?.pdf) return res.status(404).json({ error: 'Certidão ainda não foi emitida' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(r.pdfName || 'certidao.pdf')}"`);
    res.send(Buffer.from(r.pdf));
  } catch (err) { fail(res, err, 'Erro ao abrir a certidão'); }
});

router.use(authMiddleware);

// Pede uma certidão (equipe ou IA).
router.post('/', async (req: AuthRequest, res: Response) => {
  const b = req.body || {};
  try {
    const out = await createCertidaoRequest(prisma, { accountId: req.user!.accountId, leadId: String(b.leadId || ''), uf: b.uf, cidade: b.cidade, cartorio: b.cartorio, matricula: b.matricula, userId: req.user!.id, sendPix: b.sendPix !== false, clientIntro: typeof b.clientIntro === 'string' ? b.clientIntro : undefined, ...(b.pedidoPor === 'ENDERECO' && b.endereco && typeof b.endereco === 'object' ? { pedidoPor: 'ENDERECO', endereco: b.endereco, matricula: '' } : {}) });
    io(req)?.to(`account_${req.user!.accountId}`).emit('certidao_updated', { id: out.request.id, leadId: out.request.leadId });
    res.json({ ...out, request: { ...out.request, pdf: undefined } });
  } catch (err) { fail(res, err, 'Erro ao pedir a certidão', 400); }
});

// Botão "Pedir certidão pelo ONR" do card: confere (GET) e pede (POST) com a matrícula e a cidade/UF lidas nos documentos do cliente. Clique da equipe: vale mesmo com a contratação em modo manual.
router.get('/from-docs', async (req: AuthRequest, res: Response) => {
  try {
    const { previewCertidaoDosDocs } = require('../services/certidao-offer.service') as typeof import('../services/certidao-offer.service');
    const out = await previewCertidaoDosDocs(req.user!.accountId, String(req.query.leadId || ''), { porEndereco: req.query.porEndereco === 'true' });
    if (!out) return res.status(404).json({ error: 'Card não encontrado' });
    res.json(out);
  } catch (err) { fail(res, err, 'Erro ao conferir a certidão'); }
});

router.post('/from-docs', async (req: AuthRequest, res: Response) => {
  try {
    const { ensureCertidaoRequest } = require('../services/certidao-offer.service') as typeof import('../services/certidao-offer.service');
    const leadId = String(req.body?.leadId || '');
    const out = await ensureCertidaoRequest(req.user!.accountId, leadId, { manual: true, userId: req.user!.id, sendPix: req.body?.sendPix !== false, porEndereco: req.body?.porEndereco === true, matricula: typeof req.body?.matricula === 'string' ? req.body.matricula : undefined, clientIntro: typeof req.body?.clientIntro === 'string' ? String(req.body.clientIntro).slice(0, 300) : undefined });
    if (!out.created) return res.status(400).json({ error: out.why || 'Não consegui pedir a certidão' });
    io(req)?.to(`account_${req.user!.accountId}`).emit('certidao_updated', { leadId });
    res.json({ ok: true });
  } catch (err) { fail(res, err, 'Erro ao pedir a certidão', 400); }
});

// Jarvis: confirma o endereço com o cliente e pede a certidão quando ele disser SIM.
router.post('/confirmar-endereco', async (req: AuthRequest, res: Response) => {
  try {
    const b = req.body || {};
    const { askEnderecoCertidao } = require('../services/certidao-offer.service') as typeof import('../services/certidao-offer.service');
    const out = await askEnderecoCertidao(req.user!.accountId, String(b.leadId || ''), { endereco: b.endereco, cidade: b.cidade, uf: b.uf, cartorio: b.cartorio, sendPix: b.sendPix !== false, userId: req.user!.id }, io(req));
    if (!out.ok) return res.status(400).json({ error: out.erro });
    res.json(out);
  } catch (err) { fail(res, err, 'Erro ao confirmar o endereço', 400); }
});

router.get('/', async (req: AuthRequest, res: Response) => {
  try { res.json(await listCertidoes(prisma, { accountId: req.user!.accountId, leadId: typeof req.query.leadId === 'string' ? req.query.leadId : undefined })); } catch (err) { fail(res, err, 'Erro ao listar as certidões'); }
});

// A equipe confirma à mão que o cliente pagou o PIX (quando o comprovante não foi reconhecido sozinho).
router.post('/:id/paid', async (req: AuthRequest, res: Response) => {
  try {
    const row = await markCertidaoPaid(prisma, { accountId: req.user!.accountId, id: req.params.id, via: 'MANUAL', io: io(req) });
    if (!row) return res.status(400).json({ error: 'Esse pedido não está aguardando pagamento' });
    res.json({ ok: true, paidAt: row.paidAt });
  } catch (err) { fail(res, err, 'Erro ao confirmar o pagamento', 400); }
});

// Liga o pedido a um número que já existe no RI Digital (feito e pago fora do CRM) e manda a extensão buscar a certidão.
router.post('/:id/adopt', async (req: AuthRequest, res: Response) => {
  try {
    const row = await adoptCertidaoProtocol(prisma, { accountId: req.user!.accountId, id: req.params.id, protocolo: String(req.body?.protocolo || ''), io: io(req) });
    res.json({ ok: true, status: row.status, protocolo: row.protocolo });
  } catch (err) { fail(res, err, 'Erro ao adotar o pedido', 400); }
});

// Confere de novo (a IA lê o PDF do Drive: dono do imóvel). Por padrão só MOSTRA o veredito e o texto (dryRun); { dryRun: false } avisa e manda ao cliente de verdade.
router.post('/:id/review', async (req: AuthRequest, res: Response) => {
  try {
    const { reviewIssuedCertidao } = await import('../services/certidao-followup.service');
    res.json(await reviewIssuedCertidao(prisma, { accountId: req.user!.accountId, id: req.params.id, dryRun: req.body?.dryRun !== false, io: io(req) }));
  } catch (err) { fail(res, err, 'Erro ao conferir a certidão', 400); }
});

// Botão "Buscar certidão agora": manda a extensão ao portal já (dentro do horário) pra achar a certidão e guardar no Drive.
router.post('/:id/collect-now', async (req: AuthRequest, res: Response) => {
  try { res.json({ ok: true, ...(await requestCollectNow(prisma, { accountId: req.user!.accountId, id: req.params.id, io: io(req) })) }); } catch (err) { fail(res, err, 'Erro ao pedir a busca', 400); }
});

// A extensão pergunta "tem serviço pra mim?" (chama a cada minuto). Um trabalho por vez.
router.get('/queue', async (req: AuthRequest, res: Response) => {
  try { res.json({ job: await claimCertidao(prisma, { accountId: req.user!.accountId }) }); } catch (err) { fail(res, err, 'Erro ao buscar a fila de certidões'); }
});

// A extensão conta o que aconteceu (passo, pedido feito, PIX, falha).
router.post('/:id/report', async (req: AuthRequest, res: Response) => {
  try {
    const row = await reportCertidao(prisma, { accountId: req.user!.accountId, id: req.params.id, data: req.body || {}, io: io(req) });
    res.json({ ok: true, status: row.status, pixSent: !!row.pixSentAt });
  } catch (err) { fail(res, err, 'Erro ao registrar o andamento', 400); }
});

// A extensão devolve o PDF da certidão emitida (corpo = bytes do PDF).
router.post('/:id/pdf', express.raw({ type: () => true, limit: '25mb' }), async (req: AuthRequest, res: Response) => {
  try {
    const pdf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (pdf.length < 1000 || pdf.subarray(0, 5).toString('latin1') !== '%PDF-') return res.status(400).json({ error: 'o corpo não é um PDF' });
    const name = typeof req.query.name === 'string' ? req.query.name : undefined;
    const row = await finishCertidao(prisma, { accountId: req.user!.accountId, id: req.params.id, pdf, pdfName: name, io: io(req) });
    res.json({ ok: true, status: row.status });
  } catch (err) { fail(res, err, 'Erro ao guardar a certidão', 400); }
});

// A extensão devolve TODOS os arquivos do pedido de uma vez (o ONR dá a matrícula e a certidão de ônus): JSON { files: [{ name, b64 }] }. Arquivo repetido é ignorado.
router.post('/:id/pdfs', express.json({ limit: '40mb' }), async (req: AuthRequest, res: Response) => {
  try {
    const lista = Array.isArray(req.body?.files) ? req.body.files.slice(0, 6) : [];
    const files = lista.map((f: any) => ({ buffer: Buffer.from(String(f?.b64 || ''), 'base64'), name: typeof f?.name === 'string' ? f.name.slice(0, 160) : undefined }));
    if (!files.length) return res.status(400).json({ error: 'sem arquivos' });
    const { finishCertidaoFiles } = require('../services/certidao.service') as typeof import('../services/certidao.service');
    const out = await finishCertidaoFiles(prisma, { accountId: req.user!.accountId, id: req.params.id, files, io: io(req) });
    res.json({ ok: true, status: out.row.status, novos: out.novos });
  } catch (err) { fail(res, err, 'Erro ao guardar a certidão', 400); }
});

// Botão "Copiar PIX" do card (Fabio 08/12): devolve o código copia-e-cola do pedido que aguarda pagamento. Só enquanto não foi pago; fora da lista pra o código não andar em toda consulta.
router.get('/:id/pix', async (req: AuthRequest, res: Response) => {
  try {
    const r = await prisma.certidaoRequest.findFirst({ where: { id: req.params.id, accountId: req.user!.accountId }, select: { status: true, paidAt: true, pixCode: true, valorCents: true, pixExpiresAt: true } });
    if (!r) return res.status(404).json({ error: 'Pedido não encontrado' });
    if (r.paidAt || r.status !== 'AWAITING_PAYMENT') return res.status(400).json({ error: 'Esse pedido não está aguardando pagamento' });
    if (!r.pixCode || r.pixCode === 'ADOTADO') return res.status(404).json({ error: 'O PIX ainda não foi capturado no portal — tente de novo em 1 ou 2 minutos' });
    res.json({ code: r.pixCode, valorCents: r.valorCents, pixExpiresAt: r.pixExpiresAt });
  } catch (err) { fail(res, err, 'Erro ao buscar o PIX'); }
});

router.post('/:id/cancel', async (req: AuthRequest, res: Response) => {
  try { const r = await cancelCertidao(prisma, { accountId: req.user!.accountId, id: req.params.id, userId: req.user!.id }); res.json({ ok: true, status: r.status }); } catch (err) { fail(res, err, 'Erro ao cancelar', 400); }
});

export default router;
