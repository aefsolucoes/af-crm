import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { validate } from '../middleware/validate';
import { loginService, verifyLoginCodeService, refreshService, requestPasswordReset, resetPasswordWithToken } from '../services/auth.service';

const router = Router();

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const verifyCodeSchema = z.object({
  email: z.string().email(),
  code: z.string().min(4).max(8),
});

// Trava contra força bruta (auditoria de segurança, Fabio 14/12): o /login não tinha limite nenhum — dava pra testar senha atrás de senha.
// 10 erros no mesmo e-mail ou 30 no mesmo IP em 15 min → bloqueia 15 min. O IP é o último do x-forwarded-for (o que o proxy do Railway viu).
const falhasLogin = new Map<string, number[]>();
const JANELA_LOGIN = 15 * 60 * 1000;
function ipDoCliente(req: Request) {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  return xf[xf.length - 1] || req.ip || 'x';
}
function falhasRecentes(chave: string) {
  const agora = Date.now();
  const l = (falhasLogin.get(chave) || []).filter((t) => agora - t < JANELA_LOGIN);
  if (l.length) falhasLogin.set(chave, l); else falhasLogin.delete(chave);
  return l;
}
function loginBloqueado(email: string, ip: string) {
  return falhasRecentes(`e:${email}`).length >= 10 || falhasRecentes(`i:${ip}`).length >= 30;
}
function anotarFalhaLogin(email: string, ip: string) {
  if (falhasLogin.size > 5000) for (const k of [...falhasLogin.keys()]) falhasRecentes(k);
  for (const k of [`e:${email}`, `i:${ip}`]) falhasLogin.set(k, [...falhasRecentes(k), Date.now()]);
}
const MSG_BLOQUEIO = 'Muitas tentativas erradas. Espere 15 minutos e tente de novo.';

// 1ª etapa do login: e-mail + senha. Pode devolver os tokens direto (se o e-mail
// não estiver configurado) ou { requiresCode: true } pedindo a 2ª etapa.
router.post('/login', validate(loginSchema), async (req: Request, res: Response) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const ip = ipDoCliente(req);
  if (loginBloqueado(email, ip)) return res.status(429).json({ error: MSG_BLOQUEIO });
  try {
    const result = await loginService(req.body.email, req.body.password);
    falhasLogin.delete(`e:${email}`);
    res.json(result);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Erro interno';
    if (message === 'Credenciais inválidas') anotarFalhaLogin(email, ip);
    res.status(401).json({ error: message });
  }
});

// 2ª etapa: confere o código enviado por e-mail e entrega os tokens.
router.post('/verify-code', validate(verifyCodeSchema), async (req: Request, res: Response) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const ip = ipDoCliente(req);
  if (loginBloqueado(email, ip)) return res.status(429).json({ error: MSG_BLOQUEIO });
  try {
    const result = await verifyLoginCodeService(req.body.email, req.body.code);
    falhasLogin.delete(`e:${email}`);
    res.json(result);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Erro interno';
    anotarFalhaLogin(email, ip);
    res.status(401).json({ error: message });
  }
});

router.post('/refresh', async (req: Request, res: Response) => {
  const { refreshToken } = req.body;
  if (!refreshToken) {
    res.status(400).json({ error: 'Refresh token obrigatório' });
    return;
  }
  try {
    const result = await refreshService(refreshToken);
    res.json(result);
  } catch {
    res.status(401).json({ error: 'Refresh token inválido' });
  }
});

// "Esqueci minha senha" — trava simples por IP (20 pedidos/hora) contra abuso.
const resetHits = new Map<string, number[]>();
function tooManyResets(ip: string) {
  const now = Date.now();
  const hits = (resetHits.get(ip) || []).filter((t) => now - t < 60 * 60 * 1000);
  hits.push(now);
  resetHits.set(ip, hits);
  return hits.length > 20;
}

router.post('/forgot-password', async (req: Request, res: Response) => {
  const email = String(req.body?.email || '').trim();
  if (!email) return res.status(400).json({ error: 'Informe o e-mail' });
  if (tooManyResets(req.ip || 'x')) return res.status(429).json({ error: 'Muitos pedidos — tente de novo daqui a pouco.' });
  const frontendUrl = process.env.PUBLIC_FRONTEND_URL || 'https://crm.aefsolucoesfinanceiras.com.br';
  try {
    await requestPasswordReset(email, frontendUrl);
  } catch (err: unknown) {
    console.error('[Senha] Falha ao mandar link de redefinição:', err instanceof Error ? err.message : err);
    if (err instanceof Error && err.message.includes('não está configurado')) return res.status(503).json({ error: err.message });
  }
  // Mesma resposta exista ou não a conta.
  res.json({ ok: true });
});

router.post('/reset-password', async (req: Request, res: Response) => {
  try {
    await resetPasswordWithToken(String(req.body?.token || ''), String(req.body?.password || ''));
    res.json({ ok: true });
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Não consegui trocar a senha' });
  }
});

export default router;
