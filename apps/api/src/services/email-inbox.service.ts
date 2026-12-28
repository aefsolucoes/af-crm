import crypto from 'crypto';
import net from 'net';
import { Readable } from 'stream';
import { PrismaClient, EmailAccount, EmailMessage, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { ImapFlow, FetchMessageObject, MessageStructureObject } from 'imapflow';
import nodemailer from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer';
import { sealSecret, openSecret } from '../lib/secret-box';
import { companySignatureHtml, companySignatureText } from './email.service';
import { DadosEmpresa, dadosDaConta } from '../lib/empresa';
import { emailJaEnviado, enderecosBarrados, motivoBloqueioEmail, registrarDevolucao } from './email-bounce.service';
import { EmailLink, htmlComLinks, linksDoHtml, textoComLinks } from './email-links';
import { isCommissionEmail } from './commission-email';

/**
 * Caixa de e-mail dentro do CRM (pedido do Fabio, 2026-09-24/25): a caixa da
 * empresa (comercial@, credenciais do ambiente SMTP_*) + a caixa pessoal de
 * cada colaborador. Lê por IMAP (poll a cada minuto, index.ts), envia por
 * SMTP e grava o enviado na pasta Enviados do servidor (APPEND), pra ficar
 * igual ao webmail. E-mail de/para um contato conhecido (Contact.email)
 * também entra na conversa do card como mensagem de canal EMAIL — é assim
 * que o follow-up por e-mail volta pro CRM.
 *
 * Anexos não são baixados na sincronização (só a lista); o download busca
 * direto no IMAP na hora — nada de arquivo em disco (incidentes de agosto).
 */


type Io = { to: (room: string) => { emit: (event: string, payload: unknown) => void } } | null | undefined;
export type Folder = 'INBOX' | 'SENT' | 'DRAFTS' | 'SPAM' | 'TRASH';
export const FOLDERS: Folder[] = ['INBOX', 'SENT', 'DRAFTS', 'SPAM', 'TRASH'];
type Addr = { name?: string; address?: string };
type FolderState = { uidValidity: string; lastUid: number };

const INITIAL_DAYS = 30;
const INITIAL_LIMIT = 150;
const TEXT_LIMIT = 200_000;
// Anexo no envio: o provedor (Titan) aceita ~25 MB por e-mail já codificado
// (base64 infla ~33%), então 15 MB de arquivo cabe com folga.
const MAX_ATTACHMENTS = 30; // Fabio 28/12: 10 anexos era pouco pra mandar a documentação; o limite que pesa é o de 15 MB
const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;
const HTML_LIMIT = 600_000;

// ─── Credenciais / conexão ────────────────────────────────────────────────

function passwordFor(acc: EmailAccount): string {
  if (acc.passwordEnc) return openSecret(acc.passwordEnc);
  const envPass = process.env.SMTP_PASS;
  if (!acc.userId && envPass && acc.username.toLowerCase() === (process.env.SMTP_USER || '').toLowerCase()) return envPass;
  throw new Error('Senha da caixa não configurada');
}

function imapClient(cfg: { host: string; port: number; user: string; pass: string }) {
  return new ImapFlow({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.port === 993,
    auth: { user: cfg.user, pass: cfg.pass },
    logger: false,
    connectionTimeout: 20_000,
    greetingTimeout: 15_000,
    socketTimeout: 120_000,
  } as any);
}

function smtpTransport(cfg: { host: string; port: number; user: string; pass: string }) {
  return nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.port === 465,
    auth: { user: cfg.user, pass: cfg.pass },
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
}

async function withImap<T>(acc: EmailAccount, fn: (client: ImapFlow) => Promise<T>): Promise<T> {
  const client = imapClient({ host: acc.imapHost, port: acc.imapPort, user: acc.username, pass: passwordFor(acc) });
  client.on('error', (err: Error) => console.warn(`[E-mail] IMAP ${acc.address}:`, err?.message));
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.logout().catch(() => client.close());
  }
}

const SPECIAL_USE: Record<Folder, string> = { INBOX: '\\Inbox', SENT: '\\Sent', DRAFTS: '\\Drafts', SPAM: '\\Junk', TRASH: '\\Trash' };
const FOLDER_NAMES: Record<Folder, RegExp> = {
  INBOX: /^inbox$/i,
  SENT: /^(sent|enviad|itens enviados|sent items|sent messages)/i,
  DRAFTS: /^(drafts?|rascunho)/i,
  SPAM: /^(spam|junk|lixo eletr)/i,
  TRASH: /^(trash|lixeira|deleted|itens exclu)/i,
};

/** Caminho da pasta no servidor (pela marca special-use, ou pelo nome). */
async function folderPath(client: ImapFlow, folder: Folder, boxes?: Awaited<ReturnType<ImapFlow['list']>>): Promise<string | null> {
  if (folder === 'INBOX') return 'INBOX';
  const list = boxes || await client.list();
  return list.find((b) => b.specialUse === SPECIAL_USE[folder])?.path
    || list.find((b) => FOLDER_NAMES[folder].test(b.name))?.path
    || null;
}

const sentPath = (client: ImapFlow) => folderPath(client, 'SENT');

/** Caixa da empresa: criada sozinha a partir do SMTP_* do ambiente (a
 *  senha nunca vai pro banco). IMAP deduzido do SMTP (smtp.x → imap.x) ou
 *  IMAP_HOST/IMAP_PORT se definidos. */
export async function ensureCompanyMailbox(accountId: string): Promise<void> {
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, IMAP_HOST, IMAP_PORT } = process.env;
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) return;
  const address = SMTP_USER.trim().toLowerCase();
  const exists = await prisma.emailAccount.findUnique({ where: { accountId_address: { accountId, address } } });
  if (exists) return;
  await prisma.emailAccount.create({
    data: {
      accountId, userId: null, address, displayName: 'Comercial',
      imapHost: IMAP_HOST || SMTP_HOST.replace(/^smtp\./i, 'imap.'),
      imapPort: parseInt(IMAP_PORT || '993', 10),
      smtpHost: SMTP_HOST, smtpPort: parseInt(SMTP_PORT || '587', 10),
      username: SMTP_USER,
    },
  }).catch(() => {}); // corrida entre dois pedidos: o outro já criou
}

/** Assinatura padrão (quando a caixa não tem uma própria). */
function defaultSignature(acc: { userId: string | null }, userName: string | null | undefined, e: DadosEmpresa): string {
  return acc.userId ? `${userName || ''}\n${e.nomeAssinatura}`.trim() : companySignatureText(e);
}

/** Site, e-mail e telefone da assinatura viram link clicável (pedido do
 *  Fabio). Mesma regra no preview do front (lib/signature-links.ts). */
const SIGNATURE_LINK_RE = /([\w.+-]+@[\w-]+(?:\.[\w-]+)+)|(https?:\/\/[^\s<]+|(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|br|io|app|site|online)(?:\.br)?(?:\/[^\s<]*)?)|(\(?\d{2}\)?\s?\d[\d.\s-]{7,}\d)/gi;
const LINK_STYLE = 'color:#3b82f6;text-decoration:none';

function linkifySignatureLine(line: string): string {
  // Linha que fala em WhatsApp: o número abre conversa no WhatsApp (wa.me)
  // em vez de ligar — o número da API Oficial não recebe ligação comum.
  const whatsapp = /whats\s*app|wpp|zap/i.test(line);
  return escapeHtml(line).replace(SIGNATURE_LINK_RE, (m, email, url, phone) => {
    if (email) return `<a href="mailto:${email}" style="${LINK_STYLE}">${email}</a>`;
    if (url) return `<a href="${/^https?:/i.test(url) ? url : `https://${url}`}" style="${LINK_STYLE}">${url}</a>`;
    if (phone) {
      const digits = phone.replace(/\D/g, '');
      const full = digits.length <= 11 ? `55${digits}` : digits;
      return `<a href="${whatsapp ? `https://wa.me/${full}` : `tel:+${full}`}" style="${LINK_STYLE}">${phone}</a>`;
    }
    return m;
  });
}

/** Assinatura em HTML: 1ª linha em destaque, as outras menores — mesmo
 *  visual da assinatura institucional que já existia. */
function signatureHtml(text: string): string {
  const lines = text.replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return '';
  const [first, ...rest] = lines;
  return `<div style="margin:28px 0 0;border-left:3px solid #3b82f6;padding-left:14px">
    <p style="font-size:13px;font-weight:700;color:#0d2545;margin:0 0 6px">${escapeHtml(first)}</p>
    ${rest.map((l) => `<p style="font-size:12px;color:#475569;margin:0 0 3px">${linkifySignatureLine(l)}</p>`).join('')}
  </div>`;
}

/** Caixas que o usuário enxerga: a da empresa + a dele. */
export async function listVisibleEmailAccounts(accountId: string, userId: string) {
  await ensureCompanyMailbox(accountId);
  const me = await prisma.user.findUnique({ where: { id: userId }, select: { name: true } });
  const accounts = await prisma.emailAccount.findMany({
    where: { accountId, OR: [{ userId: null }, { userId }] },
    orderBy: [{ userId: 'asc' }, { createdAt: 'asc' }],
    select: { id: true, userId: true, address: true, displayName: true, imapHost: true, imapPort: true, smtpHost: true, smtpPort: true, lastSyncAt: true, lastError: true, signature: true },
  });
  const unread = await prisma.emailMessage.groupBy({
    by: ['emailAccountId'],
    where: { emailAccountId: { in: accounts.map((a) => a.id) }, folder: 'INBOX', seen: false },
    _count: { _all: true },
  });
  const empresa = await dadosDaConta(accountId);
  return accounts.map((a) => ({
    ...a,
    shared: !a.userId,
    unread: unread.find((u) => u.emailAccountId === a.id)?._count._all || 0,
    defaultSignature: defaultSignature(a, me?.name, empresa),
  }));
}

