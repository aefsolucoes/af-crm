import { Response, NextFunction } from 'express';
import { prisma } from '../lib/prisma';
import { AuthRequest } from './auth';

/** true se o card existe e é da conta. */
export async function leadEhDaConta(leadId: unknown, accountId: string): Promise<boolean> {
  if (typeof leadId !== 'string' || !leadId || leadId.length > 64) return false;
  const dono = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { id: true } });
  return !!dono;
}

/**
 * router.param('leadId', leadDaContaParam) — a rota só anda se o card for da conta de quem pede.
 * Auditoria de segurança (Fabio 14/12, antes de abrir o CRM pra parceiros): várias rotas iam pelo id cru do card
 * (ITBI enviar/cancelar, vistoria CAIXA, custas) e um usuário de uma empresa mexia no card da outra sabendo o id.
 */
export async function leadDaContaParam(req: AuthRequest, res: Response, next: NextFunction, id: string) {
  try {
    if (!req.user) return res.status(401).json({ error: 'Não autenticado' });
    if (!(await leadEhDaConta(id, req.user.accountId))) return res.status(404).json({ error: 'Card não encontrado' });
    next();
  } catch {
    res.status(500).json({ error: 'Erro ao conferir o card' });
  }
}
