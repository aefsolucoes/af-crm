import { PrismaClient, User } from '@prisma/client';
import { prisma } from '../lib/prisma';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { randomInt, randomBytes, createHash } from 'crypto';
import { isEmailConfigured, sendLoginCodeEmail, sendPasswordResetEmail } from './email.service';
import { effectivePermissions } from '../lib/permissions';


// Códigos de acesso (2ª etapa do login) guardados em memória, com validade
// curta. Se a API reiniciar, o usuário só pede um novo código. Não persistimos
// em banco de propósito: o código vive minutos e é descartável.
interface LoginCode {
  codeHash: string;
  expiresAt: number;
  attempts: number;
}
const loginCodes = new Map<string, LoginCode>(); // chave: userId
const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;

function issueTokens(user: User) {
  const payload = { id: user.id, accountId: user.accountId, role: user.role };
  const accessToken = jwt.sign(payload, process.env.JWT_SECRET!, { expiresIn: '1h' });
  const refreshToken = jwt.sign(payload, process.env.JWT_REFRESH_SECRET!, { expiresIn: '7d' });
  return {
    accessToken,
    refreshToken,
    user: {
      id: user.id, name: user.name, email: user.email, role: user.role, accountId: user.accountId,
      themeColor: user.themeColor, themeImage: user.themeImage, themeOpacity: user.themeOpacity,
      permissions: effectivePermissions(user.role, user.permissions),
      departmentIds: user.departmentIds,
    },
  };
}

// 1ª etapa: valida e-mail + senha. O código por e-mail só é pedido com
// LOGIN_EMAIL_CODE=on no Railway -- separado do SMTP de propósito: o time
// desligou o código (travava o login) mas precisa do SMTP pra mandar e-mail
// pros clientes (Inbox/Automações).
export async function loginService(email: string, password: string) {
  // E-mail é sempre guardado em minúsculas na criação; normaliza aqui também
  // para o login não ligar para maiúscula/minúscula (ex.: "Fabio@..." x "fabio@...").
  const user = await prisma.user.findUnique({ where: { email: email.trim().toLowerCase() } });
  if (!user) throw new Error('Credenciais inválidas');

  const valid = await bcrypt.compare(password, user.password);
  if (!valid) throw new Error('Credenciais inválidas');

  if (process.env.LOGIN_EMAIL_CODE !== 'on' || !isEmailConfigured()) {
    return issueTokens(user);
  }

  const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
  const codeHash = await bcrypt.hash(code, 10);
  loginCodes.set(user.id, { codeHash, expiresAt: Date.now() + CODE_TTL_MS, attempts: 0 });

  try {
    await sendLoginCodeEmail(user.email, user.name, code);
  } catch {
    loginCodes.delete(user.id);
    throw new Error('Não consegui enviar o código para o seu e-mail. Tente novamente em instantes.');
  }

  // Não devolvemos tokens ainda — só a indicação de que falta o código.
  return { requiresCode: true, email: user.email };
}

// 2ª etapa: confere o código enviado por e-mail e só então entrega os tokens.
export async function verifyLoginCodeService(email: string, code: string) {
  const user = await prisma.user.findUnique({ where: { email: email.trim().toLowerCase() } });
  if (!user) throw new Error('Código inválido');

  const rec = loginCodes.get(user.id);
  if (!rec) throw new Error('Código expirado. Solicite um novo.');
  if (Date.now() > rec.expiresAt) {
    loginCodes.delete(user.id);
    throw new Error('Código expirado. Solicite um novo.');
  }
  if (rec.attempts >= MAX_ATTEMPTS) {
    loginCodes.delete(user.id);
    throw new Error('Muitas tentativas. Solicite um novo código.');
  }

  const ok = await bcrypt.compare(code, rec.codeHash);
  if (!ok) {
    rec.attempts += 1;
    throw new Error('Código inválido.');
  }

  loginCodes.delete(user.id);
  return issueTokens(user);
}

/** Antes, reassinava o access token novo com o MESMO payload (role,
 *  accountId) do refresh token antigo — sem olhar o banco. Como o refresh
 *  token dura 7 dias, qualquer mudança de papel/setor/conta de um usuário já
 *  logado só "pegava" depois de até 7 dias (achado real: usuário promovido a
 *  ADMIN continuou sendo tratado como MANAGER escopado no setor antigo até
 *  relogar). Agora busca o usuário no banco a cada refresh — o token de
 *  acesso emitido reflete o estado atual, e como ele dura só 1h, qualquer
 *  mudança "pega" no máximo na próxima hora, sem precisar relogar. */
export async function refreshService(token: string) {
  const payload = jwt.verify(token, process.env.JWT_REFRESH_SECRET!, { algorithms: ['HS256'] }) as {
    id: string;
    accountId: string;
    role: string;
  };
  const user = await prisma.user.findUnique({ where: { id: payload.id } });
  if (!user || user.accountId !== payload.accountId) {
    throw new Error('Usuário não encontrado ou removido');
  }
  // Senha trocada depois que essa sessão começou: a sessão antiga cai.
  const issuedAt = (payload as { iat?: number }).iat;
  if (user.passwordChangedAt && issuedAt && issuedAt * 1000 < user.passwordChangedAt.getTime() - 1000) {
    throw new Error('Senha alterada — entre de novo');
  }
  const accessToken = jwt.sign(
    { id: user.id, accountId: user.accountId, role: user.role },
    process.env.JWT_SECRET!,
    { expiresIn: '1h' }
  );
  return { accessToken };
}

// ─── Esqueci minha senha ─────────────────────────────────────────────────────

const RESET_TTL_MS = 30 * 60 * 1000;
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

/**
 * Manda o link de redefinição pro e-mail do usuário. Responde igual exista
 * ou não o e-mail (não dá pra descobrir quem tem conta). No máximo 1 link por
 * minuto por usuário; o link novo invalida o anterior.
 */
export async function requestPasswordReset(email: string, frontendUrl: string): Promise<void> {
  const user = await prisma.user.findUnique({ where: { email: email.trim().toLowerCase() } });
  if (!user) return;
  if (user.passwordResetExpiresAt && user.passwordResetExpiresAt.getTime() - RESET_TTL_MS > Date.now() - 60_000) return;
  if (!isEmailConfigured()) throw new Error('O envio de e-mail do CRM não está configurado — peça pra um administrador trocar sua senha em Usuários.');

  const token = randomBytes(32).toString('hex');
  await prisma.user.update({
    where: { id: user.id },
    data: { passwordResetHash: hashToken(token), passwordResetExpiresAt: new Date(Date.now() + RESET_TTL_MS) },
  });
  const link = `${frontendUrl.replace(/\/$/, '')}/redefinir-senha?token=${token}`;
  await sendPasswordResetEmail(user.email, user.name, link);
}

export async function resetPasswordWithToken(token: string, newPassword: string): Promise<void> {
  if (!token) throw new Error('Link inválido');
  if (!newPassword || newPassword.length < 8) throw new Error('A senha nova precisa ter pelo menos 8 caracteres');
  const user = await prisma.user.findFirst({ where: { passwordResetHash: hashToken(token), passwordResetExpiresAt: { gt: new Date() } } });
  if (!user) throw new Error('Esse link expirou ou já foi usado — peça um novo em "Esqueci minha senha".');
  await prisma.user.update({
    where: { id: user.id },
    data: {
      password: await bcrypt.hash(newPassword, 10),
      passwordResetHash: null, passwordResetExpiresAt: null, passwordChangedAt: new Date(),
    },
  });
}