/** Pessoal: só o dono edita. Empresa: só admin (vale pra todo mundo). */
export async function updateMailboxSignature(accountId: string, user: { id: string; role: string }, id: string, signature: string) {
  const acc = await prisma.emailAccount.findFirst({ where: { id, accountId, OR: [{ userId: null }, { userId: user.id }] } });
  if (!acc) throw new Error('Caixa não encontrada');
  if (!acc.userId && user.role !== 'ADMIN') throw new Error('Só o administrador muda a assinatura da caixa da empresa');
  const text = signature.replace(/\r/g, '').trim().slice(0, 1000);
  await prisma.emailAccount.update({ where: { id }, data: { signature: text || null } });
}

export async function getVisibleEmailAccount(accountId: string, userId: string, id: string) {
  return prisma.emailAccount.findFirst({ where: { id, accountId, OR: [{ userId: null }, { userId }] } });
}

/** Caixas pelas quais a pessoa pode MANDAR/responder (Fabio 18/11: "preciso que o CRM consiga responder e-mails por qualquer caixa de e-mail"):
 *  a da empresa e a própria; o administrador, qualquer caixa ligada ao CRM (inclusive a pessoal de outro usuário). Ler a caixa (página E-mail)
 *  continua só em listVisibleEmailAccounts. */
export async function listSendableEmailAccounts(accountId: string, user: { id: string; role: string }) {
  if (user.role !== 'ADMIN') return (await listVisibleEmailAccounts(accountId, user.id)).map((a) => ({ ...a, ownerName: null as string | null }));
  await ensureCompanyMailbox(accountId);
  const accounts = await prisma.emailAccount.findMany({
    where: { accountId },
    orderBy: [{ userId: 'asc' }, { createdAt: 'asc' }],
    select: { id: true, userId: true, address: true, displayName: true, smtpHost: true, smtpPort: true, lastSyncAt: true, lastError: true, signature: true, user: { select: { name: true } } },
  });
  const me = await prisma.user.findUnique({ where: { id: user.id }, select: { name: true } });
  const empresa = await dadosDaConta(accountId);
  return accounts.map(({ user: dono, ...a }) => ({
    ...a,
    shared: !a.userId,
    ownerName: a.userId && a.userId !== user.id ? dono?.name || null : null,
    // Quem escreve é quem está logado: sem assinatura gravada na caixa, vai o nome dele.
    defaultSignature: defaultSignature(a, me?.name, empresa),
  }));
}

export async function getSendableEmailAccount(accountId: string, user: { id: string; role: string }, id: string) {
  if (user.role === 'ADMIN') return prisma.emailAccount.findFirst({ where: { id, accountId } });
  return getVisibleEmailAccount(accountId, user.id, id);
}

/** Conecta (ou reconecta) a caixa pessoal do usuário — testa IMAP e SMTP
 *  antes de salvar, pra não guardar senha errada. */
export async function connectPersonalMailbox(params: {
  accountId: string; userId: string; address: string; password: string; displayName?: string | null;
  imapHost?: string | null; imapPort?: number | null; smtpHost?: string | null; smtpPort?: number | null;
}) {
  const address = params.address.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)) throw new Error('E-mail inválido');
  if (!params.password) throw new Error('Informe a senha do e-mail');
  const domain = address.split('@')[1];
  const imapHost = (params.imapHost || '').trim() || 'imap.titan.email';
  const smtpHost = (params.smtpHost || '').trim() || 'smtp.titan.email';
  const imapPort = params.imapPort || 993;
  const smtpPort = params.smtpPort || 587;

  const taken = await prisma.emailAccount.findUnique({ where: { accountId_address: { accountId: params.accountId, address } } });
  if (taken && taken.userId !== params.userId) {
    throw new Error(taken.userId ? 'Esse e-mail já está conectado por outra pessoa' : 'Essa é a caixa da empresa — ela já aparece pra todo mundo');
  }

  const imap = imapClient({ host: imapHost, port: imapPort, user: address, pass: params.password });
  try {
    await imap.connect();
    await imap.logout();
  } catch (err: any) {
    throw new Error(`Não consegui entrar no e-mail (IMAP ${imapHost}): ${err?.responseText || err?.message || 'erro'}. Confira a senha${domain.includes('gmail') ? ' — no Gmail precisa ser uma "senha de app"' : ''}.`);
  }
  try {
    await smtpTransport({ host: smtpHost, port: smtpPort, user: address, pass: params.password }).verify();
  } catch (err: any) {
    throw new Error(`Entrou pra ler, mas o envio falhou (SMTP ${smtpHost}:${smtpPort}): ${err?.message || 'erro'}`);
  }

  // Uma caixa pessoal por usuário: conectar outra substitui a anterior.
  await prisma.emailAccount.deleteMany({ where: { accountId: params.accountId, userId: params.userId, NOT: { address } } });
  const data = {
    displayName: params.displayName?.trim() || null, imapHost, imapPort, smtpHost, smtpPort,
    username: address, passwordEnc: sealSecret(params.password), lastError: null,
  };
  return taken
    ? prisma.emailAccount.update({ where: { id: taken.id }, data })
    : prisma.emailAccount.create({ data: { ...data, accountId: params.accountId, userId: params.userId, address } });
}

export async function disconnectPersonalMailbox(accountId: string, userId: string, id: string) {
  const { count } = await prisma.emailAccount.deleteMany({ where: { id, accountId, userId } });
  if (!count) throw new Error('Só dá pra desconectar a sua própria caixa');
}

// ─── Conteúdo ─────────────────────────────────────────────────────────────

function walkStructure(node: MessageStructureObject | undefined, out: { text?: string; html?: string; attachments: { part: string; filename: string; contentType: string; size: number; inline?: boolean }[] }) {
  if (!node) return out;
  if (node.childNodes?.length) {
    for (const child of node.childNodes) walkStructure(child, out);
    return out;
  }
  const part = node.part || '1';
  const type = (node.type || '').toLowerCase();
  const filename = node.dispositionParameters?.filename || node.parameters?.name;
  const isAttachment = node.disposition === 'attachment' || (!!filename && !type.startsWith('text/'));
  if (isAttachment) {
    // Imagem embutida no corpo (cid: — assinatura, banner do banco): marca `inline` pra conversa não mostrar como anexo (Fabio 03/11, Rodrigo: os banners da assinatura repetiam a cada resposta).
    const inline = node.disposition !== 'attachment' && (node.disposition === 'inline' || !!node.id);
    out.attachments.push({ part, filename: filename || 'anexo', contentType: type, size: node.size || 0, ...(inline ? { inline: true } : {}) });
  } else if (type === 'text/plain' && !out.text) {
    out.text = part;
  } else if (type === 'text/html' && !out.html) {
    out.html = part;
  }
  return out;
}

