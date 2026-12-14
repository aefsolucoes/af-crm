import { Router, Response } from 'express';
import { z } from 'zod';
import { PrismaClient } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { authMiddleware, AuthRequest } from '../middleware/auth';
import { loadPerms } from '../middleware/permission';
import { validate } from '../middleware/validate';
import { getLeads, getLeadById, createLead, updateLead, updateLeadStage, deleteLead, mergeLeadsBySameContact, mergeLeadPair } from '../services/lead.service';
import { getScopeDepartmentIds, getOrCreateInboxPipeline } from '../services/department.service';
import { normalizeBrazilianWhatsAppPhone } from '../services/whatsapp.service';
import { normalizeClientName, roundUpToThousand } from '../lib/text';
import { runAutomations } from '../services/automation.service';
import { logActivity } from '../services/activity.service';
import { trackLeadChanges, listLeadChanges, revertLeadChange } from '../services/lead-change.service';
import { MONTH_NAMES_PT, currentMonthNamePT, getOrCreateNamedPipeline, moveLeadToPerdidos } from '../services/named-pipeline.service';
import { commissionRatePct, commissionAmount, propostaSeguida, pagadorComissao, producaoPorPagador, chaveProducao } from '../services/commission.service';

/** Formata um telefone BR (com DDI 55) pra exibição. */
function formatPhoneDisplay(e164Digits: string): string {
  const d = e164Digits.startsWith('55') ? e164Digits.slice(2) : e164Digits;
  if (d.length === 11) return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
  if (d.length === 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  return `+${e164Digits}`;
}

const router = Router();
router.use(authMiddleware);

// Leitura (GET) fica aberta — a Inbox e outras telas dependem dos dados do lead.
// Qualquer escrita no funil (criar/editar/mover/arquivar/excluir/merge) exige a
// permissão "gerenciar cards".
router.use(async (req: AuthRequest, res: Response, next) => {
  if (req.method === 'GET') return next();
  try {
    const perms = await loadPerms(req);
    if (!perms.funnel_manage) return res.status(403).json({ error: 'Você não tem permissão para editar cards do funil.' });
    next();
  } catch {
    res.status(500).json({ error: 'Erro ao verificar permissão' });
  }
});

// Botão "Reverter" (Fabio 19/10): guarda o "antes" de cada ação humana no card — ver lead-change.service.ts.
router.use(trackLeadChanges);

// Auditoria de segurança (Fabio 14/12, antes de abrir o CRM pra parceiros): toda rota /:id daqui só anda se o card for DA CONTA de quem pede.
// Antes, PUT /:id, PATCH /:id/stage e DELETE /:id gravavam/apagavam pelo id cru — usuário de uma empresa mexia no card da outra sabendo o id.
router.param('id', async (req: AuthRequest, res: Response, next, id: string) => {
  try {
    const dono = await prisma.lead.findFirst({ where: { id, accountId: req.user!.accountId }, select: { id: true } });
    if (!dono) return res.status(404).json({ error: 'Card não encontrado' });
    next();
  } catch {
    res.status(500).json({ error: 'Erro ao conferir o card' });
  }
});


/** Converte um valor de campo do cadastro (customFields) para número. Aceita
 *  tanto o formato "puro" já normalizado pelo front ("500000") quanto, por
 *  segurança, um formato BR digitado direto ("500.000,00"). */
function parseFieldNumber(raw: unknown): number {
  if (typeof raw === 'number') return raw;
  const s = String(raw ?? '').trim();
  if (!s) return 0;
  const cleaned = s.replace(/[^\d,.-]/g, '');
  if (cleaned.includes(',') && cleaned.includes('.')) {
    return parseFloat(cleaned.replace(/\./g, '').replace(',', '.')) || 0;
  }
  if (cleaned.includes(',')) return parseFloat(cleaned.replace(',', '.')) || 0;
  return parseFloat(cleaned) || 0;
}


async function getOrCreateConcluidoPipeline(accountId: string, departmentId?: string | null) {
  return getOrCreateNamedPipeline(accountId, 'Concluído', departmentId, '#10b981');
}


/** Etapas do funil de contratação (mesmas do "Em contratação" criado em
 *  POST /api/pipelines/setup) — usadas pra criar o "Em contratação Home
 *  Equity" quando ainda não existe. */
const CONTRACTING_STAGES = [
  { name: 'Documentação Recebida', order: 1, color: '#3b82f6' },
  { name: 'Crédito em Análise',    order: 2, color: '#f59e0b' },
  { name: 'Crédito Aprovado',      order: 3, color: '#10b981' },
  { name: 'Vistoria do Imóvel',    order: 4, color: '#8b5cf6' },
  { name: 'Análise Jurídica',      order: 5, color: '#f97316' },
  { name: 'Registro em Cartório',  order: 6, color: '#ef4444' },
  { name: 'Pagamento ao Vendedor', order: 7, color: '#059669' },
];

/** Funil "Em contratação" de um setor — cria com as 7 etapas padrão se faltar.
 *  Financiamento Habitacional usa o "Em contratação" que já existe; Home Equity
 *  ganha o seu ("Em contratação Home Equity"). */
async function getOrCreateContractingPipeline(accountId: string, name: string, departmentId?: string | null) {
  return getOrCreateNamedPipeline(accountId, name, departmentId, '#3b82f6', CONTRACTING_STAGES);
}

const createLeadSchema = z.object({
  name: z.string().min(1),
  value: z.number().optional(),
  // Sem funil/etapa definidos, o lead cai na Caixa de Entrada global (resolvido
  // no handler do POST). O +Novo Lead sempre manda os dois; isso cobre chamadas
  // de API e cenários futuros de intake automático.
  pipelineId: z.string().optional(),
  stageId: z.string().optional(),
  userId: z.string(),
  contactId: z.string().optional(),
  companyId: z.string().optional(),
  tags: z.array(z.string()).optional(),
  customFields: z.record(z.any()).optional(),
});

const updateLeadSchema = createLeadSchema.partial().extend({
  status: z.enum(['OPEN', 'WON', 'LOST']).optional(),
  lostReason: z.string().max(500).nullable().optional(),
  isGroup: z.boolean().optional(),
  /** Botão "Reprovado": junto com status LOST, grava a data da reprovação (painel mensal). */
  rejected: z.boolean().optional(),
});
const stageSchema = z.object({ stageId: z.string() });

/** Cria nota de auditoria de forma silenciosa (não lança erro) */
async function auditNote(leadId: string, userId: string | undefined, content: string, type: 'STAGE_CHANGE' | 'DATA_EDIT' = 'DATA_EDIT') {
  try {
    await prisma.note.create({ data: { leadId, content, type, userId } });
  } catch { /* silencioso */ }
}

router.get('/', async (req: AuthRequest, res: Response) => {
  try {
    const isAdmin = req.user!.role === 'ADMIN';
    const archived = req.query.archived === 'true';
    const scopeDepartmentIds = await getScopeDepartmentIds(req.user!.accountId, req.user!.id, req.user!.role);
    const leads = await getLeads(req.user!.accountId, req.query.pipelineId as string, req.query.stageId as string, archived, isAdmin, scopeDepartmentIds);
    res.json(leads);
  } catch (err: unknown) {
    res.status(500).json({ error: 'Erro ao buscar leads' });
  }
});

// ─── /api/leads/reorganizar-pastas ────────────────────────────────────────────
// Reorganiza todas as pastas do Drive já montadas com as regras de hoje (Fabio 26/11), em segundo plano. Só ADMIN. GET = andamento.
// Registrado ANTES de '/:id' para não ser capturado como um id.
router.post('/reorganizar-pastas', async (req: AuthRequest, res: Response) => {
  if (req.user!.role !== 'ADMIN') return res.status(403).json({ error: 'Só administrador' });
  const { reorganizarTodasAsPastas, reorganizacaoEmMassa } = await import('../services/received-docs.service');
  if (reorganizacaoEmMassa.rodando) return res.json({ jaRodando: true, ...reorganizacaoEmMassa });
  const leadIds = Array.isArray(req.body?.leadIds) ? (req.body.leadIds as unknown[]).map(String) : undefined;
  reorganizarTodasAsPastas(req.user!.accountId, leadIds).catch((e: any) => console.error('[DocsRecebidos] reorganização em massa:', e?.message || e));
  await new Promise((r) => setTimeout(r, 500));
  res.json(reorganizacaoEmMassa);
});
router.get('/reorganizar-pastas', async (req: AuthRequest, res: Response) => {
  if (req.user!.role !== 'ADMIN') return res.status(403).json({ error: 'Só administrador' });
  const { reorganizacaoEmMassa } = await import('../services/received-docs.service');
  res.json(reorganizacaoEmMassa);
});

// ─── GET /api/leads/duplicate-groups ──────────────────────────────────────────
// Agrupa TODOS os leads duplicados da conta (mesmo telefone ou mesmo nome).
// Registrado ANTES de '/:id' para não ser capturado como um id.
router.get('/duplicate-groups', async (req: AuthRequest, res: Response) => {
  try {
    const leads = await prisma.lead.findMany({
      where: { accountId: req.user!.accountId, archived: false },
      include: {
        contact: true,
        stage: { include: { pipeline: true } },
        _count: { select: { messages: true } },
      },
    });

    const norm = (l: (typeof leads)[0]) => {
      const cf = (l.customFields || {}) as Record<string, string>;
      const phoneRaw = (cf.telefone_1 || l.contact?.phone || l.contact?.whatsappPhone || '').replace(/\D/g, '');
      const phone = phoneRaw.length >= 8 ? phoneRaw.slice(-8) : '';
      const nameRaw = (cf.participante_1 || l.name || '').toLowerCase().trim();
      const name = nameRaw.replace(/[^a-z0-9]/g, '').length > 3 ? nameRaw : '';
      return { phone, name };
    };

    // União por telefone OU nome (union-find). Assim o mesmo cliente que tem um
    // lead com telefone e outro só com @lid (mesmo nome) cai no MESMO grupo.
    const parent = new Map<number, number>();
    const find = (x: number): number => {
      let r = x;
      while (parent.get(r) !== r) r = parent.get(r)!;
      let c = x;
      while (parent.get(c) !== r) { const n = parent.get(c)!; parent.set(c, r); c = n; }
      return r;
    };
    const union = (a: number, b: number) => { parent.set(find(a), find(b)); };

    leads.forEach((_, i) => parent.set(i, i));
    const byPhone = new Map<string, number>();
    const byName = new Map<string, number>();
    leads.forEach((l, i) => {
      const { phone, name } = norm(l);
      if (phone) {
        if (byPhone.has(phone)) union(i, byPhone.get(phone)!); else byPhone.set(phone, i);
      }
      if (name) {
        if (byName.has(name)) union(i, byName.get(name)!); else byName.set(name, i);
      }
    });

    const groupsMap = new Map<number, typeof leads>();
    leads.forEach((l, i) => {
      const { phone, name } = norm(l);
      if (!phone && !name) return; // sem telefone nem nome útil → não agrupa
      const root = find(i);
      const arr = groupsMap.get(root) || [];
      arr.push(l);
      groupsMap.set(root, arr);
    });

    const groups = [...groupsMap.values()]
      .filter((arr) => arr.length > 1)
      .map((arr) => {
        // Melhor candidato a manter: mais mensagens → mais dados → mais antigo
        const scored = arr
          .map((l) => {
            const cf = (l.customFields || {}) as Record<string, string>;
            const dataScore = Object.values(cf).filter((v) => String(v || '').trim()).length + (l.value ? 2 : 0);
            return { l, msgs: l._count.messages, dataScore };
          })
          .sort((a, b) =>
            b.msgs - a.msgs ||
            b.dataScore - a.dataScore ||
            a.l.createdAt.getTime() - b.l.createdAt.getTime(),
          );
        return {
          leads: scored.map(({ l, msgs }) => {
            const cf = (l.customFields || {}) as Record<string, string>;
            return {
              id: l.id,
              name: cf.participante_1 || l.name,
              phone: cf.telefone_1 || l.contact?.phone || null,
              pipeline: l.stage?.pipeline?.name || null,
              stage: l.stage?.name || null,
              value: l.value,
              messages: msgs,
              isGroup: l.isGroup,
              createdAt: l.createdAt,
            };
          }),
        };
      })
      // grupos de conversa (@g.us) não entram na deduplicação
      .filter((g) => !g.leads.every((l) => l.isGroup))
      .sort((a, b) => b.leads.length - a.leads.length);

    res.json({ groups, total: groups.length });
  } catch (err) {
    console.error('[DuplicateGroups]', err);
    res.status(500).json({ error: 'Erro ao buscar duplicados' });
  }
});

// ─── GET /api/leads/find-by-phone ──────────────────────────────────────────
// Acha o lead mais recente com esse telefone (últimos 8 dígitos) — usado pelo
// "+Novo Lead" pra avisar ANTES de criar duplicado (achado real: cadastro
// manual não checava telefone repetido, ao contrário das mensagens
// automáticas de WhatsApp, que já reaproveitam o lead existente). Registrado
// ANTES de '/:id' para não ser capturado como um id.
router.get('/find-by-phone', async (req: AuthRequest, res: Response) => {
  try {
    const raw = String(req.query.phone || '').replace(/\D/g, '');
    if (raw.length < 8) return res.json(null);
    const last8 = raw.slice(-8);

    const leads = await prisma.lead.findMany({
      where: { accountId: req.user!.accountId, archived: false },
      include: { contact: true, stage: { include: { pipeline: true } } },
      orderBy: { updatedAt: 'desc' },
      take: 500, // conta grande — evita varrer a tabela inteira; telefone repetido tende a ser recente
    });

    const match = leads.find((l) => {
      const cf = (l.customFields || {}) as Record<string, string>;
      const phone = (cf.telefone_1 || l.contact?.phone || l.contact?.whatsappPhone || '').replace(/\D/g, '');
      return phone.length >= 8 && phone.slice(-8) === last8;
    });

    if (!match) return res.json(null);
    res.json({
      id: match.id,
      name: match.name,
      pipelineName: match.stage?.pipeline?.name || '',
      stageName: match.stage?.name || '',
    });
  } catch {
    res.status(500).json({ error: 'Erro ao buscar por telefone' });
  }
});

// ─── POST /api/leads/bulk-move ────────────────────────────────────────────
// Move VÁRIOS leads de uma vez pra outro funil/estágio (seleção em massa no
// Kanban). Registrado ANTES de '/:id' pra não ser capturado como id.
router.post('/bulk-move', async (req: AuthRequest, res: Response) => {
  try {
    const { leadIds, pipelineId, stageId } = req.body as { leadIds?: unknown; pipelineId?: string; stageId?: string };
    const ids = Array.isArray(leadIds) ? leadIds.filter((v): v is string => typeof v === 'string' && v.length > 0) : [];
    if (!ids.length) return res.status(400).json({ error: 'Nenhum lead selecionado' });
    if (!pipelineId) return res.status(400).json({ error: 'pipelineId obrigatório' });

    const accountId = req.user!.accountId;
    const pipeline = await prisma.pipeline.findFirst({
      where: { id: pipelineId, accountId },
      include: { stages: { orderBy: { order: 'asc' } } },
    });
    if (!pipeline || !pipeline.stages.length) return res.status(404).json({ error: 'Funil ou estágio não encontrado' });

    // Estágio pedido tem que ser DESSE funil; sem pedir, cai no primeiro.
    const targetStage = stageId
      ? pipeline.stages.find((s) => s.id === stageId)
      : pipeline.stages[0];
    if (!targetStage) return res.status(400).json({ error: 'Estágio não pertence ao funil escolhido' });

    // Só mexe nos leads que são REALMENTE da conta (ignora id inválido/de outra conta em silêncio).
    const owned = await prisma.lead.findMany({ where: { id: { in: ids }, accountId }, select: { id: true, stageId: true } });
    const ownedIds = owned.map((l) => l.id);
    // Quem já estava nesse estágio não ganha nota nem automação de novo.
    const changedIds = owned.filter((l) => l.stageId !== targetStage.id).map((l) => l.id);
    if (!ownedIds.length) return res.status(404).json({ error: 'Nenhum lead válido para mover' });

    const result = await prisma.lead.updateMany({
      where: { id: { in: ownedIds } },
      data: { pipelineId: pipeline.id, stageId: targetStage.id },
    });

    // Auditoria + automação por lead, em segundo plano (não segura a resposta).
    (async () => {
      const userName = (await prisma.user.findUnique({ where: { id: req.user!.id }, select: { name: true } }))?.name || 'Usuário';
      const io = (req as any).app.get('io');
      for (const id of changedIds) {
        await auditNote(id, req.user!.id, `Movido em massa para o funil "${pipeline.name}" (${targetStage.name}) por ${userName}`, 'STAGE_CHANGE');
        runAutomations({ accountId, trigger: 'STAGE_CHANGE', leadId: id, io, context: { newStageId: targetStage.id } }).catch(() => {});
      }
      logActivity({
        accountId, userId: req.user!.id, userName,
        action: 'leads_bulk_moved',
        summary: `moveu ${ownedIds.length} lead(s) para "${pipeline.name}" (${targetStage.name})`,
      });
    })().catch(() => {});

    res.json({ moved: result.count, pipelineName: pipeline.name, stageName: targetStage.name });
  } catch {
    res.status(500).json({ error: 'Erro ao mover os leads' });
  }
});

/** Não-admin só mexe em card do próprio departamento (mesma regra do GET /:id). */
async function leadVisibleTo(req: AuthRequest, leadId: string): Promise<boolean> {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId: req.user!.accountId }, select: { pipeline: { select: { departmentId: true } } } });
  if (!lead) return false;
  const scope = await getScopeDepartmentIds(req.user!.accountId, req.user!.id, req.user!.role);
  const dept = lead.pipeline?.departmentId;
  return !(scope.length && dept && !scope.includes(dept));
}

