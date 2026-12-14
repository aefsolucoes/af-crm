import { Router, Response } from 'express';
import { authMiddleware, AuthRequest } from '../middleware/auth';
import { prisma } from '../lib/prisma';
import { requirePermission } from '../middleware/permission';
import { leadDaContaParam } from '../middleware/lead-da-conta';
import { pedirPropostaSiopi, proximaPropostaSiopi, reportPropostaSiopi, pedirComplementarSiopi, pedirImovelSiopi, pedirValoresSiopi, pedirParticipantesSiopi, pedirEtapaSiopi, pedirDocumentosSiopi } from '../services/siopi-proposta.service';
import { arquivoDoPlano } from '../services/siopi-documentos.service';

// Proposta da contratação da CAIXA no SIOPI (Fabio 16/11 e 18/11) — usada pela extensão "SIOPI (A&F)".
const router = Router();
router.use(authMiddleware);
// Auditoria 14/12: todo :leadId daqui é id de card — só anda se o card for da conta de quem pede (extensões usam o token da mesma conta).
router.param('leadId', leadDaContaParam);

router.get('/fila', async (req: AuthRequest, res: Response) => {
  try { res.json((await proximaPropostaSiopi(req.user!.accountId)) || null); } catch (e: any) { res.status(500).json({ error: e?.message || 'Erro na fila da proposta' }); }
});

router.get('/:leadId', async (req: AuthRequest, res: Response) => {
  const l = await prisma.lead.findFirst({ where: { id: req.params.leadId, accountId: req.user!.accountId }, select: { customFields: true } });
  if (!l) return res.status(404).json({ error: 'Lead não encontrado' });
  res.json(((l.customFields || {}) as any)._siopiProposta || null);
});

router.post('/:leadId/pedir', requirePermission('funnel_manage'), async (req: AuthRequest, res: Response) => {
  const quem = (await prisma.user.findUnique({ where: { id: req.user!.id }, select: { name: true } }))?.name || 'equipe';
  const erro = await pedirPropostaSiopi(req.user!.accountId, req.params.leadId, quem, req.user!.id, req.body?.nova === true, req.body?.criar === true, req.body?.item ? String(req.body.item) : '').catch((e) => e?.message || 'erro');
  if (erro) return res.status(400).json({ error: erro });
  res.json({ ok: true });
});

router.post('/:leadId/complementar', requirePermission('funnel_manage'), async (req: AuthRequest, res: Response) => {
  const quem = (await prisma.user.findUnique({ where: { id: req.user!.id }, select: { name: true } }))?.name || 'equipe';
  const b = req.body || {};
  const erro = await pedirComplementarSiopi(req.user!.accountId, req.params.leadId, quem, { primeiraAquisicao: b.primeiraAquisicao === 'S' || b.primeiraAquisicao === 'N' ? b.primeiraAquisicao : undefined, agendamento: b.agendamento, financiamento: Number(b.financiamento) || undefined, compraVenda: Number(b.compraVenda) || undefined, salvar: b.salvar === true, natoDigital: b.natoDigital === 'S' || b.natoDigital === 'N' ? b.natoDigital : undefined, situacoes: Array.isArray(b.situacoes) ? b.situacoes : undefined, agencia: b.agencia ? String(b.agencia) : undefined, ufAgencia: b.ufAgencia ? String(b.ufAgencia).toUpperCase().slice(0, 2) : undefined, alterarEtapa: b.alterarEtapa === false ? false : undefined }).catch((e) => e?.message || 'erro');
  if (erro) return res.status(400).json({ error: erro });
  res.json({ ok: true });
});