async function readStream(stream: Readable, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (total < limit) chunks.push(buf.subarray(0, limit - total));
    total += buf.length;
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Só a parte nova da resposta — corta o histórico citado ("Em ... escreveu:",
 *  "On ... wrote:", linhas com ">", "-----Original Message-----"). */
export function stripQuoted(text: string): string {
  const lines = text.replace(/\r/g, '').split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const joined = `${line} ${lines[i + 1] || ''}`;
    if (/^\s*>/.test(line)) break;
    if (/^-{2,}\s*(original message|mensagem original|forwarded message|mensagem encaminhada)/i.test(line.trim())) break;
    if (/^(em|on)\s.+(escreveu|wrote):?\s*$/i.test(line.trim()) || /^(em|on)\s.{10,200}(escreveu|wrote):/i.test(joined.trim())) break;
    if (/^de:\s.+@/i.test(line.trim()) && i > 0) break;
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function parseReferences(headers?: Buffer): string | null {
  if (!headers) return null;
  const m = headers.toString('utf8').replace(/\r?\n[ \t]+/g, ' ').match(/^references:\s*(.+)$/im);
  return m ? m[1].trim().slice(0, 4000) : null;
}

const addrList = (list?: Addr[]) => (list || []).filter((a) => a.address).map((a) => ({ name: a.name || null, address: a.address!.toLowerCase() }));

// ─── Vínculo com o card ─────────────────────────────────────────────────────

/** Banco / sistema que escreve sobre VÁRIOS clientes do mesmo endereço (Inter, no-reply...): vincular um e-mail desses a um card na mão NÃO pode virar
 *  "todo e-mail desse remetente é desse card" (Antônio Claudir, 14/10: 54 e-mails do Inter sobre outros clientes caíram no card dele). */
const INSTITUTIONAL_SENDER = /@([a-z0-9-]+\.)*(inter\.co|bancointer\.com\.br|creditas\.(com|com\.br|io)|santander\.com\.br|bradesco\.com\.br|caixa\.gov\.br|credimorar\.com\.br)$/i;
const SYSTEM_SENDER = /^(no-?reply|nao-?responda|do-?not-?reply|mailer-daemon|postmaster)[^@]*@/i;
export const isInstitutionalSender = (address: string) => INSTITUTIONAL_SENDER.test(address) || SYSTEM_SENDER.test(address);

async function findLeadFor(accountId: string, addresses: string[], inReplyTo: string | null, ownAddresses: Set<string>): Promise<string | null> {
  if (inReplyTo) {
    const parent = await prisma.emailMessage.findFirst({ where: { messageId: inReplyTo, leadId: { not: null }, emailAccount: { accountId } }, select: { leadId: true } });
    if (parent?.leadId) return parent.leadId;
  }
  const { SITE_FORM_SENDERS } = require('./site-proposal-email.service') as typeof import('./site-proposal-email.service');
  for (const address of addresses) {
    if (!address || ownAddresses.has(address) || SITE_FORM_SENDERS.has(address)) continue;
    // Banco/sistema nunca é o cliente, mesmo que o endereço tenha parado no contato do card (Fabio 16/11: contato do Alexandro = luana.aranda@inter.co,
    // e todo e-mail da Luana — Ailon, Robison — caía na conversa dele). E-mail de banco vai pro card pelo fio ou pelo leitor do banco (inter-email).
    if (isInstitutionalSender(address)) continue;
    const lead = await prisma.lead.findFirst({
      where: { accountId, isGroup: false, contact: { email: { equals: address, mode: 'insensitive' } } },
      orderBy: [{ archived: 'asc' }, { updatedAt: 'desc' }],
      select: { id: true },
    });
    if (lead) return lead.id;
    // Remetente que alguém já vinculou a um card na mão ("Vincular a um card").
    const remembered = await prisma.emailMessage.findFirst({
      where: { leadId: { not: null }, emailAccount: { accountId }, OR: [{ fromAddress: address }, { folder: 'SENT', toList: { array_contains: [{ address }] } }] },
      orderBy: { date: 'desc' },
      select: { leadId: true },
    });
    if (remembered?.leadId) return remembered.leadId;
  }
  return null;
}

/** Quem mandou, pra quem e os anexos de cada e-mail da CONVERSA do card (Fabio 30/10: "não está vindo o remetente nos e-mails vinculados ao card; precisa aparecer o anexo e quem enviou").
 *  A mensagem da conversa guarda só assunto + texto; o resto está no e-mail original (EmailMessage, mesmo Message-ID). O mesmo e-mail pode estar em mais de uma caixa: vale o ligado a este card
 *  e, entre eles, o que tem anexo pra baixar. */
/** Anexos que aparecem no balão da conversa: sem as imagens da assinatura/corpo do e-mail (banners que se repetem a cada resposta — Fabio 03/11) e sem repetidos.
 *  Imagem pequena (< 300 KB) embutida no corpo (`inline`) ou com nome de imagem embutida do Outlook ("image001.png", leituras antigas sem a marca) fica de fora; foto grande continua. */
export function anexosDeVerdade<T extends { filename?: string; contentType?: string; size?: number; inline?: boolean }>(lista: T[]): T[] {
  const vistos = new Set<string>();
  return lista.filter((a) => {
    if (!a?.filename) return false;
    const img = /^image\//i.test(a.contentType || '') || /\.(png|jpe?g|gif|bmp|webp)$/i.test(a.filename);
    const pequena = !a.size || a.size < 300 * 1024;
    if (img && pequena && (a.inline || /^(image\d{3,}|outlook-[\w-]+|~wrl\d+)\.(png|jpe?g|gif|bmp)$/i.test(a.filename))) return false;
    const k = `${a.filename.toLowerCase()}|${a.size || 0}`;
    if (vistos.has(k)) return false;
    vistos.add(k);
    return true;
  });
}

export type EmailMeta = { fromName: string | null; fromAddress: string | null; to: Addr[]; cc: Addr[]; attachments: { part: string | null; filename: string; contentType?: string; size?: number }[] };
export async function emailMetaFor(accountId: string, leadId: string, messageIds: string[]): Promise<Map<string, EmailMeta>> {
  const out = new Map<string, EmailMeta>();
  const ids = [...new Set(messageIds.filter(Boolean))];
  if (!ids.length) return out;
  const rows = await prisma.emailMessage.findMany({
    where: { messageId: { in: ids }, emailAccount: { accountId } },
    select: { messageId: true, leadId: true, fromName: true, fromAddress: true, toList: true, ccList: true, attachments: true },
  });
  const nota = (r: (typeof rows)[number]) => (r.leadId === leadId ? 2 : 0) + (((r.attachments as any[] | null) || []).some((a) => a?.part) ? 1 : 0);
  for (const r of rows.sort((a, b) => nota(b) - nota(a))) {
    if (!r.messageId || out.has(r.messageId)) continue;
    out.set(r.messageId, {
      fromName: r.fromName, fromAddress: r.fromAddress,
      to: ((r.toList as unknown as Addr[] | null) || []), cc: ((r.ccList as unknown as Addr[] | null) || []),
      attachments: anexosDeVerdade((r.attachments as any[] | null) || []).map((a) => ({ part: a.part || null, filename: String(a.filename), contentType: a.contentType, size: a.size })),
    });
  }
  return out;
}

/** Links do HTML dos e-mails da conversa cujo texto ficou sem endereço (e-mails que chegaram antes de 14/11: o "Clique aqui" perdia o href ao virar
 *  texto). A Inbox mostra "Clique aqui (https://…)" sem regravar a mensagem. Guardado em memória por e-mail (o HTML só é lido uma vez por e-mail). */
const linksCache = new Map<string, EmailLink[]>();
export async function emailLinksFor(accountId: string, messageIds: string[]): Promise<Map<string, EmailLink[]>> {
  const out = new Map<string, EmailLink[]>();
  const ids = [...new Set(messageIds.filter(Boolean))];
  const faltam = ids.filter((id) => !linksCache.has(id));
  if (faltam.length) {
    const rows = await prisma.emailMessage.findMany({ where: { messageId: { in: faltam }, emailAccount: { accountId } }, select: { messageId: true, htmlBody: true } });
    for (const id of faltam) {
      const html = rows.find((r) => r.messageId === id && r.htmlBody)?.htmlBody;
      linksCache.set(id, html ? linksDoHtml(html) : []);
    }
    while (linksCache.size > 5000) linksCache.delete(linksCache.keys().next().value as string);
  }
  for (const id of ids) { const l = linksCache.get(id); if (l?.length) out.set(id, l); }
  return out;
}

/** Anexo de um e-mail da CONVERSA do card (botão no balão da Inbox): acha o e-mail original pela mensagem e baixa a parte pelo IMAP. */
export async function conversationEmailAttachment(accountId: string, messageId: string, part: string) {
  const m = await prisma.message.findFirst({ where: { id: messageId, channel: 'EMAIL', lead: { accountId } }, select: { leadId: true, externalId: true } });
  if (!m?.externalId) return null;
  const rows = await prisma.emailMessage.findMany({ where: { messageId: m.externalId, emailAccount: { accountId } }, include: { emailAccount: true } });
  const row = rows.sort((a, b) => (b.leadId === m.leadId ? 1 : 0) - (a.leadId === m.leadId ? 1 : 0)).find((r) => ((r.attachments as any[] | null) || []).some((a) => a?.part === part));
  if (!row) return null;
  const listed = ((row.attachments as any[]) || []).find((a) => a?.part === part);
  return { acc: row.emailAccount, msg: row, listed };
}

/** Põe o e-mail na conversa do card (aparece na Inbox como "Recebido por e-mail"). Devolve a mensagem criada (ou undefined se já estava lá). `noPush`: quem chama já avisou por push. */
export async function addToConversation(params: {
  accountId: string; leadId: string; direction: 'INBOUND' | 'OUTBOUND'; subject: string | null; body: string;
  messageId: string | null; date: Date; sentByUserId?: string | null; notify: boolean; io: Io; fromLabel?: string; noPush?: boolean; markRead?: boolean;
}) {
  const { accountId, leadId, direction, messageId, io } = params;
  if (messageId) {
    const dup = await prisma.message.findFirst({ where: { leadId, channel: 'EMAIL', externalId: messageId }, select: { id: true } });
    if (dup) return undefined;
  }
  const body = params.body.slice(0, 6000);
  const message = await prisma.message.create({
    data: {
      content: `📧 ${params.subject || '(sem assunto)'}\n\n${body}`,
      direction, channel: 'EMAIL', leadId, externalId: messageId || undefined, status: 'SENT',
      read: direction === 'OUTBOUND' || !params.notify || !!params.markRead, createdAt: params.date,
      sentByUserId: params.sentByUserId || undefined,
    },
    include: { sentBy: { select: { id: true, name: true } } },
  });
  if (!params.notify || !io) return message;
  const meta = messageId ? (await emailMetaFor(accountId, leadId, [messageId]).catch(() => null))?.get(messageId) : undefined;
  const comMeta = meta ? { ...message, email: meta } : message;
  io.to(`lead:${leadId}`).emit('new_message', comMeta);
  io.to(`account_${accountId}`).emit('new_notification', { leadId, message: comMeta });
  if (direction === 'INBOUND' && !params.noPush) {
    const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { name: true } });
    const { sendPushToAccount } = require('./push.service') as typeof import('./push.service');
    sendPushToAccount(accountId, { title: `📧 ${lead?.name || params.fromLabel || 'E-mail'}`, body: params.subject || body.slice(0, 120), leadId }).catch(() => {});
  }
  return message;
}

// ─── Sincronização ────────────────────────────────────────────────────────