// Histórico reversível do card (últimas alterações feitas pela equipe).
router.get('/:id/changes', async (req: AuthRequest, res: Response) => {
  try {
    if (!(await leadVisibleTo(req, req.params.id))) { res.status(404).json({ error: 'Lead não encontrado' }); return; }
    res.json(await listLeadChanges(req.user!.accountId, req.params.id));
  } catch {
    res.status(500).json({ error: 'Erro ao buscar o histórico de alterações' });
  }
});

// Reverte a alteração escolhida (e as mais novas) — o card volta a como estava antes dela.
router.post('/:id/changes/:changeId/revert', async (req: AuthRequest, res: Response) => {
  try {
    if (!(await leadVisibleTo(req, req.params.id))) { res.status(404).json({ error: 'Lead não encontrado' }); return; }
    const out = await revertLeadChange({ accountId: req.user!.accountId, leadId: req.params.id, changeId: req.params.changeId, userId: req.user!.id, io: req.app.get('io') });
    res.json({ ok: true, count: out.count, labels: out.labels });
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'Erro ao reverter a alteração' });
  }
});

router.get('/:id', async (req: AuthRequest, res: Response) => {
  try {
    const lead = await getLeadById(req.params.id, req.user!.accountId);
    if (!lead) { res.status(404).json({ error: 'Lead não encontrado' }); return; }
    // Não-admin não abre card de OUTRO departamento mesmo sabendo o id de cor.
    const scopeDepartmentIds = await getScopeDepartmentIds(req.user!.accountId, req.user!.id, req.user!.role);
    const leadDeptId = (lead as any).pipeline?.departmentId as string | null | undefined;
    if (scopeDepartmentIds.length && leadDeptId && !scopeDepartmentIds.includes(leadDeptId)) {
      res.status(404).json({ error: 'Lead não encontrado' });
      return;
    }
    res.json(lead);
  } catch {
    res.status(500).json({ error: 'Erro ao buscar lead' });
  }
});

