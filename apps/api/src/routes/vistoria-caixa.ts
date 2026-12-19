import { Router, Response } from 'express';
import { authMiddleware, AuthRequest } from '../middleware/auth';
import { leadDaContaParam, leadEhDaConta } from '../middleware/lead-da-conta';
import { prisma } from '../lib/prisma';
import { requirePermission } from '../middleware/permission';
import { solicitarVistoriaCaixa, enviarOsVistoriaCaixa, emitirTaxaVistoriaCaixa, estadoVistoriaCaixa, proximaVistoriaCaixa, gravarVistoriaCaixa, certidaoDaVistoria, boletoAberto, gravarBoletoVistoria, confirmarPagamentoVistoria } from '../services/vistoria-caixa.service';

// Vistoria da CAIXA pelo SIOPI (Fabio 06/11) — botões do bloco CAIXA do card + fila da extensão "SIOPI (A&F)".
const router = Router();
router.use(authMiddleware);

// Segurança (14/12): toda rota /:leadId daqui só anda se o card for da conta de quem pede (antes ia pelo id cru).
router.param('leadId', leadDaContaParam);

const quem = async (req: AuthRequest) => ({ id: req.user!.id, nome: (await prisma.user.findUnique({ where: { id: req.user!.id }, select: { name: true } }))?.name || 'equipe' });

// Extensão: próximo card (cadastrar imóvel + preparar a OS, ou criar a OS já conferida).
router.get('/fila', async (req: AuthRequest, res: Response) => {
  try { res.json(await proximaVistoriaCaixa(req.user!.accountId)); } catch (e: any) { res.status(500).json({ error: e?.message || 'Erro na fila da vistoria CAIXA' }); }
});
// Histórico da extensão nos logs do servidor (diagnóstico remoto) — CPF mascarado.
router.post('/log', async (req: AuthRequest, res: Response) => {
  console.log('[SIOPI ext]', String(req.body?.texto || '').replace(/\d{3}\.?\d{3}\.?\d{3}-?\d{2}/g, '***.***.***-**').slice(0, 500));
  res.json({ ok: true });
});

// Extensão: abriu uma aba de boleto do SIOPI (mantemTaxaCobrancaBancaria.do?method=exibirGerarBoleto&nuSqnclTituloCobranca=N) → liga ao card que espera a taxa.
router.post('/boleto-aberto', async (req: AuthRequest, res: Response) => {
  try {
    // Segurança (14/12): o leadId do corpo também tem que ser da conta (gravava o boleto no card de outra empresa).
    if (req.body?.leadId && !(await leadEhDaConta(req.body.leadId, req.user!.accountId))) return res.status(404).json({ error: 'Card não encontrado' });
    const r = await boletoAberto(req.user!.accountId, String(req.body?.titulo || ''), req.body?.leadId || null, req.body?.valor ? String(req.body.valor).slice(0, 30) : null);
    if ('erro' in r) return res.status(409).json({ error: r.erro });
    res.json({ ok: true, leadId: r.leadId });
  } catch (e: any) { res.status(500).json({ error: e?.message || 'Erro' }); }
});
// Extensão: o PDF do boleto (baixado dentro do SIOPI) → Drive + WhatsApp do cliente.
router.post('/:leadId/boleto', async (req: AuthRequest, res: Response) => {
  try {
    const r = await gravarBoletoVistoria(req.user!.accountId, req.params.leadId, req.body || {}, req.app.get('io'));
    if ('erro' in r) return res.status(400).json({ error: r.erro });
    res.json(r);
  } catch (e: any) { res.status(500).json({ error: e?.message || 'Erro' }); }
});
// Extensão: a certidão de ônus do imóvel pra anexar na OS ("Incluir Documentos").
router.get('/:leadId/certidao', async (req: AuthRequest, res: Response) => {
  try {
    const c = await certidaoDaVistoria(req.user!.accountId, req.params.leadId);
    if (!c) return res.status(404).json({ error: 'Certidão do imóvel não encontrada na pasta IMOVEL' });
    res.json(c);
  } catch (e: any) { res.status(500).json({ error: e?.message || 'Erro ao baixar a certidão' }); }
});
router.get('/:leadId', async (req: AuthRequest, res: Response) => {
  try {
    const e = await estadoVistoriaCaixa(req.user!.accountId, req.params.leadId);
    if (!e) return res.status(404).json({ error: 'Lead não encontrado' });
    res.json(e);
  } catch (e: any) { res.status(500).json({ error: e?.message || 'Erro' }); }
});
router.post('/:leadId/solicitar', requirePermission('funnel_manage'), async (req: AuthRequest, res: Response) => {
  try {
    const r = await solicitarVistoriaCaixa(req.user!.accountId, req.params.leadId, await quem(req), req.app.get('io'), { novoImovel: req.body?.novoImovel === true, semPerguntarContato: req.body?.semPerguntarContato === true });
    if ('erro' in r) return res.status(400).json({ error: r.erro });
    res.json({ ok: true, mensagem: r.mensagem });
  } catch (e: any) { res.status(500).json({ error: e?.message || 'Erro ao pedir a vistoria' }); }
});
// "Emitir taxa e mandar boleto" (Fabio 11/11): a extensão emite a taxa no SIOPI (nunca duas) e o boleto vai ao cliente.
router.post('/:leadId/taxa', requirePermission('funnel_manage'), async (req: AuthRequest, res: Response) => {
  try {
    const r = await emitirTaxaVistoriaCaixa(req.user!.accountId, req.params.leadId, await quem(req));
    if ('erro' in r) return res.status(400).json({ error: r.erro });
    res.json({ ok: true, mensagem: r.mensagem });
  } catch (e: any) { res.status(500).json({ error: e?.message || 'Erro ao pedir a taxa' }); }
});
// O clique é a ordem de CRIAR a OS de engenharia (taxa da vistoria) — só depois da OS pronta/conferida.
router.post('/:leadId/enviar', requirePermission('funnel_manage'), async (req: AuthRequest, res: Response) => {
  try {
    const r = await enviarOsVistoriaCaixa(req.user!.accountId, req.params.leadId, await quem(req));
    if ('erro' in r) return res.status(400).json({ error: r.erro });
    res.json({ ok: true, mensagem: r.mensagem });
  } catch (e: any) { res.status(500).json({ error: e?.message || 'Erro ao enviar a OS' }); }
});
// Boleto da vistoria pago (Fabio 18/12): "Pagamento confirmado" → a extensão abre a OS (Taxa existente); { aMao: true } = "Já abri a OS" (laudo em 4 dias, 9h/18h).
router.post('/:leadId/pago', requirePermission('funnel_manage'), async (req: AuthRequest, res: Response) => {
  try {
    const r = await confirmarPagamentoVistoria(req.user!.accountId, req.params.leadId, await quem(req), req.body?.aMao === true);
    if ('erro' in r) return res.status(400).json({ error: r.erro });
    res.json({ ok: true, mensagem: r.mensagem });
  } catch (e: any) { res.status(500).json({ error: e?.message || 'Erro ao confirmar o pagamento' }); }
});
router.post('/:leadId/report', async (req: AuthRequest, res: Response) => {
  if (!req.body?.etapa) return res.status(400).json({ error: 'etapa obrigatória' });
  try { await gravarVistoriaCaixa(req.user!.accountId, req.params.leadId, req.body, req.app.get('io')); res.json({ ok: true }); } catch (e: any) { res.status(500).json({ error: e?.message || 'Erro' }); }
});

export default router;