async function storeFetched(acc: EmailAccount, client: ImapFlow, folder: Folder, msg: FetchMessageObject, opts: { initial: boolean; ownAddresses: Set<string>; io: Io }) {
  const env = msg.envelope || ({} as any);
  const messageId: string | null = env.messageId || null;

  // O que o próprio CRM gravou antes do servidor (enviado, rascunho, e-mail
  // movido sem o uid novo) já está no banco sem uid — só completa o uid.
  if (messageId) {
    const mine = await prisma.emailMessage.findFirst({ where: { emailAccountId: acc.id, folder, messageId, uid: null } });
    if (mine) {
      // Anexos enviados pelo CRM só ganham o "endereço" (part) pra download
      // depois que a cópia aparece em Enviados no servidor.
      const found = walkStructure(msg.bodyStructure, { attachments: [] }).attachments;
      await prisma.emailMessage.update({
        where: { id: mine.id },
        data: { uid: msg.uid, ...(found.length ? { attachments: found as unknown as Prisma.InputJsonValue } : {}) },
      }).catch(() => {});
      return;
    }
  }
  const already = await prisma.emailMessage.findUnique({ where: { emailAccountId_folder_uid: { emailAccountId: acc.id, folder, uid: msg.uid } }, select: { id: true } });
  if (already) return;

  const parts = walkStructure(msg.bodyStructure, { attachments: [] });
  let textBody: string | null = null;
  let htmlBody: string | null = null;
  try {
    // imapflow 2.1+ tipa o conteúdo como opcional (parte inexistente) — o
    // deploy de 27/09 quebrou no build por isso.
    if (parts.text) {
      const dl = await client.download(String(msg.uid), parts.text, { uid: true, maxBytes: TEXT_LIMIT });
      if (dl?.content) textBody = await readStream(dl.content, TEXT_LIMIT);
    }
    if (parts.html) {
      const dl = await client.download(String(msg.uid), parts.html, { uid: true, maxBytes: HTML_LIMIT });
      if (dl?.content) htmlBody = await readStream(dl.content, HTML_LIMIT);
    }
  } catch (err: any) {
    console.warn(`[E-mail] ${acc.address} uid ${msg.uid}: corpo não baixou:`, err?.message);
  }
  const plainBase = textBody || (htmlBody ? htmlToText(htmlBody) : '');
  // Endereço dos links do HTML junto do texto ("Clique aqui (https://…)") pra conversa do card/IA (Fabio 14/11, e-mail do Inter do Pedro Francisco); a prévia da lista fica sem.
  const plain = textBody ? textoComLinks(textBody, htmlBody) : (htmlBody ? htmlToText(htmlComLinks(htmlBody)) : '');
  const fresh = stripQuoted(plain) || plain;
  const freshBase = stripQuoted(plainBase) || plainBase;
  const attachedNote = parts.attachments.length ? `\n\n📎 ${parts.attachments.map((a) => a.filename).join(', ')}` : '';

  const from = addrList(env.from)[0] || null;
  const to = addrList(env.to);
  const cc = addrList(env.cc);
  const date = env.date ? new Date(env.date) : (msg.internalDate ? new Date(msg.internalDate as any) : new Date());
  // Só Entrada e Enviados vão pra conversa do card (spam/lixeira/rascunho não).
  const convo = folder === 'INBOX' || folder === 'SENT';
  const counterparts = folder === 'INBOX' ? (from ? [from.address] : []) : [...to, ...cc].map((a) => a.address);
  // E-mail de comissão (NF, pagamento, demonstrativo) fica só na caixa: não liga a card nenhum, nem pelo fio, nem pelo leitor do Inter/Creditas (Fabio 18/11, commission-email.ts).
  const comissao = convo && isCommissionEmail({ subject: env.subject, text: fresh });
  let leadId = convo && !comissao ? await findLeadFor(acc.accountId, counterparts, env.inReplyTo || null, opts.ownAddresses) : null;

  const row = await prisma.emailMessage.create({
    data: {
      emailAccountId: acc.id, folder, uid: msg.uid, messageId, inReplyTo: env.inReplyTo || null,
      references: parseReferences(msg.headers as Buffer | undefined),
      fromName: from?.name || null, fromAddress: from?.address || null,
      toList: to as unknown as Prisma.InputJsonValue, ccList: cc as unknown as Prisma.InputJsonValue,
      subject: env.subject || null, date,
      snippet: freshBase.replace(/\s+/g, ' ').slice(0, 200) || null,
      textBody, htmlBody,
      attachments: parts.attachments as unknown as Prisma.InputJsonValue,
      seen: folder === 'SENT' || folder === 'DRAFTS' || (msg.flags ? msg.flags.has('\\Seen') : false),
      leadId,
    },
  }).catch((err) => { if (err?.code !== 'P2002') throw err; return null; });

  // Devolução de e-mail: guarda quem voltou e por quê, pro CRM não insistir (Fabio 09/11, email-bounce.service).
  if (row && folder === 'INBOX' && from && /^mailer-daemon@/i.test(from.address)) {
    await registrarDevolucao(acc.accountId, textBody || '', date).catch((err) => console.warn('[Devolução e-mail] falhou:', err?.message));
  }

  // Creditas pedindo a Autorização SCR Bacen assinada: acha o card pelo CPF do texto, liga o e-mail e dispara o fluxo (creditas-scr.service).
  if (row && folder === 'INBOX' && from && !comissao && /@([a-z0-9-]+\.)*creditas\.(com|com\.br|io)$/i.test(from.address)) {
    const { handleCreditasScrEmail } = require('./creditas-scr.service') as typeof import('./creditas-scr.service');
    const tratado = await handleCreditasScrEmail(acc, row, opts.io as any).catch((err) => { console.warn('[Creditas SCR] falhou:', err?.message); return false; });
    if (tratado) return;
  }

  // RI Digital avisando que o cartório respondeu o pedido de certidão: libera a conferência/download na hora (certidao.service).
  if (row && folder === 'INBOX' && from && /@([a-z0-9-]+\.)*(ridigital|onr)\.org\.br$/i.test(from.address) && !opts.initial) {
    const { certidaoEmailArrived } = require('./certidao.service') as typeof import('./certidao.service');
    await certidaoEmailArrived(prisma, { accountId: acc.accountId, subject: env.subject || null, text: textBody || htmlToText(htmlBody || '') }).catch((err) => console.warn('[Certidão e-mail] falhou:', err?.message));
  }

  // Inter escrevendo sobre UM cliente (engajamento automático, vistoria, pendência): liga só este e-mail ao card pelo nº da proposta/nome, nota + push (inter-email.service).
  if (row && folder === 'INBOX' && from && !comissao && /@([a-z0-9-]+\.)*(inter\.co|bancointer\.com\.br)$/i.test(from.address) && !opts.initial && Date.now() - date.getTime() < 48 * 3_600_000) {
    const { handleInterEmail } = require('./inter-email.service') as typeof import('./inter-email.service');
    const ligou = await handleInterEmail(acc, { id: row.id, subject: env.subject || null, textBody, htmlBody, fromAddress: from.address, date }, opts.io as any).catch((err) => { console.warn('[Inter e-mail] falhou:', err?.message); return false; });
    // O card que o leitor do Inter escolheu (proposta/CPF/nome) vale no lugar do card do fio: o e-mail entra numa conversa só (Fabio 16/11: o do Ailon entrou no Ailon E no Alexandro).
    if (ligou === true) leadId = (await prisma.emailMessage.findUnique({ where: { id: row.id }, select: { leadId: true } }).catch(() => null))?.leadId || leadId;
    // O e-mail diz quem é o cliente (proposta/nome completo/CPF) e nenhum card bate — nem o do fio: fica sem card (a equipe recebeu o aviso).
    else if (ligou === 'SEM_CARD') {
      leadId = null;
      await prisma.emailMessage.update({ where: { id: row.id }, data: { leadId: null } }).catch(() => {});
    }
  }

  // Proposta preenchida no site (FormSubmit) → vai pro card do cliente.
  const { SITE_FORM_SENDERS, handleSiteProposalEmail } = require('./site-proposal-email.service') as typeof import('./site-proposal-email.service');
  if (row && folder === 'INBOX' && from && SITE_FORM_SENDERS.has(from.address)) {
    const fresh = !opts.initial && Date.now() - date.getTime() < 48 * 60 * 60 * 1000;
    await handleSiteProposalEmail(acc.accountId, row, opts.io, fresh).catch((err) => console.warn('[Proposta e-mail] falhou:', err?.message));
    return;
  }

  if (leadId) {
    const conv = await addToConversation({
      accountId: acc.accountId, leadId, direction: folder === 'INBOX' ? 'INBOUND' : 'OUTBOUND',
      subject: env.subject || null, body: `${fresh}${attachedNote}`, messageId, date,
      notify: !opts.initial && folder === 'INBOX', io: opts.io, fromLabel: from?.name || from?.address,
    });
    // Cliente mandou o documento por LINK de compartilhamento no e-mail (Fabio 03/11): o CRM baixa e anexa na mensagem do e-mail (vai pra pasta como anexo comum).
    if (conv && folder === 'INBOX' && !opts.initial && from && !isInstitutionalSender(from.address)) {
      const { importShareLinks, textoDoEmail } = require('./share-link.service') as typeof import('./share-link.service');
      textoDoEmail(messageId, conv.content).then((texto) => importShareLinks({ accountId: acc.accountId, leadId, messageId: conv.id, text: texto, io: opts.io }))
        .catch((err: any) => console.warn('[Link compartilhado e-mail] falhou:', err?.message));
      // Documentação ZIPADA por e-mail (Fabio 12/11): o CRM baixa o .zip do e-mail, abre e anexa cada PDF/imagem nesta mensagem (vai pra pasta e pra conferência).
      if (parts.attachments.some((a) => /\.(zip|rar|7z)$/i.test(a.filename) || /zip|rar|7z/i.test(a.contentType))) {
        const { extrairZipsDoEmail } = require('./zip-attachment.service') as typeof import('./zip-attachment.service');
        extrairZipsDoEmail({ accountId: acc.accountId, leadId, messageId: conv.id, io: opts.io }).catch((err: any) => console.warn('[Zip e-mail] falhou:', err?.message));
      }
    }
    // Banco pedindo certidões (Fabio 04/11): só SUGERE o botão "Emitir certidões" (nota + push) — a extensão emite quando a equipe clica.
    if (conv && folder === 'INBOX' && !opts.initial && from && isInstitutionalSender(from.address) && Date.now() - date.getTime() < 48 * 3_600_000) {
      const { sugerirCertidoesPorEmail } = require('./certidoes-pessoais.service') as typeof import('./certidoes-pessoais.service');
      await sugerirCertidoesPorEmail(acc.accountId, leadId, `${env.subject || ''}\n${fresh}`).catch((err) => console.warn('[Certidões e-mail] falhou:', err?.message));
    }
  }
  // Cliente diz POR E-MAIL que não tem interesse → Perdido (Fabio 15/10). Só e-mail novo (não a primeira sincronização) e nunca de banco/sistema.
  if (leadId && row && folder === 'INBOX' && !opts.initial && from && !isInstitutionalSender(from.address) && Date.now() - date.getTime() < 48 * 3_600_000) {
    const { maybeMarkLostByEmail } = require('./no-interest.service') as typeof import('./no-interest.service');
    await maybeMarkLostByEmail(acc.accountId, leadId, fresh, opts.io as any).catch((err) => console.warn('[Sem interesse e-mail] falhou:', err?.message));
  }
}