router.post('/', validate(createLeadSchema), async (req: AuthRequest, res: Response) => {
  try {
    const body = { ...req.body };
    // Sem funil/etapa: cai na Caixa de Entrada global (mesma central do
    // WhatsApp e da importação).
    if (!body.pipelineId || !body.stageId) {
      const inbox = await getOrCreateInboxPipeline(req.user!.accountId);
      body.pipelineId = inbox.id;
      body.stageId = inbox.stages[0]?.id;
      if (!body.stageId) return res.status(500).json({ error: 'Caixa de Entrada sem etapa de destino' });
    }
    const lead = await createLead({ ...body, accountId: req.user!.accountId });
    res.status(201).json(lead);
    runAutomations({ accountId: req.user!.accountId, trigger: 'NEW_LEAD', leadId: lead.id, io: (req as any).app.get('io') }).catch(() => {});
    logActivity({
      accountId: req.user!.accountId, userId: req.user!.id,
      action: 'lead_created', leadId: lead.id, leadName: lead.name,
      summary: 'criou o lead',
    });
  } catch {
    res.status(500).json({ error: 'Erro ao criar lead' });
  }
});

router.put('/:id', validate(updateLeadSchema), async (req: AuthRequest, res: Response) => {
  try {
    // Captura estado anterior para auditoria
    const before = await prisma.lead.findUnique({
      where: { id: req.params.id },
      include: {
        user: { select: { name: true } },
        stage: true,
        pipeline: { select: { departmentId: true, department: { select: { name: true } } } },
      },
    });

    const { rejected, ...updateData } = req.body as typeof req.body & { rejected?: boolean };
    const isRejection = rejected === true && updateData.status === 'LOST';
    const lead = await updateLead(req.params.id, req.user!.accountId, { ...updateData, ...(isRejection ? { rejectedAt: new Date() } : {}) }, req.app.get('io'));
    res.json(lead);

    // Link da pasta do Drive trocado (Fabio 29/10, Alexandro: "precisa ter a opção de trocar link"): leva os arquivos que o CRM gerou (certidões) pra pasta nova.
    {
      const linkAntes = String(((before?.customFields || {}) as Record<string, any>).link_pasta_drive || '').trim();
      const linkDepois = String(((updateData as any)?.customFields || {}).link_pasta_drive ?? linkAntes).trim();
      if (linkDepois && linkAntes !== linkDepois) {
        const { pastaDoDriveTrocada } = require('../services/drive-relink.service') as typeof import('../services/drive-relink.service');
        pastaDoDriveTrocada(req.user!.accountId, req.params.id, linkAntes, linkDepois).catch((e: any) => console.error('[Pasta trocada]', e?.message || e));
      }
    }

    // Auditoria assíncrona
    try {
      const userName = req.user!.id
        ? (await prisma.user.findUnique({ where: { id: req.user!.id }, select: { name: true } }))?.name || 'Usuário'
        : 'Usuário';

      if (req.body.status && before?.status !== req.body.status) {
        const statusLabels: Record<string, string> = { WON: 'Ganho', LOST: 'Perdido', OPEN: 'Aberto' };
        await auditNote(req.params.id, req.user!.id,
          `Status alterado para "${statusLabels[req.body.status] || req.body.status}" por ${userName}`);
        if (isRejection) {
          await auditNote(req.params.id, req.user!.id, `❌ Marcado como REPROVADO por ${userName}${req.body.lostReason ? ` — ${req.body.lostReason}` : ''}`);
        }
        logActivity({
          accountId: req.user!.accountId, userId: req.user!.id, userName,
          action: 'lead_status_changed', leadId: req.params.id, leadName: lead.name,
          summary: `marcou como "${statusLabels[req.body.status] || req.body.status}"`,
        });

        // ── Auto-migração: lead marcado como Ganho → funil "Concluído" (mês atual) ──
        if (req.body.status === 'WON') {
          const concluido = await getOrCreateConcluidoPipeline(req.user!.accountId, before?.pipeline?.departmentId ?? null);
          const mesAtual = currentMonthNamePT();
          const targetStage = concluido.stages.find((s) => s.name === mesAtual) || concluido.stages[0];
          if (targetStage) {
            const movedLead = await prisma.lead.update({
              where: { id: req.params.id },
              data: {
                pipelineId: concluido.id,
                stageId: targetStage.id,
                notes: {
                  create: {
                    content: `Lead migrado automaticamente para o funil "Concluído" (${targetStage.name}) ao ser marcado como Ganho — por ${userName}.`,
                    type: 'STAGE_CHANGE',
                    userId: req.user!.id,
                  },
                },
              },
            });
            const io = (req as any).app.get('io');
            if (io) io.to(`account_${req.user!.accountId}`).emit('lead_moved', { lead: movedLead });
            console.log(`[Auto-migração] Lead "${movedLead.name}" marcado como Ganho → funil Concluído (${targetStage.name})`);
          }

          // ── Sugestão de comissão: % do valor da proposta que o cliente seguiu (por banco/produto e faixa de produção do mês — ver commission.service), para revisar no Financeiro ──
          // Quem já tem provisão lançada no Financeiro não ganha sugestão (seria a mesma comissão contada duas vezes).
          try {
            const cf = (before?.customFields as Record<string, unknown>) || {};
            const seguida = propostaSeguida(await prisma.creditAnalysis.findMany({
              where: { leadId: req.params.id, dryRun: false, source: { not: 'AI_SIM' }, status: { in: ['APPROVED', 'CONDITIONAL'] }, approvedValue: { not: null } },
              orderBy: { createdAt: 'desc' }, take: 12, select: { bank: true, chosen: true, approvedValue: true },
            }));
            const baseAmount = Number(seguida?.approvedValue) || parseFieldNumber(cf.valor_credito);
            if (baseAmount > 0) {
              const [already, provisioned] = await Promise.all([
                prisma.commissionSuggestion.findFirst({ where: { leadId: req.params.id, status: { in: ['PENDING', 'CONFIRMED'] } } }),
                prisma.commissionProvision.findFirst({ where: { leadId: req.params.id }, select: { id: true } }),
              ]);
              if (!already && !provisioned) {
                const produto = before?.pipeline?.department?.name;
                const producao = (await producaoPorPagador(req.user!.accountId)).get(chaveProducao(produto, pagadorComissao(produto, seguida?.bank, cf.instituicao))) || 0;
                const tabela = commissionRatePct(produto, seguida?.bank, { instituicao: cf.instituicao, producaoMes: producao + baseAmount });
                // Taxa aprendida das notas de comissão desse banco/produto (Fabio 14/11), quando houver.
                const nota = require('../services/commission-note.service') as typeof import('../services/commission-note.service');
                const ratePct = nota.taxaComAprendizado(await nota.taxasAprendidas(req.user!.accountId).catch(() => new Map()), produto, pagadorComissao(produto, seguida?.bank, cf.instituicao), tabela).pct;
                await prisma.commissionSuggestion.create({
                  data: {
                    accountId: req.user!.accountId,
                    leadId: req.params.id,
                    baseAmount,
                    suggestedAmount: commissionAmount(baseAmount, ratePct),
                  },
                });
                console.log(`[Comissão] Sugestão criada para lead ${req.params.id}: ${ratePct}% de ${baseAmount}`);
              }
            }
          } catch (err) {
            console.error('[Comissão] Falha ao criar sugestão:', (err as any)?.message);
          }
        }

        // ── Auto-migração: lead marcado como Perdido → funil "Perdidos" (mês atual) ──
        // Antes o card só ganhava uma etiqueta e continuava perdido de vista no
        // funil ativo — usuário pediu pra sumir de lá, igual já acontece com Ganho.
        if (req.body.status === 'LOST') {
          await moveLeadToPerdidos({
            accountId: req.user!.accountId, leadId: req.params.id, departmentId: before?.pipeline?.departmentId ?? null,
            byName: userName, userId: req.user!.id, motivo: typeof req.body.lostReason === 'string' ? req.body.lostReason : '',
            io: (req as any).app.get('io'),
          });
        }
      }
      if (req.body.userId && before?.userId !== req.body.userId) {
        const newUser = await prisma.user.findUnique({ where: { id: req.body.userId }, select: { name: true } });
        await auditNote(req.params.id, req.user!.id,
          `Responsável alterado de "${before?.user?.name || '—'}" para "${newUser?.name || '—'}" por ${userName}`);
        logActivity({
          accountId: req.user!.accountId, userId: req.user!.id, userName,
          action: 'lead_edited', leadId: req.params.id, leadName: lead.name,
          summary: `passou o card para ${newUser?.name || 'outro responsável'}`,
        });
      } else if (!req.body.status && (req.body.name !== undefined || req.body.value !== undefined || req.body.customFields !== undefined || req.body.contactId !== undefined || req.body.companyId !== undefined || req.body.tags !== undefined)) {
        // Edição comum do card (nome/valor/campos/tags) — um registro só, sem
        // detalhar cada campo (o histórico fino já vive nas notas do lead).
        logActivity({
          accountId: req.user!.accountId, userId: req.user!.id, userName,
          action: 'lead_edited', leadId: req.params.id, leadName: lead.name,
          summary: 'editou o card',
        });
      }

      // Gatilho de automação "tag adicionada" — não existe endpoint atômico
      // de "adicionar 1 tag" (o PUT recebe o array inteiro), então detecta
      // por diff. `tags` é opcional no schema — sem esse guard, um PUT que
      // não mexe em tags compararia com `undefined` e disparava à toa.
      if (req.body.tags !== undefined) {
        const beforeTags = new Set(before?.tags || []);
        const addedTags = (lead.tags || []).filter((t) => !beforeTags.has(t));
        const io = (req as any).app.get('io');
        for (const tag of addedTags) {
          runAutomations({ accountId: req.user!.accountId, trigger: 'TAG_ADDED', leadId: req.params.id, io, context: { addedTag: tag } }).catch(() => {});
        }
      }
    } catch { /* silencioso */ }
  } catch {
    res.status(500).json({ error: 'Erro ao atualizar lead' });
  }
});