// Etapa "Imóvel" (Fabio 23/11): vincula o imóvel da vistoria à proposta. { salvar: true } vincula; sem, só acha.
router.post('/:leadId/imovel', requirePermission('funnel_manage'), async (req: AuthRequest, res: Response) => {
  const quem = (await prisma.user.findUnique({ where: { id: req.user!.id }, select: { name: true } }))?.name || 'equipe';
  const b = req.body || {};
  const cad = b.cadastro && typeof b.cadastro === 'object' ? { inscricao: b.cadastro.inscricao ? String(b.cadastro.inscricao) : undefined, elevador: b.cadastro.elevador === 'S' || b.cadastro.elevador === 'N' ? b.cadastro.elevador : undefined, andar: b.cadastro.andar !== undefined && b.cadastro.andar !== '' ? Number(b.cadastro.andar) : undefined } as { inscricao?: string; elevador?: 'S' | 'N'; andar?: number } : undefined;
  const erro = await pedirImovelSiopi(req.user!.accountId, req.params.leadId, quem, { salvar: b.salvar === true, codigo: b.codigo ? String(b.codigo) : undefined, cadastro: cad, depoisValores: b.depoisValores === true }).catch((e) => e?.message || 'erro');
  if (erro) return res.status(400).json({ error: erro });
  res.json({ ok: true });
});

// Etapa "Valores da Operação" (Fabio 23/11): laudo + prazo + valores do card. { salvar: true } grava; sem, só preenche.
router.post('/:leadId/valores', requirePermission('funnel_manage'), async (req: AuthRequest, res: Response) => {
  const quem = (await prisma.user.findUnique({ where: { id: req.user!.id }, select: { name: true } }))?.name || 'equipe';
  const b = req.body || {};
  const erro = await pedirValoresSiopi(req.user!.accountId, req.params.leadId, quem, { salvar: b.salvar === true, prazo: Number(b.prazo) || undefined, financiamento: Number(b.financiamento) || undefined, compraVenda: Number(b.compraVenda) || undefined, fgts: b.fgts === 'S' ? 'S' : undefined }).catch((e) => e?.message || 'erro');
  if (erro) return res.status(400).json({ error: erro });
  res.json({ ok: true });
});

// Etapa "Participantes" (Fabio 23/11 "Pode incluir"): os vendedores na proposta. { salvar: true, alterarEtapa: true } inclui (voltando "Negociada" → "Em Negociação").
router.post('/:leadId/participantes', requirePermission('funnel_manage'), async (req: AuthRequest, res: Response) => {
  const quem = (await prisma.user.findUnique({ where: { id: req.user!.id }, select: { name: true } }))?.name || 'equipe';
  const b = req.body || {};
  const erro = await pedirParticipantesSiopi(req.user!.accountId, req.params.leadId, quem, { salvar: b.salvar === true, alterarEtapa: b.alterarEtapa === true, numero: b.numero ? String(b.numero) : undefined, ordens: Array.isArray(b.ordens) ? b.ordens.map(Number).filter((n: number) => n > 0) : undefined }).catch((e) => e?.message || 'erro');
  if (erro) return res.status(400).json({ error: erro });
  res.json({ ok: true });
});

// Documentos (08/12): { } = monta o plano pela pasta e só confere; { salvar: true, autenticidade: 'ORIGINAL' | 'MO30595' } grava o plano conferido; { opcionais: ['cnd iptu'] } confere também o que só vai se a CAIXA pedir.
router.post('/:leadId/documentos', requirePermission('funnel_manage'), async (req: AuthRequest, res: Response) => {
  const quem = (await prisma.user.findUnique({ where: { id: req.user!.id }, select: { name: true } }))?.name || 'equipe';
  const b = req.body || {};
  const erro = await pedirDocumentosSiopi(req.user!.accountId, req.params.leadId, quem, { salvar: b.salvar === true, autenticidade: b.autenticidade ? String(b.autenticidade) : undefined, emissoes: b.emissoes && typeof b.emissoes === 'object' ? b.emissoes : undefined, tirar: Array.isArray(b.tirar) ? b.tirar.map(String) : undefined, opcionais: Array.isArray(b.opcionais) ? b.opcionais.map(String) : undefined }).catch((e) => e?.message || 'erro');
  if (erro) return res.status(400).json({ error: erro });
  res.json({ ok: true });
});
router.get('/:leadId/documento/:chave', async (req: AuthRequest, res: Response) => {
  try { const a = await arquivoDoPlano(req.user!.accountId, req.params.leadId, req.params.chave); if (!a) return res.status(404).json({ error: 'Documento fora do plano do card' }); res.json(a); } catch (e: any) { res.status(500).json({ error: e?.message || 'Erro ao baixar o documento' }); }
});