async function syncFolder(acc: EmailAccount, client: ImapFlow, folder: Folder, path: string, state: Record<string, FolderState>, ownAddresses: Set<string>, io: Io) {
  const lock = await client.getMailboxLock(path);
  try {
    const box = client.mailbox;
    if (!box) return;
    const uidValidity = String(box.uidValidity);
    let st = state[folder];
    let range: string;
    let initial = false;
    if (!st || st.uidValidity !== uidValidity) {
      // Primeira vez (ou a pasta foi recriada no servidor): só o recente.
      initial = true;
      if (st) await prisma.emailMessage.deleteMany({ where: { emailAccountId: acc.id, folder, uid: { not: null } } });
      const since = new Date(Date.now() - INITIAL_DAYS * 24 * 60 * 60 * 1000);
      const found = await client.search({ since }, { uid: true });
      const uids = (Array.isArray(found) ? found : []).slice(-INITIAL_LIMIT);
      st = { uidValidity, lastUid: Math.max(0, (box.uidNext || 1) - 1) };
      state[folder] = st;
      if (!uids.length) return;
      range = uids.join(',');
    } else {
      if ((box.uidNext || 0) - 1 <= st.lastUid) return; // nada novo
      range = `${st.lastUid + 1}:*`;
    }

    // Busca os cabeçalhos primeiro e só depois baixa os corpos — o imapflow
    // não deixa rodar outro comando no meio do fetch.
    const fetched: FetchMessageObject[] = [];
    for await (const msg of client.fetch(range, { uid: true, envelope: true, flags: true, bodyStructure: true, internalDate: true, size: true, headers: ['references'] }, { uid: true })) {
      if (!initial && msg.uid <= st.lastUid) continue; // "N:*" devolve o último mesmo sem novos
      fetched.push(msg);
    }
    fetched.sort((a, b) => a.uid - b.uid);
    for (const msg of fetched) {
      // Um e-mail com problema não pode travar a caixa (senão ele seria
      // tentado de novo pra sempre e nada depois dele entraria).
      await storeFetched(acc, client, folder, msg, { initial, ownAddresses, io })
        .catch((err) => console.warn(`[E-mail] ${acc.address} ${folder} uid ${msg.uid} ignorado:`, err?.message));
      if (msg.uid > st.lastUid) st.lastUid = msg.uid;
    }

    // Espelha o que saiu da pasta no servidor (apagado/movido no webmail ou
    // no celular). Se a busca falhar, não mexe em nada — melhor sobrar que sumir.
    const all = await client.search({ all: true }, { uid: true });
    if (Array.isArray(all) && (all.length > 0 || box.exists === 0)) {
      const present = new Set(all);
      const rows = await prisma.emailMessage.findMany({ where: { emailAccountId: acc.id, folder, uid: { not: null } }, select: { id: true, uid: true } });
      const gone = rows.filter((r) => !present.has(r.uid!)).map((r) => r.id);
      if (gone.length) await prisma.emailMessage.deleteMany({ where: { id: { in: gone } } });
    }
  } finally {
    lock.release();
  }
}

export async function syncEmailAccount(acc: EmailAccount, io: Io): Promise<void> {
  const state = { ...((acc.syncState as unknown as Record<string, FolderState>) || {}) };
  const own = await prisma.emailAccount.findMany({ where: { accountId: acc.accountId }, select: { address: true } });
  const ownAddresses = new Set(own.map((o) => o.address.toLowerCase()));
  try {
    await withImap(acc, async (client) => {
      const boxes = await client.list();
      for (const folder of FOLDERS) {
        const path = await folderPath(client, folder, boxes);
        if (path) await syncFolder(acc, client, folder, path, state, ownAddresses, io);
      }
    });
    await prisma.emailAccount.update({ where: { id: acc.id }, data: { syncState: state as unknown as Prisma.InputJsonValue, lastSyncAt: new Date(), lastError: null } });
  } catch (err: any) {
    const msg = String(err?.responseText || err?.message || err).slice(0, 300);
    await prisma.emailAccount.update({ where: { id: acc.id }, data: { syncState: state as unknown as Prisma.InputJsonValue, lastError: msg } }).catch(() => {});
    throw err;
  }
}

let syncRunning = false;
/** Poll de todas as caixas (index.ts, a cada minuto). Nunca sobrepõe rodadas. */
export async function syncAllEmailAccounts(io: Io): Promise<void> {
  if (syncRunning) return;
  syncRunning = true;
  try {
    const accounts = await prisma.account.findMany({ select: { id: true } });
    for (const a of accounts) await ensureCompanyMailbox(a.id);
    const boxes = await prisma.emailAccount.findMany();
    for (const acc of boxes) {
      await syncEmailAccount(acc, io).catch((err) => console.warn(`[E-mail] Sync ${acc.address}:`, err?.responseText || err?.message));
    }
    if (boxes.length && io) {
      for (const a of accounts) io.to(`account_${a.id}`).emit('email_synced', {});
    }
  } finally {
    syncRunning = false;
  }
}

// ─── Leitura / envio ─────────────────────────────────────────────────────────

export async function listEmailMessages(emailAccountId: string, folder: Folder, opts: { q?: string; before?: string; take?: number }) {
  const q = opts.q?.trim();
  return prisma.emailMessage.findMany({
    where: {
      emailAccountId, folder,
      ...(opts.before ? { date: { lt: new Date(opts.before) } } : {}),
      ...(q ? { OR: [
        { subject: { contains: q, mode: 'insensitive' } },
        { fromAddress: { contains: q, mode: 'insensitive' } },
        { fromName: { contains: q, mode: 'insensitive' } },
        { snippet: { contains: q, mode: 'insensitive' } },
      ] } : {}),
    },
    orderBy: { date: 'desc' },
    take: Math.min(opts.take || 50, 100),
    select: {
      id: true, folder: true, fromName: true, fromAddress: true, toList: true, subject: true, date: true,
      snippet: true, seen: true, attachments: true, leadId: true, lead: { select: { id: true, name: true } },
    },
  });
}

/** Abre o e-mail: devolve o corpo e marca como lido (no CRM e no servidor). */
export async function openEmailMessage(acc: EmailAccount, id: string) {
  const msg = await prisma.emailMessage.findFirst({ where: { id, emailAccountId: acc.id }, include: { lead: { select: { id: true, name: true } } } });
  if (!msg) return null;
  if (!msg.seen) {
    await prisma.emailMessage.update({ where: { id }, data: { seen: true } });
    if (msg.uid) {
      withImap(acc, async (client) => {
        const path = await folderPath(client, msg.folder as Folder);
        if (!path) return;
        const lock = await client.getMailboxLock(path);
        try { await client.messageFlagsAdd(String(msg.uid), ['\\Seen'], { uid: true }); } finally { lock.release(); }
      }).catch((err) => console.warn('[E-mail] Marcar lido no servidor:', err?.message));
    }
  }
  return { ...msg, seen: true };
}

/** Baixa um anexo direto do IMAP e entrega em stream (sem gravar em disco). */
export async function streamAttachment(acc: EmailAccount, msg: EmailMessage, part: string, onStream: (meta: { filename?: string; contentType?: string }, content: Readable) => Promise<void>) {
  if (!msg.uid) throw new Error('Esse e-mail ainda não sincronizou com o servidor — tente em 1 minuto');
  await withImap(acc, async (client) => {
    const path = await folderPath(client, msg.folder as Folder);
    if (!path) throw new Error('Pasta não encontrada no servidor');
    const lock = await client.getMailboxLock(path);
    try {
      const dl = await client.download(String(msg.uid), part, { uid: true });
      if (!dl?.content) throw new Error('Anexo não encontrado no servidor de e-mail');
      await onStream({ filename: dl.meta?.filename, contentType: dl.meta?.contentType }, dl.content);
    } finally {
      lock.release();
    }
  });
}

/** Anexos do e-mail que a IA pode LER (Fabio 19/10: "não só print, mas documentos também quando for necessário"): prints/imagens (colados no corpo ou anexados) e PDFs.
 *  Lê a estrutura do e-mail no servidor na hora e baixa os maiores (ícones de assinatura, de poucos KB, ficam de fora). Devolve base64 pronto pro Claude
 *  (`kind` image → bloco "image"; pdf → bloco "document"). Limites: poucos arquivos e tamanho por arquivo, pra não estourar custo/limite da API. */
export type ReadableAttachment = { kind: 'image' | 'pdf'; mediaType: string; base64: string; filename?: string };
export async function getEmailAttachments(acc: EmailAccount, msg: { uid: number | null; folder: string }, opts: { max?: number; minImageBytes?: number; maxPdfBytes?: number } = {}): Promise<ReadableAttachment[]> {
  if (!msg.uid) return [];
  const { max = 4, minImageBytes = 15_000, maxPdfBytes = 6_000_000 } = opts;
  const out: ReadableAttachment[] = [];
  await withImap(acc, async (client) => {
    const path = await folderPath(client, msg.folder as Folder);
    if (!path) return;
    const lock = await client.getMailboxLock(path);
    try {
      const m = await client.fetchOne(String(msg.uid), { bodyStructure: true }, { uid: true });
      const found: { part: string; type: string; size: number; kind: 'image' | 'pdf'; filename?: string }[] = [];
      const walk = (n: MessageStructureObject | undefined) => {
        if (!n) return;
        if (n.childNodes?.length) { n.childNodes.forEach(walk); return; }
        const type = (n.type || '').toLowerCase();
        const size = n.size || 0;
        const filename = n.dispositionParameters?.filename || n.parameters?.name;
        if (/^image\/(png|jpe?g|gif|webp)$/.test(type) && size >= minImageBytes) found.push({ part: n.part || '1', type, size, kind: 'image', filename });
        else if ((type === 'application/pdf' || (type === 'application/octet-stream' && /\.pdf$/i.test(filename || ''))) && size > 0 && size <= maxPdfBytes) found.push({ part: n.part || '1', type: 'application/pdf', size, kind: 'pdf', filename });
      };
      walk((m as any)?.bodyStructure);
      // PDFs primeiro (documento de verdade), depois as imagens maiores.
      found.sort((a, b) => (a.kind === b.kind ? b.size - a.size : a.kind === 'pdf' ? -1 : 1));
      let total = 0;
      for (const f of found.slice(0, max)) {
        const dl = await client.download(String(msg.uid), f.part, { uid: true });
        if (!dl?.content) continue;
        const chunks: Buffer[] = [];
        for await (const c of dl.content) chunks.push(Buffer.from(c));
        const buf = Buffer.concat(chunks);
        if (!buf.length || buf.length > (f.kind === 'pdf' ? maxPdfBytes : 4_500_000)) continue; // limite do Claude por imagem ~5 MB
        total += buf.length;
        if (total > 12_000_000) break;
        out.push({ kind: f.kind, mediaType: f.type.replace('image/jpg', 'image/jpeg'), base64: buf.toString('base64'), filename: f.filename });
      }
    } finally {
      lock.release();
    }
  });
  return out;
}