// Data de retomada da Venda Futura marcada À MÃO (Fabio 22/10: "a mensagem automática da Venda Futura está no automático, mas eu não consigo colocar a data manualmente").
// Grava customFields._vendaFuturaAt (AAAA-MM-DD): no dia o poller da Venda Futura manda a mensagem de retomada (IA do card ligada) ou avisa a equipe (IA desligada).
// date = null → sem data: a retomada segue de 30 em 30 dias a partir de agora.
router.put('/:id/venda-futura', async (req: AuthRequest, res: Response) => {
  try {
    const lead = await prisma.lead.findFirst({ where: { id: req.params.id, accountId: req.user!.accountId }, select: { id: true, name: true, customFields: true, stage: { select: { name: true } } } });
    if (!lead) return res.status(404).json({ error: 'Lead não encontrado' });
    if (!/venda futura/i.test(lead.stage?.name || '')) return res.status(400).json({ error: 'O card não está na etapa Venda Futura' });
    const raw = req.body?.date;
    const hoje = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);
    let date: string | null = null;
    if (raw) {
      const t = String(raw);
      const ok = /^\d{4}-\d{2}-\d{2}$/.test(t) && !Number.isNaN(Date.parse(`${t}T12:00:00Z`)) && new Date(`${t}T12:00:00Z`).toISOString().slice(0, 10) === t;
      if (!ok) return res.status(400).json({ error: 'Data inválida' });
      if (t < hoje) return res.status(400).json({ error: 'Escolha uma data de hoje em diante' });
      if (t > new Date(Date.now() + 3 * 365 * 86_400_000).toISOString().slice(0, 10)) return res.status(400).json({ error: 'Data longe demais' });
      date = t;
    }
    // Horário (Fabio 12/11: "o agendamento para futuro ainda não tem a opção de escolher horário"): opcional, "HH:MM" de Brasília, dentro do horário dos avisos
    // (07h às 21h). Sem horário, a retomada sai no dia, a partir das 7h.
    let time: string | null = null;
    if (date && req.body?.time) {
      const h = String(req.body.time);
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(h)) return res.status(400).json({ error: 'Horário inválido' });
      if (h < '07:00' || h >= '21:00') return res.status(400).json({ error: 'Escolha um horário entre 07:00 e 20:59' });
      const agoraBrt = new Date(Date.now() - 3 * 3_600_000).toISOString();
      if (date === hoje && h <= agoraBrt.slice(11, 16)) return res.status(400).json({ error: 'Esse horário de hoje já passou' });
      time = h;
    }
    const cf: Record<string, any> = { ...((lead.customFields || {}) as Record<string, any>) };
    // Motivo da retomada (Fabio 14/11): 'PROJETO_PREFEITURA' = construção na CAIXA esperando o projeto da obra aprovado — a mensagem do dia pergunta por ele.
    const motivo = req.body?.motivo === undefined ? undefined : req.body.motivo === 'PROJETO_PREFEITURA' ? 'PROJETO_PREFEITURA' : null;
    if (motivo) cf._vendaFuturaMotivo = motivo; else if (motivo === null) delete cf._vendaFuturaMotivo;
    if (date) { cf._vendaFuturaAt = date; if (time) cf._vendaFuturaHora = time; else delete cf._vendaFuturaHora; delete cf._vendaFuturaFailAt; cf._vendaFuturaFails = 0; }
    else { delete cf._vendaFuturaAt; delete cf._vendaFuturaHora; cf._vendaFuturaBaseAt = new Date().toISOString(); }
    await prisma.lead.update({ where: { id: lead.id }, data: { customFields: cf as any } });
    const userName = (await prisma.user.findUnique({ where: { id: req.user!.id }, select: { name: true } }))?.name || 'Usuário';
    const br = date ? `${date.split('-').reverse().join('/')}${time ? ` às ${time}` : ''}` : null;
    await auditNote(lead.id, req.user!.id, br ? `📅 Venda Futura: retomada marcada para ${br}${cf._vendaFuturaMotivo === 'PROJETO_PREFEITURA' ? ' (perguntar se o projeto da obra já foi aprovado pela prefeitura)' : ''} — por ${userName}. ${time ? 'Nesse horário' : 'Nesse dia'} o CRM manda a mensagem de retomada ao cliente (com a IA do card ligada).` : `📅 Venda Futura: sem data marcada — por ${userName}. A retomada segue de 30 em 30 dias.`);
    logActivity({ accountId: req.user!.accountId, userId: req.user!.id, userName, action: 'lead_edited', leadId: lead.id, leadName: lead.name, summary: br ? `marcou a retomada da Venda Futura para ${br}` : 'tirou a data da Venda Futura' } as any);
    res.json({ ok: true, date, time });
  } catch (err: any) {
    console.error('[Venda Futura] data manual:', err?.message);
    res.status(500).json({ error: 'Erro ao salvar a data' });
  }
});