// Etapas de um passo só (08/12): situacao (só leitura) | dadosAdicionais | checklist | avaliacao. Sem { salvar: true } só conferem.
router.post('/:leadId/etapa/:passo', requirePermission('funnel_manage'), async (req: AuthRequest, res: Response) => {
  const quem = (await prisma.user.findUnique({ where: { id: req.user!.id }, select: { name: true } }))?.name || 'equipe';
  const b = req.body || {};
  const erro = await pedirEtapaSiopi(req.user!.accountId, req.params.leadId, quem, req.params.passo, { porId: req.user!.id, salvar: b.salvar === true, alterarEtapa: b.alterarEtapa === true, pendenciaJudicial: b.pendenciaJudicial, imovelFinanciado: b.imovelFinanciado, novaData: b.novaData === true, convenio: b.convenio && typeof b.convenio === 'object' ? { codigo: b.convenio.codigo ? String(b.convenio.codigo) : undefined, empresa: b.convenio.empresa ? String(b.convenio.empresa) : undefined, ler: b.convenio.ler === 'autorizacao' ? 'autorizacao' : undefined, trocar: b.convenio.trocar === true, excluir: b.convenio.excluir === true } : undefined, via: ['rapido', 'validacao'].includes(b.via) ? b.via : undefined, abrir: b.abrir === true, confirmar: b.confirmar === true, destino: b.destino ? String(b.destino) : undefined, modalidade: b.modalidade ? String(b.modalidade).slice(0, 80) : undefined, motivo: b.motivo ? String(b.motivo) : undefined, atestos: b.atestos === true, observacao: b.observacao ? String(b.observacao) : undefined, fgts3: b.fgts3 && typeof b.fgts3 === 'object' ? b.fgts3 : undefined }).catch((e) => e?.message || 'erro');
  if (erro) return res.status(400).json({ error: erro });
  res.json({ ok: true });
});

// SICTD (Fabio 10/12): confere a pasta do Drive pela lista do Fabio e diz o que falta; o arquivo de cada tipo pra extensão subir.
router.post('/:leadId/sictd/conferir', requirePermission('funnel_manage'), async (req: AuthRequest, res: Response) => {
  const quem = (await prisma.user.findUnique({ where: { id: req.user!.id }, select: { name: true } }))?.name || 'equipe';
  const { conferirSictd } = await import('../services/sictd-documentos.service');
  const r = await conferirSictd(req.user!.accountId, req.params.leadId, quem).catch((e) => e?.message || 'erro');
  if (typeof r === 'string') return res.status(400).json({ error: r });
  res.json(r);
});
router.get('/:leadId/sictd-arquivo/:chave', async (req: AuthRequest, res: Response) => {
  const { arquivoSictd } = await import('../services/sictd-documentos.service');
  const f = await arquivoSictd(req.user!.accountId, req.params.leadId, req.params.chave).catch(() => null);
  if (!f) return res.status(404).json({ error: 'Arquivo não está na conferência do SICTD' });
  res.json(f);
});

router.post('/:leadId/report', async (req: AuthRequest, res: Response) => {
  try { await reportPropostaSiopi(req.user!.accountId, req.params.leadId, req.body || {}); res.json({ ok: true }); } catch (e: any) { res.status(500).json({ error: e?.message || 'Erro' }); }
});

export default router;