function escapeHtml(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Envia pela caixa escolhida. Resposta (replyToId) mantém a conversa no
 *  mesmo fio (In-Reply-To/References) e herda o card do e-mail original. */
/** O e-mail sendo respondido. Pode estar em outra caixa que a pessoa enxerga (Fabio 09/11: responder pelo fabio@ o que chegou no comercial@),
 *  em qualquer caixa quando é o e-mail da conversa do card respondido (leadId), ou em qualquer caixa da conta pro administrador (Fabio 18/11). */
function emailRespondido(acc: EmailAccount, replyToId: string | null | undefined, userId: string | null | undefined, opts: { leadId?: string | null; admin?: boolean } = {}) {
  if (!replyToId) return Promise.resolve(null);
  return prisma.emailMessage.findFirst({
    where: {
      id: replyToId, emailAccount: { accountId: acc.accountId },
      ...(opts.admin ? {} : { OR: [
        { emailAccount: { OR: [{ id: acc.id }, { userId: null }, ...(userId ? [{ userId }] : [])] } },
        ...(opts.leadId ? [{ leadId: opts.leadId }] : []),
      ] }),
    },
  });
}

export async function sendEmailFrom(params: {
  acc: EmailAccount; userId: string | null; to: string[]; cc?: string[]; subject: string; body: string;
  /** Cópia oculta (Cco): vai no envio e na cópia em Enviados do servidor; o CRM não guarda (Fabio 18/11, vários em cópia como no Outlook). */
  bcc?: string[];
  replyToId?: string | null; leadId?: string | null; io: Io;
  /** Administrador: responde e-mail de qualquer caixa da conta, mantendo o fio. */
  admin?: boolean;
  /** Enviando um rascunho: ele sai da pasta Rascunhos depois do envio. */
  draftId?: string | null;
  attachments?: { filename: string; contentType: string; content: Buffer }[];
}) {
  const { acc, io } = params;
  const files = (params.attachments || []).filter((f) => f.content?.length);
  if (files.length > MAX_ATTACHMENTS) throw new Error(`No máximo ${MAX_ATTACHMENTS} anexos por e-mail`);
  const totalBytes = files.reduce((sum, f) => sum + f.content.length, 0);
  if (totalBytes > MAX_ATTACHMENT_BYTES) throw new Error(`Os anexos passam de ${Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024)} MB — mande em mais de um e-mail ou use um link do Drive`);
  const pedidosTo = params.to.map((a) => a.trim().toLowerCase()).filter(Boolean);
  const pedidosCc = (params.cc || []).map((a) => a.trim().toLowerCase()).filter(Boolean);
  const pedidosBcc = (params.bcc || []).map((a) => a.trim().toLowerCase()).filter(Boolean);
  if (!pedidosTo.length) throw new Error('Informe pelo menos um destinatário');
  const bad = [...pedidosTo, ...pedidosCc, ...pedidosBcc].find((a) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a));
  if (bad) throw new Error(`E-mail inválido: ${bad}`);
  // E-mail inexistente não recebe mais nada (Fabio 09/11): sai da lista; se não sobrar destinatário, o envio para e quem mandou vê o motivo.
  const barrados = await enderecosBarrados(acc.accountId, [...pedidosTo, ...pedidosCc, ...pedidosBcc]);
  const to = pedidosTo.filter((a) => !barrados.has(a));
  const cc = pedidosCc.filter((a) => !barrados.has(a));
  const bcc = pedidosBcc.filter((a) => !barrados.has(a));
  if (!to.length) throw new Error(`E-mail não enviado para ${pedidosTo[0]}: ${barrados.get(pedidosTo[0])}. Corrija o endereço.`);
  const subject = params.subject.trim() || '(sem assunto)';
  const body = params.body.replace(/\r/g, '');
  if (!body.trim()) throw new Error('Escreva a mensagem');

  const user = params.userId ? await prisma.user.findUnique({ where: { id: params.userId }, select: { name: true } }) : null;
  const parent = await emailRespondido(acc, params.replyToId, params.userId, { leadId: params.leadId, admin: params.admin });

  const domain = acc.address.split('@')[1] || 'af-crm.local';
  const messageId = `<${crypto.randomUUID()}@${domain}>`;
  // Link no texto (ex.: link da proposta) vira clicável em qualquer leitor.
  const linkUrls = (html: string) => html.replace(/(https?:\/\/[^\s<]+)/g, `<a href="$1" style="${LINK_STYLE}">$1</a>`);
  const paragraphs = body.split('\n').map((line) => line.trim() ? `<p style="margin:0 0 12px">${linkUrls(escapeHtml(line))}</p>` : '<br>').join('');
  const signature = acc.signature?.trim()
    ? signatureHtml(acc.signature)
    : acc.userId ? signatureHtml(defaultSignature(acc, user?.name, await dadosDaConta(acc.accountId))) : companySignatureHtml(await dadosDaConta(acc.accountId));
  // Resposta: cita o e-mail original embaixo, como qualquer cliente de e-mail.
  // Com o histórico que o original já trazia (Fabio 18/11: "abra o restante dos e-mails") — antes cortava em 5 mil caracteres e o fio antigo sumia.
  const parentText = parent ? (parent.textBody || (parent.htmlBody ? htmlToText(parent.htmlBody) : '')).slice(0, 20000) : '';
  const quoteHeader = parent ? `Em ${parent.date.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}, ${parent.fromName || parent.fromAddress || ''} escreveu:` : '';
  const quoteHtml = parentText
    ? `<p style="margin:24px 0 6px;font-size:12px;color:#64748b">${escapeHtml(quoteHeader)}</p><blockquote style="margin:0;padding-left:12px;border-left:3px solid #cbd5e1;color:#64748b;white-space:pre-wrap">${escapeHtml(parentText)}</blockquote>`
    : '';
  const quoteText = parentText ? `\n\n${quoteHeader}\n${parentText.split('\n').map((l) => `> ${l}`).join('\n')}` : '';
  const html = `<div style="font-family:-apple-system,Segoe UI,Arial,sans-serif;font-size:14px;line-height:1.5;color:#1e293b">${paragraphs}${signature}${quoteHtml}</div>`;
  const fromName = acc.userId ? (user?.name || acc.displayName || '') : 'A&F Soluções Financeiras';

  const mail = {
    from: fromName ? `"${fromName.replace(/"/g, '')}" <${acc.address}>` : acc.address,
    to, cc: cc.length ? cc : undefined, bcc: bcc.length ? bcc : undefined, subject, text: `${body}${quoteText}`, html, messageId,
    attachments: files.length ? files.map((f) => ({ filename: f.filename, content: f.content, contentType: f.contentType || undefined })) : undefined,
    ...(parent?.messageId ? {
      inReplyTo: parent.messageId,
      references: [parent.references, parent.messageId].filter(Boolean).join(' '),
    } : {}),
  };

  const pass = passwordFor(acc);
  if (smtpBlockedHost && acc.smtpHost.toLowerCase() === smtpBlockedHost) {
    throw new Error(`O servidor do CRM está sem saída pro envio de e-mail (${acc.smtpHost}, portas 587/465 bloqueadas pela hospedagem) — o e-mail não foi enviado.`);
  }
  // O Titan às vezes derruba a conexão no meio do envio ("Unexpected socket close" — Fabio e Andreia 01/12, 09:22, encaminhando e-mail):
  // tenta de novo pela outra porta (587 ↔ 465) antes de dar erro. Não duplica: o servidor só aceita o e-mail no fim do DATA, e aí não há erro.
  const caiuConexao = (err: any) => ['ETIMEDOUT', 'ECONNECTION', 'ESOCKET', 'ETLS'].includes(err?.code) || /unexpected socket close|connection closed|timeout|ECONNRESET/i.test(err?.message || '');
  const portas = [acc.smtpPort, ...([587, 465].filter((p) => p !== acc.smtpPort).slice(0, 1))];
  for (let i = 0; i < portas.length; i++) {
    try {
      await smtpTransport({ host: acc.smtpHost, port: portas[i], user: acc.username, pass }).sendMail(mail);
      if (i > 0) console.log(`[E-mail] Enviado na 2ª tentativa (${acc.address} via ${acc.smtpHost}:${portas[i]})`);
      break;
    } catch (err: any) {
      console.warn(`[E-mail] Envio falhou (${acc.address} via ${acc.smtpHost}:${portas[i]}):`, err?.code, err?.message);
      if (caiuConexao(err) && i < portas.length - 1) { await new Promise((r) => setTimeout(r, 1500)); continue; }
      if (caiuConexao(err)) {
        throw new Error(`O servidor de e-mail (${acc.smtpHost}) fechou a conexão e o e-mail não saiu — tente de novo em alguns minutos.`);
      }
      throw err;
    }
  }
  if (params.draftId) removeDraft(acc, params.draftId).catch((err) => console.warn('[E-mail] Apagar rascunho enviado:', err?.message));

  // Guarda uma cópia em Enviados no servidor (SMTP não guarda sozinho) —
  // em segundo plano: o e-mail já saiu, isso não pode travar a resposta.
  // keepBcc: o Cco aparece na cópia de Enviados (só pra nós; no envio ele nunca vai no cabeçalho).
  const sentNode: any = new MailComposer(mail as any).compile();
  sentNode.keepBcc = true;
  sentNode.build().then((raw: Buffer) => withImap(acc, async (client) => {
    const path = await sentPath(client);
    if (path) await client.append(path, raw, ['\\Seen']);
  })).catch((err: any) => console.warn(`[E-mail] Cópia em Enviados (${acc.address}):`, err?.message));

  const explicitLead = params.leadId
    ? await prisma.lead.findFirst({ where: { id: params.leadId, accountId: acc.accountId }, select: { id: true, contactId: true, contact: { select: { email: true } } } })
    : null;
  // Mandou pelo card de um cliente sem e-mail cadastrado: guarda o endereço
  // no contato, senão a resposta dele não teria como voltar pra conversa.
  // Endereço de banco/sistema ou nosso nunca vira o e-mail do cliente (Fabio 16/11: o e-mail pra Luana do Inter, mandado pelo card do Alexandro, gravou luana.aranda@inter.co no contato dele).
  const { SITE_FORM_SENDERS: FORM } = require('./site-proposal-email.service') as typeof import('./site-proposal-email.service');
  const destino = String(to[0] || '').toLowerCase();
  const nossoDominio = destino.split('@')[1] === acc.address.toLowerCase().split('@')[1];
  if (explicitLead?.contactId && !explicitLead.contact?.email?.trim() && to.length === 1 && !isInstitutionalSender(destino) && !FORM.has(destino) && !nossoDominio) {
    await prisma.contact.update({ where: { id: explicitLead.contactId }, data: { email: to[0] } }).catch(() => {});
  }
  // E-mail de comissão (pedido de dados da NF, NF enviada ao banco) não entra em card de cliente, nem mandado pelo card (Fabio 18/11, commission-email.ts).
  const leadId = isCommissionEmail({ subject, text: body }) ? null
    : explicitLead?.id || parent?.leadId || await findLeadFor(acc.accountId, [...to, ...cc], null, new Set([acc.address]));
  const saved = await prisma.emailMessage.create({
    data: {
      emailAccountId: acc.id, folder: 'SENT', uid: null, messageId, inReplyTo: parent?.messageId || null,
      references: mail.references || null, fromName: fromName || null, fromAddress: acc.address,
      toList: to.map((address) => ({ name: null, address })) as unknown as Prisma.InputJsonValue,
      ccList: cc.map((address) => ({ name: null, address })) as unknown as Prisma.InputJsonValue,
      subject, date: new Date(), snippet: body.replace(/\s+/g, ' ').slice(0, 200), textBody: body, htmlBody: html,
      attachments: files.map((f) => ({ part: null, filename: f.filename, contentType: f.contentType, size: f.content.length })) as unknown as Prisma.InputJsonValue,
      seen: true, leadId,
    },
  });
  if (leadId) {
    const attachedNote = files.length ? `\n\n📎 ${files.map((f) => f.filename).join(', ')}` : '';
    await addToConversation({ accountId: acc.accountId, leadId, direction: 'OUTBOUND', subject, body: `${body}${attachedNote}`, messageId, date: saved.date, sentByUserId: params.userId, notify: true, io });
  }
  return saved;
}