router.patch('/:id/stage', validate(stageSchema), async (req: AuthRequest, res: Response) => {
  try {
    // Captura estágio anterior para auditoria + setor do número de WhatsApp
    // (2º sinal pra saber de que setor é o lead quando o funil não tem setor).
    const before = await prisma.lead.findUnique({
      where: { id: req.params.id },
      include: {
        stage: true,
        whatsappNumber: { select: { department: { select: { id: true, name: true } } } },
      },
    });

    const lead = await updateLeadStage(req.params.id, req.user!.accountId, req.body.stageId);
    // Entrou em Venda Futura à mão (Fabio 12/11): guarda de que etapa saiu — quem veio de Aguardando Documentação volta pra lá ao retomar, não pra Prospecção. Só a chave (jsonb_set).
    if (before?.stage?.name && !/venda futura/i.test(before.stage.name)) {
      const destino = await prisma.stage.findUnique({ where: { id: req.body.stageId }, select: { name: true } }).catch(() => null);
      if (/venda futura/i.test(destino?.name || '')) await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = jsonb_set(COALESCE("customFields", '{}'::jsonb), '{_vendaFuturaDe}', ${JSON.stringify(before.stage.name)}::jsonb, true) WHERE id = ${req.params.id}`.catch(() => 0);
    }
    res.json(lead);

    // ── Auditoria de mudança de estágio ──────────────────────────────────────
    try {
      const newStage = await prisma.stage.findUnique({
        where: { id: req.body.stageId },
        include: { pipeline: { include: { department: { select: { id: true, name: true } } } } },
      });
      const userName = req.user!.id
        ? (await prisma.user.findUnique({ where: { id: req.user!.id }, select: { name: true } }))?.name || 'Usuário'
        : 'Usuário';

      if (before?.stage?.name !== newStage?.name) {
        await auditNote(req.params.id, req.user!.id,
          `Estágio: "${before?.stage?.name || '—'}" → "${newStage?.name || '—'}" — por ${userName}`,
          'STAGE_CHANGE');
        runAutomations({ accountId: req.user!.accountId, trigger: 'STAGE_CHANGE', leadId: req.params.id, io: (req as any).app.get('io'), context: { newStageId: req.body.stageId } }).catch(() => {});
        // Pagamento ao vendedor (Inter): manda a certidão de ônus pós-registro ao consultor do Inter na conversa do processo (Fabio 29/10).
        if (/pagamento ao vendedor/i.test(newStage?.name || '')) {
          const { enviarOnusPosRegistroInter } = require('../services/onus-pos-registro.service') as typeof import('../services/onus-pos-registro.service');
          enviarOnusPosRegistroInter({ accountId: req.user!.accountId, leadId: req.params.id, userId: req.user!.id, io: (req as any).app.get('io') }).catch((e: any) => console.error('[Ônus pós-registro]', e?.message || e));
        }
        logActivity({
          accountId: req.user!.accountId, userId: req.user!.id, userName,
          action: 'lead_stage_changed', leadId: req.params.id, leadName: lead.name,
          summary: `moveu de "${before?.stage?.name || '—'}" para "${newStage?.name || '—'}"`,
        });
      }

      // ── Auto-migração ao entrar na etapa "Fechado" ─────────────────────────
      // Financiamento Habitacional: "Fechado" no funil "Vendas" → "Em contratação"
      //   (funil que já existe; não cria).
      // Home Equity: "Fechado" no funil do setor → "Em contratação Home Equity"
      //   (cria com as 7 etapas padrão se ainda não existir).
      // Nos dois casos, avisa o time do setor com um popup (evento
      // "contracting_lead") — o cliente chegou pra contratação.
      if (newStage?.name === 'Fechado') {
        const srcPipe = newStage.pipeline;
        // Setor do lead: 1º o do funil; se o funil não tiver setor, o do número
        // de WhatsApp da conversa. (O funil de vendas do Home Equity se chama
        // "Vendas" também — então NÃO dá pra decidir só pelo nome do funil, tem
        // que olhar o setor primeiro; senão o lead do Home Equity ia parar no
        // "Em contratação" do Financiamento.)
        const deptName = srcPipe.department?.name || before?.whatsappNumber?.department?.name || null;
        const deptId = srcPipe.departmentId || before?.whatsappNumber?.department?.id || null;
        let emContratacao: Awaited<ReturnType<typeof getOrCreateContractingPipeline>> | null = null;
        let recipientDeptId: string | null = null;

        if (deptName === 'Home Equity') {
          emContratacao = await getOrCreateContractingPipeline(req.user!.accountId, 'Em contratação Home Equity', deptId);
          recipientDeptId = deptId;
        } else if (srcPipe.name === 'Vendas' || deptName === 'Financiamento Habitacional') {
          emContratacao = await prisma.pipeline.findFirst({
            where: { accountId: req.user!.accountId, name: 'Em contratação' },
            include: { stages: { orderBy: { order: 'asc' } } },
          });
          recipientDeptId = deptId
            ?? (await prisma.department.findFirst({ where: { accountId: req.user!.accountId, name: 'Financiamento Habitacional' }, select: { id: true } }))?.id
            ?? null;
        }

        const targetStage = emContratacao?.stages.find(s => s.name === 'Documentação Recebida') || emContratacao?.stages[0];
        if (emContratacao && targetStage) {
          const movedLead = await prisma.lead.update({
            where: { id: req.params.id },
            data: {
              pipelineId: emContratacao.id,
              stageId: targetStage.id,
              notes: {
                create: {
                  content: `Lead migrado automaticamente para o funil "${emContratacao.name}" (${targetStage.name}) ao ser fechado em ${srcPipe.name}.`,
                  type: 'STAGE_CHANGE',
                  userId: req.user!.id,
                },
              },
            },
          });
          const io = (req as any).app.get('io');
          if (io) io.to(`account_${req.user!.accountId}`).emit('lead_moved', { lead: movedLead });
          console.log(`[Auto-migração] Lead "${movedLead.name}" movido → ${emContratacao.name} (${targetStage.name})`);

          // Popup pro time do setor: chegou cliente pra contratação. Sem
          // ninguém do setor (setor não resolvido, ou nenhum usuário marcado
          // nele), cai pros ADMIN — o aviso nunca some no vazio.
          if (io) {
            let recipients = recipientDeptId
              ? await prisma.user.findMany({ where: { accountId: req.user!.accountId, departmentIds: { has: recipientDeptId } }, select: { id: true } })
              : [];
            if (recipients.length === 0) {
              recipients = await prisma.user.findMany({ where: { accountId: req.user!.accountId, role: 'ADMIN' }, select: { id: true } });
            }
            for (const u of recipients) {
              io.to(`user_${u.id}`).emit('contracting_lead', {
                leadId: movedLead.id,
                leadName: movedLead.name,
                pipelineName: emContratacao.name,
              });
            }
          }
        }
      }
    } catch (migErr) {
      console.error('[Auditoria/Auto-migração] Erro:', migErr);
    }
  } catch {
    res.status(500).json({ error: 'Erro ao mover lead' });
  }
});

// PATCH /api/leads/:id/pipeline — mover lead para outro pipeline
router.patch('/:id/pipeline', async (req: AuthRequest, res: Response) => {
  try {
    const { pipelineId, stageId } = req.body as { pipelineId: string; stageId?: string };
    if (!pipelineId) return res.status(400).json({ error: 'pipelineId obrigatório' });

    const before = await prisma.lead.findUnique({
      where: { id: req.params.id },
      include: { pipeline: true, stage: true },
    });

    let targetStageId = stageId;
    if (!targetStageId) {
      const pipeline = await prisma.pipeline.findUnique({
        where: { id: pipelineId },
        include: { stages: { orderBy: { order: 'asc' }, take: 1 } },
      });
      if (!pipeline || !pipeline.stages[0]) {
        return res.status(404).json({ error: 'Pipeline ou estágio não encontrado' });
      }
      targetStageId = pipeline.stages[0].id;
    }

    const lead = await prisma.lead.update({
      where: { id: req.params.id },
      data: { pipelineId, stageId: targetStageId },
    });
    res.json(lead);
    // Mesmo funil e mesmo estágio: nada mudou — sem nota e sem rodar as
    // automações de novo (Jean 07/10: "mover" pro mesmo lugar reenviou o
    // "Recebi sua proposta" logo depois do aviso de aprovação).
    if (before?.stageId === targetStageId) return;

    // Auditoria
    try {
      const newPipeline = await prisma.pipeline.findUnique({ where: { id: pipelineId } });
      const newStage = await prisma.stage.findUnique({ where: { id: targetStageId! } });
      const userName = req.user!.id
        ? (await prisma.user.findUnique({ where: { id: req.user!.id }, select: { name: true } }))?.name || 'Usuário'
        : 'Usuário';
      await auditNote(req.params.id, req.user!.id,
        `Movido do funil "${before?.pipeline?.name || '—'}" para "${newPipeline?.name || '—'}" (${newStage?.name || '—'}) por ${userName}`,
        'STAGE_CHANGE');
      runAutomations({ accountId: req.user!.accountId, trigger: 'STAGE_CHANGE', leadId: req.params.id, io: (req as any).app.get('io'), context: { newStageId: targetStageId } }).catch(() => {});
      logActivity({
        accountId: req.user!.accountId, userId: req.user!.id, userName,
        action: 'lead_pipeline_changed', leadId: req.params.id, leadName: lead.name,
        summary: `moveu do funil "${before?.pipeline?.name || '—'}" para "${newPipeline?.name || '—'}" (${newStage?.name || '—'})`,
      });
    } catch { /* silencioso */ }
  } catch {
    res.status(500).json({ error: 'Erro ao mover lead para outro pipeline' });
  }
});

// PATCH /api/leads/:id/archive — arquivar ou desarquivar
router.patch('/:id/archive', async (req: AuthRequest, res: Response) => {
  try {
    const { archived } = req.body as { archived: boolean };
    const lead = await prisma.lead.update({
      where: { id: req.params.id },
      data: { archived: archived ?? true },
    });
    res.json(lead);

    // Auditoria
    try {
      const userName = req.user!.id
        ? (await prisma.user.findUnique({ where: { id: req.user!.id }, select: { name: true } }))?.name || 'Usuário'
        : 'Usuário';
      await auditNote(req.params.id, req.user!.id,
        archived ? `Lead arquivado por ${userName}` : `Lead restaurado por ${userName}`);
      logActivity({
        accountId: req.user!.accountId, userId: req.user!.id, userName,
        action: 'lead_archived', leadId: req.params.id, leadName: lead.name,
        summary: archived ? 'arquivou o card' : 'restaurou o card',
      });
    } catch { /* silencioso */ }
  } catch {
    res.status(500).json({ error: 'Erro ao arquivar lead' });
  }
});

// PATCH /api/leads/:id/star — marcar/desmarcar como importante (estrela no
// card do Kanban). Sem auditoria/activity log de propósito — é um toggle de
// tela, não uma ação de negócio (mesmo critério de fixar/favoritar mensagem).
router.patch('/:id/star', async (req: AuthRequest, res: Response) => {
  try {
    const { starred } = req.body as { starred: boolean };
    const lead = await prisma.lead.update({
      where: { id: req.params.id },
      data: { starred: starred === true },
      select: { id: true, starred: true },
    });
    req.app.get('io')?.to(`account_${req.user!.accountId}`).emit('lead_starred', { leadId: lead.id, starred: lead.starred });
    res.json(lead);
  } catch {
    res.status(500).json({ error: 'Erro ao marcar lead' });
  }
});

// Liga/desliga o assistente de IA respondendo esse cliente SOZINHO no
// WhatsApp (sem revisão humana) — botão na Inbox. Ver ai-auto-reply.service.ts.
router.patch('/:id/ai-auto-reply', async (req: AuthRequest, res: Response) => {
  try {
    const { active } = req.body as { active: boolean };
    const antes = await prisma.lead.findUnique({ where: { id: req.params.id }, select: { aiAutoReplyActive: true } });
    const lead = await prisma.lead.update({
      where: { id: req.params.id },
      data: { aiAutoReplyActive: active === true },
      select: { id: true, aiAutoReplyActive: true },
    });
    req.app.get('io')?.to(`lead:${lead.id}`).emit('lead_ai_toggled', { leadId: lead.id, active: lead.aiAutoReplyActive });
    // Ligou a IA (Fabio 05/11): ela lê a conversa inteira e retoma o que ficou parado enquanto estava desligada.
    if (lead.aiAutoReplyActive && antes && !antes.aiAutoReplyActive) {
      const { retomarComIa } = require('../services/whatsapp.service') as typeof import('../services/whatsapp.service');
      retomarComIa(req.user!.accountId, lead.id, req.app.get('io')).catch((e: any) => console.error('[IA ligada] retomar:', e?.message));
    }
    res.json(lead);
  } catch {
    res.status(500).json({ error: 'Erro ao atualizar o assistente de IA' });
  }
});

router.delete('/:id', async (req: AuthRequest, res: Response) => {
  try {
    await deleteLead(req.params.id, req.user!.accountId);
    res.status(204).end();
  } catch {
    res.status(500).json({ error: 'Erro ao excluir lead' });
  }
});

// ─── GET /api/leads/:id/duplicates ────────────────────────────────────────────
// Busca possíveis leads duplicados com base em nome e telefone
router.get('/:id/duplicates', async (req: AuthRequest, res: Response) => {
  try {
    const lead = await prisma.lead.findUnique({
      where: { id: req.params.id },
      include: { contact: true },
    });
    if (!lead) return res.status(404).json({ error: 'Lead não encontrado' });

    const cf = (lead.customFields || {}) as Record<string, string>;
    const phone1 = cf.telefone_1?.replace(/\D/g, '') || lead.contact?.phone?.replace(/\D/g, '') || '';
    const name1  = (cf.participante_1 || lead.name || '').toLowerCase().trim();

    // Busca todos os outros leads da conta
    const allLeads = await prisma.lead.findMany({
      where: { accountId: req.user!.accountId, id: { not: lead.id }, archived: false },
      include: { contact: true, stage: { include: { pipeline: true } }, user: { select: { name: true } } },
    });

    const candidates: { lead: typeof allLeads[0]; score: number; reasons: string[] }[] = [];

    for (const other of allLeads) {
      const ocf = (other.customFields || {}) as Record<string, string>;
      const otherPhone = ocf.telefone_1?.replace(/\D/g, '') || other.contact?.phone?.replace(/\D/g, '') || '';
      const otherName  = (ocf.participante_1 || other.name || '').toLowerCase().trim();

      const reasons: string[] = [];
      let score = 0;

      // Mesmo telefone (últimos 8 dígitos)
      if (phone1 && otherPhone && phone1.slice(-8) === otherPhone.slice(-8)) {
        score += 80;
        reasons.push('Mesmo telefone');
      }

      // Nome igual ou muito similar
      if (name1 && otherName) {
        if (name1 === otherName) {
          score += 60;
          reasons.push('Nome idêntico');
        } else {
          // Verifica se primeiro nome coincide
          const firstName1 = name1.split(' ')[0];
          const firstNameO = otherName.split(' ')[0];
          if (firstName1.length > 3 && firstName1 === firstNameO) {
            score += 30;
            reasons.push('Mesmo primeiro nome');
          }
        }
      }

      if (score >= 30) {
        candidates.push({ lead: other, score, reasons });
      }
    }

    // Ordena por score decrescente, limita a 5
    const duplicates = candidates
      .sort((a, b) => b.score - a.score)
      .slice(0, 5)
      .map(c => ({
        id: c.lead.id,
        name: c.lead.name,
        stage: c.lead.stage?.name,
        pipeline: c.lead.stage?.pipeline?.name,
        user: c.lead.user?.name,
        createdAt: c.lead.createdAt,
        customFields: c.lead.customFields,
        score: c.score,
        reasons: c.reasons,
      }));

    res.json({ duplicates });
  } catch (err) {
    console.error('[Duplicates]', err);
    res.status(500).json({ error: 'Erro ao buscar duplicatas' });
  }
});

/** true se "nome" não é um nome de verdade — é só o telefone (fallback usado
 *  quando um lead nasce sem nome real, ex.: mensagem recebida sem perfil).
 *  Usado no merge pra nunca manter um nome assim se o outro lado tiver nome
 *  de verdade — incidente real: card ficou só como "+556192368658" depois
 *  de unificar com "JULIO CESAR BELARMINO DA SILVA", que tinha o nome bom
 *  mas era o lado "source" (excluído) — o usuário não achava mais o card. */
// ─── POST /api/leads/:id/merge ─────────────────────────────────────────────────
// Une o lead duplicado (sourceId) neste lead (keepId = :id) — lógica real em
// mergeLeadPair (lead.service.ts), compartilhada com o job automático por
// telefone (autoMergeDuplicatesByPhone).
router.post('/:id/merge', async (req: AuthRequest, res: Response) => {
  const { sourceId } = req.body as { sourceId: string };
  if (!sourceId) return res.status(400).json({ error: 'sourceId obrigatório' });
  const io = req.app.get('io');
  const result = await mergeLeadPair(req.user!.accountId, req.params.id, sourceId, req.user!.id, io);
  if (!result.ok) return res.status(result.error === 'Lead não encontrado' ? 404 : 500).json({ error: result.error });
  res.json({ success: true, lead: result.lead });
});

// POST /api/leads/merge-same-contact — correção pontual do incidente de
// conversas separadas por número: junta de volta os cards do mesmo contato.
router.post('/merge-same-contact', async (req: AuthRequest, res: Response) => {
  try {
    const result = await mergeLeadsBySameContact(req.user!.accountId);
    res.json(result);
  } catch (err) {
    console.error('[Merge automático]', err);
    res.status(500).json({ error: 'Erro ao unificar cards duplicados' });
  }
});

// POST /api/leads/:id/import-share-links — baixa os arquivos que o cliente mandou por link de compartilhamento (Adobe, Google Drive, Dropbox) nas mensagens
// já recebidas e anexa na própria mensagem (Fabio 03/11). Mensagem nova já faz isso sozinha; aqui é pra conversa antiga.
router.post('/:id/import-share-links', async (req: AuthRequest, res: Response) => {
  try {
    const lead = await prisma.lead.findFirst({ where: { id: req.params.id, accountId: req.user!.accountId }, select: { id: true } });
    if (!lead) { res.status(404).json({ error: 'Lead não encontrado' }); return; }
    const { importShareLinksForLead } = require('../services/share-link.service') as typeof import('../services/share-link.service');
    res.json(await importShareLinksForLead(req.user!.accountId, lead.id, req.app.get('io'), Number(req.body?.dias) || 60));
  } catch (err: any) {
    console.error('[Link compartilhado]', err);
    res.status(500).json({ error: 'Erro ao baixar os arquivos dos links' });
  }
});

// POST /api/leads/:id/extract-zips — abre os .zip que o cliente já mandou na conversa (WhatsApp e e-mail) e anexa cada PDF/imagem na própria mensagem
// (Fabio 12/11). Zip novo já é aberto sozinho na chegada; aqui é pra conversa antiga. Pode chamar de novo: não duplica o que já foi anexado.
router.post('/:id/extract-zips', async (req: AuthRequest, res: Response) => {
  try {
    const lead = await prisma.lead.findFirst({ where: { id: req.params.id, accountId: req.user!.accountId }, select: { id: true } });
    if (!lead) { res.status(404).json({ error: 'Lead não encontrado' }); return; }
    const { extrairZipsDoLead } = require('../services/zip-attachment.service') as typeof import('../services/zip-attachment.service');
    res.json(await extrairZipsDoLead(req.user!.accountId, lead.id, req.app.get('io')));
  } catch (err: any) {
    console.error('[Zip]', err);
    res.status(500).json({ error: 'Erro ao abrir os arquivos compactados' });
  }
});

// Arquivos incluídos na pasta do Drive POR FORA da conversa (Fabio 16/11): procura agora e manda pra leitura. { todos: true } = também os de antes da marca do CRM
// (só pra card antigo — pode pegar PDF gerado pelo CRM antes de 16/11). O vigia faz o mesmo a cada 15 min.
router.post('/:id/drive-de-fora', async (req: AuthRequest, res: Response) => {
  try {
    const lead = await prisma.lead.findFirst({ where: { id: req.params.id, accountId: req.user!.accountId }, select: { id: true } });
    if (!lead) { res.status(404).json({ error: 'Lead não encontrado' }); return; }
    const { importarArquivosDeFora } = require('../services/drive-de-fora.service') as typeof import('../services/drive-de-fora.service');
    res.json(await importarArquivosDeFora(req.user!.accountId, lead.id, req.app.get('io'), { todos: req.body?.todos === true }));
  } catch (err: any) {
    console.error('[Drive de fora]', err);
    res.status(500).json({ error: err?.message || 'Erro ao ler a pasta do Drive' });
  }
});

// PATCH /api/leads/:id/custom-fields
router.patch('/:id/custom-fields', async (req: AuthRequest, res: Response) => {
  try {
    const { customFields } = req.body;
    let trocoRecalculado: { total: number; antes: number } | null = null;
    // Crédito com SALDO DEVEDOR (Fabio 15/10): o cliente pega o crédito pra quitar o financiamento atual + o TROCO que sobra pra ele. "Valor do crédito" = Saldo devedor + Troco —
    // calculado aqui, na escrita, quando o saldo ou o troco mudam (editar só o "Valor do crédito" continua valendo como está).
    if (customFields && typeof customFields === 'object' && ('saldo_devedor' in customFields || 'troco' in customFields)) {
      const cur = await prisma.lead.findFirst({ where: { id: req.params.id, accountId: req.user!.accountId }, select: { customFields: true } });
      const before = (cur?.customFields || {}) as Record<string, unknown>;
      // Fabio 05/11 (Fernanda Karita: "por que o valor está ficando em 142 mil mesmo eu colocando 160 mil?"): a tela manda o card INTEIRO a cada edição, então compara
      // NÚMERO com número ("139.403,95" = "139403.95"), não texto; o "Valor do crédito" digitado na mesma edição vale; sem troco não há o que somar (a conta dava
      // saldo + 0 + folga = 142 mil e passava por cima do valor da equipe); e saldo impossível (maior que o imóvel — virou R$ 13,9 milhões) não refaz nada.
      const num = (v: unknown) => parseFieldNumber(v as any);
      const mudou = ['saldo_devedor', 'troco'].some((k) => k in customFields && Math.abs(num(customFields[k]) - num(before[k])) >= 0.01);
      const saldo = num('saldo_devedor' in customFields ? customFields.saldo_devedor : before.saldo_devedor);
      const troco = num('troco' in customFields ? customFields.troco : before.troco);
      const creditoDigitado = 'valor_credito' in customFields && Math.abs(num(customFields.valor_credito) - num(before.valor_credito)) >= 1;
      const imovel = num('valor_imovel' in customFields ? customFields.valor_imovel : before.valor_imovel);
      const plausivel = !imovel || saldo <= imovel * 1.5;
      // Crédito JÁ APROVADO (Fabio 13/11): o troco é aprovado − saldo — mudou o saldo, o CRM recalcula o troco; o "Valor do crédito" fica o aprovado e nada é refeito.
      const aprovado = mudou && plausivel ? (await (require('../services/approval-notice.service') as typeof import('../services/approval-notice.service')).valorAprovadoParaTroco(req.params.id).catch(() => ({ valor: 0 }))).valor : 0;
      if (aprovado > 0) {
        const trocoDigitado = 'troco' in customFields && Math.abs(num(customFields.troco) - num(before.troco)) >= 0.01;
        if (saldo > 0 && !trocoDigitado && saldo < aprovado) {
          const { trocoDoAprovado } = require('../services/saldo-devedor.service') as typeof import('../services/saldo-devedor.service');
          customFields.troco = String(trocoDoAprovado(aprovado, saldo));
        }
      } else if (mudou && saldo > 0 && troco > 0 && !creditoDigitado && plausivel) {
        // Mesma conta do ajuste pela IA (saldo-devedor.service): antes do print = saldo declarado + troco no milhar acima (sem folga); depois do print = saldo real + troco + folga.
        const { creditoComTroco } = require('../services/saldo-devedor.service') as typeof import('../services/saldo-devedor.service');
        const total = creditoComTroco(saldo, troco, !!(before as any)._saldoDevedor?.doneAt);
        customFields.valor_credito = String(total);
        trocoRecalculado = { total, antes: Number((before as any).valor_credito) || 0 };
      }
    }
    // A tela mandava o card INTEIRO (cópia de quando abriu) e a gravação substituía o customFields: apagava o que o CRM gravou no meio tempo (Fabio 18/11, Lorena: a marca
    // "já perguntei o contato da vistoria" sumiu e o CRM mandou o template de novo). Agora MESCLA no que está no banco, por SQL; chaves "_…" são do servidor e nunca vêm da tela.
    if (!customFields || typeof customFields !== 'object' || Array.isArray(customFields)) return res.status(400).json({ error: 'customFields inválido' });
    const atual = await prisma.lead.findFirst({ where: { id: req.params.id, accountId: req.user!.accountId }, select: { customFields: true } });
    if (!atual) return res.status(404).json({ error: 'Card não encontrado' });
    const atualCf = (atual.customFields || {}) as Record<string, unknown>;
    const patchCf = Object.fromEntries(Object.entries(customFields as Record<string, unknown>).filter(([k]) => !k.startsWith('_')));
    const contatoMudou = 'contato_vistoria' in patchCf && String(patchCf.contato_vistoria ?? '').trim() !== String(atualCf.contato_vistoria ?? '').trim();
    await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = COALESCE("customFields", '{}'::jsonb) || ${JSON.stringify(patchCf)}::jsonb, "updatedAt" = NOW() WHERE id = ${req.params.id} AND "accountId" = ${req.user!.accountId}`;
    const lead = await prisma.lead.findUniqueOrThrow({ where: { id: req.params.id } });
    // "Contato vistoria" preenchido pela equipe: a pergunta ao cliente para e o pedido de vistoria que esperava sai (vistoria-contato.contatoEditadoPelaEquipe).
    if (contatoMudou) (require('../services/vistoria-contato.service') as typeof import('../services/vistoria-contato.service')).contatoEditadoPelaEquipe(req.user!.accountId, lead.id, req.app.get('io')).catch((e: any) => console.error('[Contato vistoria] edição da equipe:', e?.message));
    // A equipe mudou o saldo/troco e o valor do crédito mudou (Fabio 21/10): se a análise já rodou com o valor antigo, refaz sozinha.
    if (trocoRecalculado && Math.abs(trocoRecalculado.total - trocoRecalculado.antes) >= 1) {
      const { refazAnaliseComValorNovo } = require('../services/saldo-devedor.service') as typeof import('../services/saldo-devedor.service');
      refazAnaliseComValorNovo(req.user!.accountId, req.params.id, trocoRecalculado.total, req.app.get('io')).catch((e: any) => console.error('[Troco] refazer análise:', e?.message));
    }

    // O nome que aparece na conversa/Inbox é o do CONTATO. Como o "Participante 1"
    // é o nome da pessoa, mantemos o contato em sincronia: renomear o Participante 1
    // renomeia o contato (e atualiza a lista de conversas ao vivo).
    const cfGravado = (lead.customFields || {}) as Record<string, any>; // já mesclado: vale o que ficou no card (como quando a tela mandava o card inteiro)
    const p1 = cfGravado.participante_1;
    if (typeof p1 === 'string' && p1.trim() && lead.contactId) {
      await prisma.contact.update({ where: { id: lead.contactId }, data: { name: normalizeClientName(p1) } }).catch(() => {});
      const io = req.app.get('io');
      io?.to(`account_${req.user!.accountId}`).emit('new_conversation', { leadId: lead.id });
    }

    // O "Telefone" do card (telefone_1) é só um campo de exibição — quem
    // manda de verdade pela API Oficial olha Contact.phone, que pode ficar
    // vazio pra sempre num lead que só chegou via @lid (Baileys), ou o lead
    // nem ter um Contact vinculado (mais grave, já aconteceu com lead de
    // fluxo manual/importação). Preenche/cria os dois casos aqui — o campo
    // Telefone do card É onde se cadastra o telefone de verdade, não só
    // exibição. Nunca sobrescreve um Contact.phone real já confirmado.
    const tel1 = cfGravado.telefone_1;
    if (typeof tel1 === 'string') {
      const digits = tel1.replace(/\D/g, '');
      if (digits.length >= 10) {
        // Mesma normalização do envio (inclui o 9º dígito quando falta) —
        // sem isso, o mesmo número gravado sem o 9 aqui e com o 9 em outro
        // lugar vira contato duplicado pro sistema (já aconteceu).
        const e164 = normalizeBrazilianWhatsAppPhone(digits);
        if (lead.contactId) {
          const contact = await prisma.contact.findUnique({ where: { id: lead.contactId }, select: { phone: true } });
          if (!contact?.phone?.trim()) {
            await prisma.contact.update({ where: { id: lead.contactId }, data: { phone: `+${e164}` } }).catch(() => {});
          }
        } else {
          const contact = await prisma.contact.create({ data: { accountId: lead.accountId, name: normalizeClientName(lead.name), phone: `+${e164}` } });
          await prisma.lead.update({ where: { id: lead.id }, data: { contactId: contact.id } }).catch(() => {});
        }
      }
    }

    // "Valor da venda" (aba Principal, é o Lead.value de verdade — aparece
    // no topo do card e alimenta os relatórios) precisa ficar em sincronia
    // com "Valor do crédito" (aba Financiamento, um campo customizado
    // comum). O widget da aba Principal já grava os dois juntos quando
    // editado por ALI — mas editando "Valor do crédito" direto na aba
    // Financiamento (o formulário genérico de campos), só esse PATCH aqui
    // rodava, sem nunca atualizar Lead.value — o card ficava com "0"/vazio
    // mesmo com o crédito preenchido. Sincroniza aqui, na escrita, pra
    // valer não importa qual tela mandou o campo.
    let updatedLead = lead;
    const creditoRaw = cfGravado.valor_credito;
    if (creditoRaw !== undefined && creditoRaw !== null && String(creditoRaw).trim() !== '') {
      const creditoNum = Number(creditoRaw);
      if (!Number.isNaN(creditoNum) && creditoNum !== lead.value) {
        updatedLead = await prisma.lead.update({ where: { id: lead.id }, data: { value: creditoNum } });
      }
    }

    res.json(updatedLead);
  } catch (err) {
    console.error('[Leads] Erro ao salvar campos:', err);
    res.status(500).json({ error: 'Erro ao salvar campos' });
  }
});

// PATCH /api/leads/:id/phone — recuperação rápida do erro "sem telefone de
// verdade cadastrado" (contato só tem @lid — API Oficial não consegue
// enviar). Usada pelo botão inline que aparece na Inbox quando um envio
// falha por isso: em vez de mandar o colaborador caçar o campo certo na
// aba Dados, resolve na hora e o envio é retentado em seguida. Diferente
// do PATCH /:id/custom-fields (que só sincroniza se Contact.phone ainda
// estiver vazio), aqui é uma correção explícita do usuário — sempre
// sobrescreve. Lê o customFields atual e faz merge (nunca substitui
// tudo), pra não apagar os outros campos do card.
router.patch('/:id/phone', async (req: AuthRequest, res: Response) => {
  try {
    const { phone } = req.body as { phone?: string };
    const rawDigits = String(phone || '').replace(/\D/g, '');
    if (rawDigits.length < 10) {
      res.status(400).json({ error: 'Telefone inválido — informe DDD + número' });
      return;
    }
    const lead = await prisma.lead.findFirst({ where: { id: req.params.id, accountId: req.user!.accountId } });
    if (!lead) {
      res.status(404).json({ error: 'Lead não encontrado' });
      return;
    }
    // Mesma normalização usada no envio (inclui o 9º dígito quando falta) —
    // sem isso, o mesmo número gravado de formas diferentes vira contato
    // duplicado (já aconteceu).
    const e164 = normalizeBrazilianWhatsAppPhone(rawDigits);
    const telDisplay = formatPhoneDisplay(e164);
    const cf = { ...((lead.customFields as any) || {}), telefone_1: telDisplay };

    let updatedLead;
    if (lead.contactId) {
      [updatedLead] = await prisma.$transaction([
        prisma.lead.update({ where: { id: lead.id }, data: { customFields: cf } }),
        prisma.contact.update({ where: { id: lead.contactId }, data: { phone: `+${e164}` } }),
      ]);
    } else {
      // Lead sem contato vinculado nenhum (mais grave que "sem telefone" —
      // já aconteceu com lead vindo de fluxo manual/importação): cria o
      // Contact na hora em vez de travar pedindo pra arrumar por fora.
      const contact = await prisma.contact.create({ data: { accountId: lead.accountId, name: lead.name, phone: `+${e164}` } });
      updatedLead = await prisma.lead.update({ where: { id: lead.id }, data: { customFields: cf, contactId: contact.id } });
    }

    res.json(updatedLead);
  } catch (err) {
    console.error('[Leads] Erro ao salvar telefone:', err);
    res.status(500).json({ error: 'Erro ao salvar o telefone' });
  }
});

// GET /api/leads/:id/whatsapp-status — mantida por compatibilidade; sem canal
// QR não há como checar de verdade se um telefone tem WhatsApp, então sempre
// devolve indeterminado.
router.get('/:id/whatsapp-status', async (req: AuthRequest, res: Response) => {
  try {
    const lead = await prisma.lead.findFirst({ where: { id: req.params.id, accountId: req.user!.accountId }, select: { id: true } });
    if (!lead) { res.status(404).json({ error: 'Lead não encontrado' }); return; }
    res.json({ hasWhatsApp: null });
  } catch (err) {
    console.error('[Leads] Erro ao checar WhatsApp:', err);
    res.status(500).json({ error: 'Erro ao checar WhatsApp' });
  }
});

// POST /api/leads/:id/docs-check — botão "Conferir documentos" (Fabio 28/10): lê os arquivos do cliente e confere com a lista do banco NO SERVIDOR, em qualquer etapa,
// sem mensagem ao cliente e sem mover o card. Roda em segundo plano; o resultado vira anotação no card.
router.post('/:id/docs-check', async (req: AuthRequest, res: Response) => {
  try {
    const lead = await prisma.lead.findFirst({ where: { id: req.params.id, accountId: req.user!.accountId }, select: { id: true } });
    if (!lead) { res.status(404).json({ error: 'Lead não encontrado' }); return; }
    const { conferirDocumentosAgora, conferenciaEmAndamento, scheduleDocsCheck } = require('../services/docs-checker.service') as typeof import('../services/docs-checker.service');
    // `automatica: true` (Fabio 12/11): agenda a conferência AUTOMÁTICA — a mesma da chegada de documento, que fala com o cliente e move o card (só na etapa em que
    // ela vale). Pra quando a automática foi cortada (reinício do servidor antes da marca de retomada existir) e a do botão não basta.
    if (req.body?.automatica === true) { await scheduleDocsCheck(req.user!.accountId, lead.id, (req as any).app.get('io')); res.json({ ok: true, agendada: true }); return; }
    if (conferenciaEmAndamento(lead.id)) { res.json({ ok: true, jaRodando: true }); return; }
    const userName = (await prisma.user.findUnique({ where: { id: req.user!.id }, select: { name: true } }))?.name || 'Usuário';
    conferirDocumentosAgora(req.user!.accountId, lead.id, userName, (req as any).app.get('io')).catch((e) => console.error('[Docs] botão Conferir documentos:', e?.message || e));
    res.json({ ok: true });
  } catch (err) {
    console.error('[Leads] Erro ao conferir documentos:', err);
    res.status(500).json({ error: 'Erro ao conferir documentos' });
  }
});

// GET /api/leads/:id/docs-panel — painel de documentos do card (Fabio 03/11): o que a IA já leu de cada arquivo (RECEBIDOS) e o que falta (mesma regra da conferência), sem chamar a IA.
router.get('/:id/docs-panel', async (req: AuthRequest, res: Response) => {
  try {
    const { painelDocumentos } = require('../services/docs-panel.service') as typeof import('../services/docs-panel.service');
    const painel = await painelDocumentos(req.user!.accountId, req.params.id);
    if (!painel) { res.status(404).json({ error: 'Lead não encontrado' }); return; }
    res.json(painel);
  } catch (err) {
    console.error('[Leads] Erro no painel de documentos:', err);
    res.status(500).json({ error: 'Erro ao carregar os documentos' });
  }
});

// PATCH /api/leads/:id/docs/:attachmentId — a equipe corrige a leitura de um documento (tipo, titular, situação, lado do RG/CNH, dono do imóvel). Grava só a chave daquele arquivo;
// a conferência passa a usar a correção (a IA não relê). Sem mensagem ao cliente e sem mover o card.
router.patch('/:id/docs/:attachmentId', async (req: AuthRequest, res: Response) => {
  const { corrigirLeituraDocumento, PainelErro } = require('../services/docs-panel.service') as typeof import('../services/docs-panel.service');
  try {
    const userName = (await prisma.user.findUnique({ where: { id: req.user!.id }, select: { name: true } }))?.name || 'Usuário';
    const out = await corrigirLeituraDocumento({ accountId: req.user!.accountId, leadId: req.params.id, attachmentId: req.params.attachmentId, userId: req.user!.id, userName, body: req.body || {}, io: (req as any).app.get('io') });
    res.json(out);
  } catch (err: any) {
    if (err instanceof PainelErro) { res.status(err.status).json({ error: err.message }); return; }
    console.error('[Leads] Erro ao corrigir a leitura do documento:', err);
    res.status(500).json({ error: 'Erro ao salvar a correção' });
  }
});

// Ficha de cadastro lida dos documentos da pasta do Drive (Fabio 29/10) — base do cadastro na CAIXA/BRB; a extensão lê pelo GET.
// Renda do card pelos comprovantes já lidos (Fabio 05/11) — o mesmo que roda sozinho quando um comprovante é lido; serve pra aplicar em card antigo.
router.post('/:id/renda-comprovante', async (req: AuthRequest, res: Response) => {
  try {
    const l = await prisma.lead.findFirst({ where: { id: req.params.id, accountId: req.user!.accountId }, select: { id: true } });
    if (!l) return res.status(404).json({ error: 'Lead não encontrado' });
    const { atualizarRendaPeloComprovante } = require('../services/renda-comprovante.service') as typeof import('../services/renda-comprovante.service');
    await atualizarRendaPeloComprovante(l.id);
    const f = await prisma.lead.findUnique({ where: { id: l.id }, select: { customFields: true } });
    const cf = (f?.customFields || {}) as Record<string, any>;
    res.json({ renda_1: cf.renda_1 ?? null, renda_2: cf.renda_2 ?? null, renda_bruta: cf.renda_bruta ?? null, calculo: cf._rendaComprovante ?? null });
  } catch (e: any) { res.status(500).json({ error: e?.message || 'Erro' }); }
});

// Gênero do card pelo documento de identidade (Fabio 07/11: "usar o gênero do documento") — relê o sexo impresso nos RG/CNH lidos antes dessa regra e aplica no card.
router.post('/:id/genero-documento', async (req: AuthRequest, res: Response) => {
  try {
    const l = await prisma.lead.findFirst({ where: { id: req.params.id, accountId: req.user!.accountId }, select: { id: true } });
    if (!l) return res.status(404).json({ error: 'Lead não encontrado' });
    const { relerSexoDosDocumentos } = require('../services/doc-review.service') as typeof import('../services/doc-review.service');
    const { atualizarGeneroPeloDocumento } = require('../services/genero.service') as typeof import('../services/genero.service');
    const lidos = await relerSexoDosDocumentos(req.user!.accountId, l.id);
    const mudancas = await atualizarGeneroPeloDocumento(l.id);
    const f = await prisma.lead.findUnique({ where: { id: l.id }, select: { customFields: true } });
    const cf = (f?.customFields || {}) as Record<string, any>;
    res.json({ ...lidos, mudancas, genero_1: cf.genero_1 ?? null, genero_2: cf.genero_2 ?? null, doDocumento: cf._generoDoc ?? null });
  } catch (e: any) { res.status(500).json({ error: e?.message || 'Erro' }); }
});

router.post('/:id/ficha-cadastral', async (req: AuthRequest, res: Response) => {
  const { gerarFichaCadastral } = require('../services/ficha-cadastral.service') as typeof import('../services/ficha-cadastral.service');
  const lead = await prisma.lead.findFirst({ where: { id: req.params.id, accountId: req.user!.accountId }, select: { id: true } });
  if (!lead) return res.status(404).json({ error: 'Lead não encontrado' });
  // Leva 1–3 min (um arquivo por vez na IA): responde já e a anotação aparece no card quando terminar.
  res.status(202).json({ started: true });
  // Botão da equipe: relê TODOS os arquivos (a releitura automática reaproveita a leitura guardada de cada arquivo — Fabio 20/11).
  gerarFichaCadastral(req.user!.accountId, lead.id, { userId: req.user!.id, io: req.app.get('io'), relerTudo: true })
    .then((erro) => { if (erro && !/sendo lida/.test(erro)) prisma.note.create({ data: { leadId: lead.id, userId: req.user!.id, type: 'COMMENT', content: `📋 Ficha de cadastro não gerada: ${erro}.` } }).catch(() => {}); })
    .catch((e) => console.error('[Ficha cadastral]', e?.message));
});

// POST /api/leads/:id/documentos-equipe {arquivos:[{nome,mimeType,base64}]} — a equipe anexa documentos pessoais direto no card, sem pasta nem conversa
// (Fabio 06/11). Vão pro Drive (pasta técnica "DOCUMENTOS SEM PASTA") e a ficha de cadastro lê junto com os da conversa.
router.post('/:id/documentos-equipe', async (req: AuthRequest, res: Response) => {
  const arquivos = Array.isArray(req.body?.arquivos) ? req.body.arquivos.slice(0, 10) : [];
  if (!arquivos.length) return res.status(400).json({ error: 'Mande ao menos um arquivo' });
  const { anexarDocumentosEquipe } = require('../services/ficha-cadastral.service') as typeof import('../services/ficha-cadastral.service');
  try {
    const r = await anexarDocumentosEquipe(req.user!.accountId, req.params.id, arquivos, req.user!.id);
    if ('erro' in r) return res.status(400).json({ error: r.erro });
    res.json(r);
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'Erro ao anexar' });
  }
});

router.get('/:id/ficha-cadastral', async (req: AuthRequest, res: Response) => {
  const lead = await prisma.lead.findFirst({ where: { id: req.params.id, accountId: req.user!.accountId }, select: { customFields: true } });
  if (!lead) return res.status(404).json({ error: 'Lead não encontrado' });
  res.json((lead.customFields as any)?._fichaCadastral || null);
});

export default router;