// ─── Vincular a um card ───────────────────────────────────────────────────────

/** Busca de card pra vincular um e-mail (nome, e-mail ou telefone do contato). */
/**
 * E-mail na conversa do card ERRADO, corrigido pela própria conversa (Fabio 16/11: Ailon no Alexandro, Maria Rosa na Maria do Carmo) — sem precisar enxergar
 * a caixa de quem recebeu (a da Andreia é pessoal). Leva o vínculo do e-mail (EmailMessage) junto, pras próximas respostas do fio irem pro card certo.
 * toLeadId null = só tira da conversa. Se o card certo já tem o mesmo e-mail, a cópia errada é apagada.
 */
export async function moveConversationEmail(accountId: string, messageId: string, toLeadId: string | null, io: Io) {
  const m = await prisma.message.findFirst({ where: { id: messageId, channel: 'EMAIL', lead: { accountId } }, select: { id: true, leadId: true, externalId: true } });
  if (!m) throw new Error('Mensagem de e-mail não encontrada');
  if (toLeadId && !(await prisma.lead.findFirst({ where: { id: toLeadId, accountId }, select: { id: true } }))) throw new Error('Card não encontrado');
  if (toLeadId === m.leadId) return { moved: false, removed: false };
  if (m.externalId) await prisma.emailMessage.updateMany({ where: { messageId: m.externalId, leadId: m.leadId, emailAccount: { accountId } }, data: { leadId: toLeadId } });
  const jaTem = toLeadId && m.externalId ? await prisma.message.findFirst({ where: { leadId: toLeadId, channel: 'EMAIL', externalId: m.externalId }, select: { id: true } }) : null;
  if (!toLeadId || jaTem) await prisma.message.deleteMany({ where: { id: m.id } });
  else await prisma.message.update({ where: { id: m.id }, data: { leadId: toLeadId } });
  for (const id of [m.leadId, toLeadId]) if (id) io?.to(`account_${accountId}`).emit('new_notification', { leadId: id }); // Inbox recarrega as conversas
  return { moved: !!toLeadId && !jaTem, removed: !toLeadId || !!jaTem };
}

export async function searchLeadsForEmail(accountId: string, scopeDepartmentIds: string[], q: string) {
  const term = q.trim();
  if (term.length < 2) return [];
  const digits = term.replace(/\D/g, '');
  return prisma.lead.findMany({
    where: {
      accountId, isGroup: false,
      ...(scopeDepartmentIds.length ? { pipeline: { OR: [{ departmentId: null }, { departmentId: { in: scopeDepartmentIds } }] } } : {}),
      OR: [
        { name: { contains: term, mode: 'insensitive' } },
        { contact: { email: { contains: term, mode: 'insensitive' } } },
        ...(digits.length >= 4 ? [{ contact: { whatsappPhone: { contains: digits } } }, { contact: { phone: { contains: digits } } }] : []),
      ],
    },
    orderBy: [{ archived: 'asc' }, { updatedAt: 'desc' }],
    take: 20,
    select: {
      id: true, name: true, archived: true,
      contact: { select: { email: true, phone: true, whatsappPhone: true } },
      pipeline: { select: { name: true, department: { select: { name: true } } } },
      stage: { select: { name: true } },
    },
  });
}

function counterpartOf(msg: EmailMessage): string | null {
  if (msg.folder === 'INBOX') return msg.fromAddress?.toLowerCase() || null;
  const to = (msg.toList as unknown as Addr[] | null) || [];
  return to[0]?.address?.toLowerCase() || null;
}

/**
 * Vincula o e-mail (e os outros do mesmo remetente ainda sem card) a um card:
 * eles entram na conversa do card, o endereço vai pro contato se ele não
 * tinha e-mail, e os próximos e-mails desse remetente já caem lá sozinhos.
 * leadId null = desvincular só este e-mail (sai da conversa do card).
 */
export async function linkEmailToLead(acc: EmailAccount, msgId: string, leadId: string | null, io: Io) {
  const msg = await prisma.emailMessage.findFirst({ where: { id: msgId, emailAccountId: acc.id } });
  if (!msg) throw new Error('E-mail não encontrado');

  if (!leadId) {
    if (msg.leadId && msg.messageId) {
      await prisma.message.deleteMany({ where: { leadId: msg.leadId, channel: 'EMAIL', externalId: msg.messageId } });
      io?.to(`account_${acc.accountId}`).emit('new_notification', { leadId: msg.leadId }); // Inbox recarrega a conversa
    }
    await prisma.emailMessage.update({ where: { id: msg.id }, data: { leadId: null } });
    return { linked: 0 };
  }

  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId: acc.accountId }, select: { id: true, name: true, contactId: true, contact: { select: { email: true } } } });
  if (!lead) throw new Error('Card não encontrado');
  const { SITE_FORM_SENDERS } = require('./site-proposal-email.service') as typeof import('./site-proposal-email.service');
  // Formulário do site manda de um endereço só pra todos os clientes: aí
  // vincula só este e-mail, nunca "todos desse remetente".
  const address = counterpartOf(msg);
  const isFormSender = !!address && (SITE_FORM_SENDERS.has(address) || isInstitutionalSender(address)); // vincula só ESTE e-mail, não todos do remetente

  const siblings = address && !isFormSender
    ? await prisma.emailMessage.findMany({
        where: {
          leadId: null, emailAccount: { accountId: acc.accountId },
          OR: [{ fromAddress: address, folder: 'INBOX' }, { folder: 'SENT', toList: { array_contains: [{ address }] } }],
        },
        orderBy: { date: 'asc' },
      })
    : [];
  // "Vincular a um card" à mão vale pra ESTE e-mail (a equipe decidiu); os outros do mesmo remetente que são de comissão ficam de fora (Fabio 18/11).
  const toLink = [msg, ...siblings.filter((m) => m.id !== msg.id && !isCommissionEmail({ subject: m.subject, text: stripQuoted(m.textBody || htmlToText(m.htmlBody || '')) }))]
    .sort((a, b) => a.date.getTime() - b.date.getTime());

  for (const m of toLink) {
    await prisma.emailMessage.update({ where: { id: m.id }, data: { leadId: lead.id } });
    const plain = m.textBody ? textoComLinks(m.textBody, m.htmlBody) : (m.htmlBody ? htmlToText(htmlComLinks(m.htmlBody)) : '');
    const files = ((m.attachments as unknown as { filename: string }[] | null) || []).map((a) => a.filename);
    await addToConversation({
      accountId: acc.accountId, leadId: lead.id, direction: m.folder === 'INBOX' ? 'INBOUND' : 'OUTBOUND',
      subject: m.subject, body: `${stripQuoted(plain) || plain}${files.length ? `\n\n📎 ${files.join(', ')}` : ''}`,
      messageId: m.messageId, date: m.date, notify: false, io,
    });
  }

  if (address && !isFormSender && lead.contactId && !lead.contact?.email?.trim()) {
    await prisma.contact.update({ where: { id: lead.contactId }, data: { email: address } }).catch(() => {});
  }
  io?.to(`account_${acc.accountId}`).emit('new_notification', { leadId: lead.id }); // Inbox recarrega a conversa
  return { linked: toLink.length, leadName: lead.name };
}

// ─── Follow-up automático por e-mail ──────────────────────────────────────────

const PRODUCT_SUBJECT: Record<string, string> = {
  'home equity': 'Seu crédito com garantia de imóvel',
  'financiamento habitacional': 'Seu financiamento imobiliário',
  'consórcio': 'Seu consórcio',
  'consorcio': 'Seu consórcio',
};

/**
 * Pedido do Fabio (2026-09-25): o follow-up automático do WhatsApp também vai
 * por e-mail quando o cliente tem e-mail no card. Sai pela caixa da empresa
 * (comercial@) — fica em Enviados e na conversa do card, e a resposta do
 * cliente volta pra lá. Texto = o mesmo do template do WhatsApp, sem a
 * formatação do WhatsApp (*negrito*, _itálico_). Nunca lança: é um extra.
 */
export async function sendFollowUpEmail(params: {
  accountId: string; leadId: string; to: string; text: string; subject?: string | null; io: Io;
  /** Cópia por e-mail de um template que repete: só vai se o cliente nunca recebeu e-mail com esse assunto (Fabio 13/11). */
  umaVezPorCliente?: boolean;
}): Promise<boolean> {
  try {
    const lead = await prisma.lead.findFirst({
      where: { id: params.leadId, accountId: params.accountId },
      select: { customFields: true, pipeline: { select: { department: { select: { name: true } } } } },
    });
    if ((lead?.customFields as any)?._autoPaused) return false; // Stop total do cliente
    const dept = (lead?.pipeline?.department?.name || '').toLowerCase();
    const subject = params.subject?.trim() || PRODUCT_SUBJECT[dept] || 'A&F Soluções Financeiras';
    const body = params.text
      .replace(/\*([^*\n]+)\*/g, '$1')
      .replace(/(^|\s)_([^_\n]+)_(?=\s|$)/g, '$1$2')
      .replace(/~([^~\n]+)~/g, '$1')
      .trim();
    if (!body) return false;
    if (params.umaVezPorCliente && (await emailJaEnviado(params.leadId, subject))) return false;
    // Endereço que já voltou não recebe automático (Fabio 09/11) + travas de 13/11 (freio de devoluções, Microsoft sem DMARC, teto por hora).
    const bloqueio = await motivoBloqueioEmail(params.accountId, params.to, { automatico: true });
    if (bloqueio) {
      console.log(`[E-mail] Automático não enviado (lead ${params.leadId}): ${bloqueio}`);
      return false;
    }

    await ensureCompanyMailbox(params.accountId);
    const acc = await prisma.emailAccount.findFirst({ where: { accountId: params.accountId, userId: null } });
    if (acc) {
      await sendEmailFrom({ acc, userId: null, to: [params.to], subject, body, leadId: params.leadId, io: params.io });
      return true;
    }
    const { sendOutboundEmail } = require('./message.service') as typeof import('./message.service');
    const r = await sendOutboundEmail({ accountId: params.accountId, leadId: params.leadId, subject, body, io: params.io || undefined, repetirAssunto: !params.umaVezPorCliente });
    return r.success;
  } catch (err: any) {
    console.warn(`[E-mail] Follow-up por e-mail (lead ${params.leadId}) falhou:`, err?.message);
    return false;
  }
}

// ─── Mover / excluir / rascunhos ─────────────────────────────────────────────

/** Move entre pastas no servidor (lixeira, spam, de volta pra Entrada...). */
export async function moveEmail(acc: EmailAccount, msgId: string, target: Folder) {
  const msg = await prisma.emailMessage.findFirst({ where: { id: msgId, emailAccountId: acc.id } });
  if (!msg) throw new Error('E-mail não encontrado');
  if (msg.folder === target) return msg;
  if (!msg.uid) throw new Error('Esse e-mail ainda não sincronizou com o servidor — tente em 1 minuto');
  let newUid: number | null = null;
  await withImap(acc, async (client) => {
    const boxes = await client.list();
    const from = await folderPath(client, msg.folder as Folder, boxes);
    const to = await folderPath(client, target, boxes);
    if (!from || !to) throw new Error('Pasta não encontrada no servidor');
    const lock = await client.getMailboxLock(from);
    try {
      const res = await client.messageMove(String(msg.uid), to, { uid: true });
      if (!res) throw new Error('O servidor não moveu o e-mail');
      newUid = res.uidMap?.get(msg.uid!) ?? null;
    } finally {
      lock.release();
    }
  });
  return prisma.emailMessage.update({ where: { id: msg.id }, data: { folder: target, uid: newUid } });
}

/** Excluir de vez — só da Lixeira, do Spam ou um rascunho. */
export async function deleteEmailForever(acc: EmailAccount, msgId: string) {
  const msg = await prisma.emailMessage.findFirst({ where: { id: msgId, emailAccountId: acc.id } });
  if (!msg) throw new Error('E-mail não encontrado');
  if (!['TRASH', 'SPAM', 'DRAFTS'].includes(msg.folder)) throw new Error('Mande pra Lixeira antes de excluir de vez');
  if (msg.uid) {
    await withImap(acc, async (client) => {
      const path = await folderPath(client, msg.folder as Folder);
      if (!path) return;
      const lock = await client.getMailboxLock(path);
      try { await client.messageDelete(String(msg.uid), { uid: true }); } finally { lock.release(); }
    });
  }
  await prisma.emailMessage.delete({ where: { id: msg.id } });
}

async function removeDraft(acc: EmailAccount, draftId: string) {
  const draft = await prisma.emailMessage.findFirst({ where: { id: draftId, emailAccountId: acc.id, folder: 'DRAFTS' } });
  if (draft) await deleteEmailForever(acc, draft.id);
}

/** Salva (ou atualiza) um rascunho na pasta Rascunhos do servidor — aparece
 *  também no webmail. Atualizar = grava o novo e apaga o anterior. */
export async function saveDraft(params: {
  acc: EmailAccount; to: string[]; cc?: string[]; subject: string; body: string; draftId?: string | null; replyToId?: string | null; userId?: string | null;
  leadId?: string | null; admin?: boolean;
}) {
  const { acc } = params;
  const to = params.to.map((a) => a.trim().toLowerCase()).filter(Boolean);
  const cc = (params.cc || []).map((a) => a.trim().toLowerCase()).filter(Boolean);
  const body = params.body.replace(/\r/g, '');
  const subject = params.subject.trim();
  if (!to.length && !subject && !body.trim()) throw new Error('Rascunho vazio');
  const domain = acc.address.split('@')[1] || 'af-crm.local';
  const messageId = `<${crypto.randomUUID()}@${domain}>`;
  const parent = await emailRespondido(acc, params.replyToId, params.userId, { leadId: params.leadId, admin: params.admin });
  const mail = {
    from: acc.address, to: to.length ? to : undefined, cc: cc.length ? cc : undefined, subject, text: body, messageId,
    ...(parent?.messageId ? { inReplyTo: parent.messageId, references: [parent.references, parent.messageId].filter(Boolean).join(' ') } : {}),
  };
  const raw: Buffer = await new MailComposer(mail as any).compile().build();
  let uid: number | null = null;
  await withImap(acc, async (client) => {
    const path = await folderPath(client, 'DRAFTS');
    if (!path) throw new Error('A caixa não tem pasta de Rascunhos no servidor');
    const res = await client.append(path, raw, ['\\Draft', '\\Seen']);
    uid = res ? res.uid ?? null : null;
  });
  const saved = await prisma.emailMessage.create({
    data: {
      emailAccountId: acc.id, folder: 'DRAFTS', uid, messageId, inReplyTo: parent?.messageId || null,
      references: (mail as any).references || null, fromName: null, fromAddress: acc.address,
      toList: to.map((address) => ({ name: null, address })) as unknown as Prisma.InputJsonValue,
      ccList: cc.map((address) => ({ name: null, address })) as unknown as Prisma.InputJsonValue,
      subject: subject || null, date: new Date(), snippet: body.replace(/\s+/g, ' ').slice(0, 200) || null,
      textBody: body, htmlBody: null, attachments: [] as unknown as Prisma.InputJsonValue, seen: true,
    },
  });
  if (params.draftId) await removeDraft(acc, params.draftId).catch((err) => console.warn('[E-mail] Apagar rascunho anterior:', err?.message));
  return saved;
}

// ─── Diagnóstico de rede (hospedagem) ─────────────────────────────────────────


/** Testa, de dentro do servidor, se as portas de e-mail saem pra internet —
 *  hospedagens bloqueiam SMTP (587/465) em alguns planos. Só loga. */
export async function probeMailEgress(): Promise<Record<string, string>> {
  const host = process.env.SMTP_HOST || 'smtp.titan.email';
  const imap = process.env.IMAP_HOST || host.replace(/^smtp\./i, 'imap.');
  const targets: [string, number][] = [[host, 587], [host, 465], [imap, 993]];
  const out: Record<string, string> = {};
  await Promise.all(targets.map(([h, port]) => new Promise<void>((resolve) => {
    const sock = net.connect({ host: h, port, timeout: 8000 });
    const done = (r: string) => { out[`${h}:${port}`] = r; sock.destroy(); resolve(); };
    sock.on('connect', () => done('abre'));
    sock.on('timeout', () => done('TIMEOUT (bloqueada?)'));
    sock.on('error', (e: any) => done(`erro ${e?.code || e?.message}`));
  })));
  console.log('[E-mail] Portas de e-mail saindo do servidor:', JSON.stringify(out));
  smtpBlockedHost = out[`${host}:587`] !== 'abre' && out[`${host}:465`] !== 'abre' ? host.toLowerCase() : null;
  return out;
}

/** Host SMTP cujas portas de envio o último teste achou fechadas (null = ok).
 *  Com isso o envio falha na hora, em vez de esperar ~45s de timeout — o
 *  follow-up automático não fica travado esperando. */
let smtpBlockedHost: string | null = null;
