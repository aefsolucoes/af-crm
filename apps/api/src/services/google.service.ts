import { google } from 'googleapis';
import crypto from 'crypto';
import { Readable } from 'stream';
import { PrismaClient } from '@prisma/client';
import { prisma } from '../lib/prisma';
import convertHeic from 'heic-convert';


const SCOPES = [
  'https://www.googleapis.com/auth/drive',
  'https://www.googleapis.com/auth/userinfo.email',
  'openid',
];

function getOAuthClient() {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const redirectUri = process.env.GOOGLE_REDIRECT_URI;
  if (!clientId || !clientSecret || !redirectUri) {
    throw new Error('Credenciais do Google não configuradas (GOOGLE_CLIENT_ID/SECRET/REDIRECT_URI)');
  }
  return new google.auth.OAuth2(clientId, clientSecret, redirectUri);
}

export function isGoogleConfigured(): boolean {
  return !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && process.env.GOOGLE_REDIRECT_URI);
}

/** `invalid_grant` = o refresh token não vale mais (revogado, expirado — comum
 *  quando a tela de consentimento OAuth está em "Testing", que mata o token a
 *  cada 7 dias). É o sinal de "precisa reconectar o Drive". */
function isInvalidGrantError(err: unknown): boolean {
  const e = err as any;
  return e?.response?.data?.error === 'invalid_grant'
    || e?.data?.error === 'invalid_grant'
    || /invalid_grant/i.test(String(e?.message || ''));
}

async function markGoogleTokenInvalid(accountId: string): Promise<void> {
  await prisma.googleConnection.updateMany({
    where: { accountId, tokenInvalid: false },
    data: { tokenInvalid: true, tokenInvalidAt: new Date() },
  }).catch(() => {});
}

/** Google recusou por falta de permissão do Drive (o token não tem o escopo
 *  drive — alguém reconectou e desmarcou a caixa do Drive na tela de
 *  permissões do Google; achado 09/10: nada subia desde 08/10, em silêncio). */
function isMissingDriveScopeError(err: unknown): boolean {
  const e = err as any;
  return /insufficient permission|insufficientPermissions|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i.test(String(e?.message || ''))
    || e?.response?.status === 403 && /scope|permission/i.test(JSON.stringify(e?.response?.data || ''));
}

const DRIVE_SCOPE_MSG = 'O Google conectado está sem a permissão do Google Drive. Reconecte em Configurações → Google Drive e, na tela do Google, deixe MARCADA a caixa de acesso aos arquivos do Google Drive.';

/** Marca a conexão pra reconectar (popup pro admin) quando o erro é falta de permissão do Drive. */
export async function noteDriveError(accountId: string, err: unknown): Promise<void> {
  if (isMissingDriveScopeError(err)) await markGoogleTokenInvalid(accountId);
}

async function clearGoogleTokenInvalid(accountId: string): Promise<void> {
  await prisma.googleConnection.updateMany({
    where: { accountId, tokenInvalid: true },
    data: { tokenInvalid: false, tokenInvalidAt: null },
  }).catch(() => {});
}

/* O state do OAuth vai ASSINADO (accountId.validade.assinatura, HMAC com o JWT_SECRET, vale 30 min) — antes ia o accountId puro e qualquer um que
 * soubesse o id de uma conta podia ligar o PRÓPRIO Google nela (plano do piloto 23/11: furos de segurança antes de abrir o CRM pra outra empresa). */
const ESTADO_VALIDADE_MS = 30 * 60_000;
function assinaturaEstado(corpo: string): string {
  return crypto.createHmac('sha256', String(process.env.JWT_SECRET || '')).update(`google-oauth:${corpo}`).digest('base64url');
}
function assinarEstado(accountId: string): string {
  const corpo = `${accountId}.${Date.now() + ESTADO_VALIDADE_MS}`;
  return `${corpo}.${assinaturaEstado(corpo)}`;
}
/** accountId do state, ou null se a assinatura não bate ou passou de 30 min. */
export function lerEstadoOAuth(state: string): string | null {
  const partes = String(state || '').split('.');
  if (partes.length !== 3 || !process.env.JWT_SECRET) return null;
  const [accountId, validade, assinatura] = partes;
  const esperada = assinaturaEstado(`${accountId}.${validade}`);
  if (assinatura.length !== esperada.length || !crypto.timingSafeEqual(Buffer.from(assinatura), Buffer.from(esperada))) return null;
  if (!(Number(validade) > Date.now())) return null;
  return accountId || null;
}

/** URL de consentimento — o accountId vai no state (assinado) para vincular no callback */
export function getAuthUrl(accountId: string): string {
  const oauth2 = getOAuthClient();
  return oauth2.generateAuthUrl({
    access_type: 'offline',        // garante refresh_token
    prompt: 'consent',             // força emitir refresh_token
    scope: SCOPES,
    state: assinarEstado(accountId),
  });
}

/** Troca o code por tokens e salva a conexão da conta */
export async function handleOAuthCallback(code: string, accountId: string): Promise<void> {
  const oauth2 = getOAuthClient();
  const { tokens } = await oauth2.getToken(code);
  oauth2.setCredentials(tokens);
  // Sem a caixa do Drive marcada na tela do Google, o CRM não consegue subir
  // nada — recusa aqui, com a explicação, em vez de salvar uma conexão que
  // falha calada (e sem estragar a conexão que já existia).
  if (tokens.scope && !/auth\/drive(\s|$)/.test(tokens.scope)) {
    throw new Error(DRIVE_SCOPE_MSG);
  }

  // Descobre o e-mail da conta conectada
  let email: string | null = null;
  try {
    const oauth2Api = google.oauth2({ version: 'v2', auth: oauth2 });
    const me = await oauth2Api.userinfo.get();
    email = me.data.email || null;
  } catch { /* opcional */ }

  const refreshToken = tokens.refresh_token;
  await prisma.googleConnection.upsert({
    where: { accountId },
    create: {
      accountId,
      email,
      refreshToken: refreshToken || '',
      accessToken: tokens.access_token || null,
      expiresAt: tokens.expiry_date ? new Date(tokens.expiry_date) : null,
    },
    update: {
      email,
      // só sobrescreve o refreshToken se veio um novo (o Google nem sempre reenvia)
      ...(refreshToken ? { refreshToken } : {}),
      accessToken: tokens.access_token || null,
      expiresAt: tokens.expiry_date ? new Date(tokens.expiry_date) : null,
      // reconectou — some com o aviso de "precisa reconectar"
      tokenInvalid: false,
      tokenInvalidAt: null,
    },
  });
}

/** Cliente Drive autenticado para a conta (com refresh automático de token).
 *  Valida o refresh token de saída: se o Google recusar (invalid_grant), marca
 *  a conexão como `tokenInvalid` (dispara o popup pro admin) e lança um erro
 *  claro. Se o token voltar a funcionar, limpa a marca sozinho. */
export async function getDrive(accountId: string) {
  const conn = await prisma.googleConnection.findUnique({ where: { accountId } });
  if (!conn?.refreshToken) throw new Error('Google Drive não conectado para esta conta');

  const oauth2 = getOAuthClient();
  oauth2.setCredentials({
    refresh_token: conn.refreshToken,
    access_token: conn.accessToken || undefined,
    expiry_date: conn.expiresAt ? conn.expiresAt.getTime() : undefined,
  });

  // Persiste o access_token renovado quando o Google emitir um novo
  oauth2.on('tokens', async (tokens) => {
    await prisma.googleConnection.update({
      where: { accountId },
      data: {
        ...(tokens.access_token ? { accessToken: tokens.access_token } : {}),
        ...(tokens.expiry_date ? { expiresAt: new Date(tokens.expiry_date) } : {}),
        ...(tokens.refresh_token ? { refreshToken: tokens.refresh_token } : {}),
      },
    }).catch(() => {});
  });

  // getAccessToken() devolve o token do cache se ainda válido (sem ir na rede);
  // só chama o Google quando precisa renovar — que é quando o invalid_grant
  // aparece. Aqui é o ponto único por onde TODA operação de Drive passa.
  try {
    const { token } = await oauth2.getAccessToken();
    if (conn.tokenInvalid) {
      // Só tira o aviso de "reconectar" se o token voltou a ter o Drive.
      const info: any = token ? await (await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${token}`)).json().catch(() => ({})) : {};
      if (info?.scope && !/auth\/drive(\s|$)/.test(info.scope)) throw new Error(DRIVE_SCOPE_MSG);
      await clearGoogleTokenInvalid(accountId);
    }
  } catch (err) {
    if (isInvalidGrantError(err)) {
      await markGoogleTokenInvalid(accountId);
      throw new Error('O Google Drive precisa ser reconectado — o acesso expirou ou foi revogado (Configurações → Google Drive).');
    }
    throw err;
  }

  return google.drive({ version: 'v3', auth: oauth2 });
}

/** Confere se o Drive ainda responde (usa getDrive, que já marca/limpa
 *  `tokenInvalid`). Usado pelo aviso do admin. `connected` distingue "nunca
 *  conectou" (não avisa nada) de "conectou e quebrou" (avisa). */
export async function checkGoogleConnection(accountId: string): Promise<{ ok: boolean; connected: boolean }> {
  const conn = await prisma.googleConnection.findUnique({ where: { accountId }, select: { refreshToken: true } });
  if (!conn?.refreshToken) return { ok: false, connected: false };
  try {
    const drive = await getDrive(accountId);
    // Testa o Drive DE VERDADE: o login pode estar válido e mesmo assim sem
    // permissão do Drive (09/10) — aí o aviso de reconectar tem que aparecer.
    await drive.about.get({ fields: 'user(emailAddress)' });
    return { ok: true, connected: true };
  } catch (err) {
    await noteDriveError(accountId, err);
    return { ok: false, connected: true };
  }
}

export async function getGoogleStatus(accountId: string) {
  const conn = await prisma.googleConnection.findUnique({ where: { accountId } });
  return {
    connected: !!conn?.refreshToken,
    // Conexão existe mas o Google recusou o token — precisa reconectar. A marca
    // é posta/tirada pelo getDrive (toda operação de Drive) e pelo GET /health.
    needsReconnect: !!conn?.refreshToken && !!conn?.tokenInvalid,
    email: conn?.email || null,
    rootFolderId: conn?.rootFolderId || null,
    rootFolderName: conn?.rootFolderName || null,
    whatsappAttachmentsFolderId: conn?.whatsappAttachmentsFolderId || null,
    whatsappAttachmentsFolderName: conn?.whatsappAttachmentsFolderName || null,
    configured: isGoogleConfigured(),
  };
}

export async function disconnectGoogle(accountId: string) {
  await prisma.googleConnection.deleteMany({ where: { accountId } });
}

export async function setRootFolder(accountId: string, folderId: string, folderName: string) {
  await prisma.googleConnection.update({
    where: { accountId },
    data: { rootFolderId: folderId, rootFolderName: folderName },
  });
}

/** Define (ou limpa, passando null) a pasta pra onde vão os anexos do WhatsApp.
 *  Com ela definida, cada anexo cai em <pasta>/<telefone do cliente>/arquivo. */
export async function setWhatsAppAttachmentsFolder(accountId: string, folderId: string | null, folderName: string | null) {
  await prisma.googleConnection.update({
    where: { accountId },
    data: { whatsappAttachmentsFolderId: folderId, whatsappAttachmentsFolderName: folderName },
  });
}

/** Nome real de uma pasta do Drive a partir do ID (para colar um link direto, sem navegar). */
export async function getFolderName(accountId: string, folderId: string): Promise<string> {
  const drive = await getDrive(accountId);
  const res = await drive.files.get({ fileId: folderId, fields: 'id, name, mimeType', supportsAllDrives: true });
  if (res.data.mimeType !== 'application/vnd.google-apps.folder') {
    throw new Error('O link não aponta para uma pasta do Drive');
  }
  return res.data.name || 'Pasta sem nome';
}

/** Extrai o ID de uma pasta a partir de um link do Drive (ou aceita o ID puro). */
export function extractFolderId(input: string): string {
  const trimmed = input.trim();
  const match = trimmed.match(/\/folders\/([a-zA-Z0-9_-]+)/);
  return match ? match[1] : trimmed;
}

// ─── Operações no Drive ─────────────────────────────────────────────────────

/** Lista pastas dentro de um parent (ou da raiz "root"/rootFolder se não informado) */
export async function listFolders(accountId: string, parentId?: string) {
  const drive = await getDrive(accountId);
  const parent = parentId || 'root';
  const res = await drive.files.list({
    q: `'${parent}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    fields: 'files(id, name)',
    orderBy: 'name',
    pageSize: 200,
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  });
  return (res.data.files || []).map(f => ({ id: f.id!, name: f.name! }));
}

/** Acha uma subpasta pelo nome dentro de um parent; retorna id ou null */
export async function findFolder(accountId: string, name: string, parentId: string): Promise<string | null> {
  const drive = await getDrive(accountId);
  const safe = name.replace(/'/g, "\\'");
  const res = await drive.files.list({
    q: `'${parentId}' in parents and name = '${safe}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    fields: 'files(id, name)',
    pageSize: 1,
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  });
  return res.data.files?.[0]?.id || null;
}

/**
 * Acha uma subpasta cujo nome CONTÉM o termo (não precisa ser exato) dentro de
 * um parent — usado como fallback quando o nome exato não bate (ex.: colaborador
 * diz "leads ativos" e a pasta real é "1. LEADS ATIVOS"). Retorna null se não
 * achar nenhuma, ou se achar mais de uma (ambíguo — quem chamou decide o que fazer).
 */
export async function findFolderLoose(accountId: string, name: string, parentId: string): Promise<{ id: string; name: string } | null> {
  const drive = await getDrive(accountId);
  const safe = name.trim().replace(/'/g, "\\'");
  if (!safe) return null;
  const res = await drive.files.list({
    q: `'${parentId}' in parents and name contains '${safe}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    fields: 'files(id, name)',
    pageSize: 5,
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  });
  const files = res.data.files || [];
  if (files.length !== 1) return null; // 0 ou ambíguo (2+) — não arrisca escolher errado
  return { id: files[0].id!, name: files[0].name! };
}

const normFolder = (n: string) => n.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
/** Pasta do cliente dentro de `parentId` (mesmo nome sem diferença de maiúscula/acento/espaço, nome cortado em 25 letras ou com sufixo de banco); havendo mais de uma, a MAIS ANTIGA (Fabio 15/10: "salvar os documentos na pasta mais antiga"). null = não existe. */
export async function findFolderByNormalizedName(accountId: string, parentId: string, name: string): Promise<string | null> {
  const drive = await getDrive(accountId);
  const alvo = normFolder(name);
  if (!alvo) return null;
  const achadas: { id: string; createdTime: string }[] = [];
  let pageToken: string | undefined;
  do {
    const res: any = await drive.files.list({ q: `'${parentId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`, fields: 'nextPageToken, files(id, name, createdTime)', pageSize: 1000, pageToken, supportsAllDrives: true, includeItemsFromAllDrives: true });
    for (const f of res.data.files || []) {
      const n = normFolder(f.name || '');
      // Mesma pasta do cliente: nome igual; nome CORTADO em 25 letras (versão antiga do CRM — "SILVANA REGINA FRANCA MAR"); ou nome + sufixo de banco ("… SILVA- BRB", "…-INTER").
      const cortada = n.length === 25 && n.length < alvo.length && alvo.startsWith(n);
      const comBanco = n.length > alvo.length && n.startsWith(alvo) && /^\s*-/.test(n.slice(alvo.length));
      if (n === alvo || cortada || comBanco) achadas.push({ id: f.id!, createdTime: f.createdTime || '' });
    }
    pageToken = res.data.nextPageToken || undefined;
  } while (pageToken);
  achadas.sort((a, b) => a.createdTime.localeCompare(b.createdTime));
  return achadas[0]?.id || null;
}

/** Fila de criação por (conta+pasta-pai+nome) — ver comentário em createFolder. */
const folderCreationLocks = new Map<string, Promise<unknown>>();

/**
 * Cria uma pasta (ou retorna a existente de mesmo nome) dentro de um parent.
 *
 * O "achar ou criar" abaixo não é atômico: duas chamadas concorrentes pro
 * MESMO cliente (ex.: vários anexos chegando juntos no auto-upload) podiam
 * rodar o `findFolder` ao mesmo tempo, nenhuma achar nada ainda, e as duas
 * criarem uma pasta cada — pasta duplicada, com os arquivos espalhados entre
 * as duas (achado ao vivo em 2026-09-04: duas pastas "ISABELLE SANCHEZ",
 * criadas 0,5s uma da outra, cada uma com anexos diferentes do mesmo cliente).
 *
 * Corrigido enfileirando por chave (conta+pasta-pai+nome): a segunda chamada
 * só roda depois que a primeira terminou (achou ou criou), então já encontra
 * a pasta pronta. Só serializa dentro deste processo — é suficiente porque a
 * API roda numa instância só.
 */
// Pastas que ESTE processo já achou/criou (15 min): a busca do Drive demora a enxergar uma pasta recém-criada, então duas chamadas seguidas (anexos do mesmo cliente chegando juntos)
// não achavam a 1ª e criavam outra — as pastas duplicadas "no mesmo minuto" da pasta de anexos (Fabio 15/10).
const folderIdCache = new Map<string, { id: string; at: number }>();
const FOLDER_CACHE_MS = 15 * 60_000;
export async function createFolder(accountId: string, name: string, parentId: string): Promise<{ id: string; name: string; existed: boolean }> {
  const key = `${accountId}::${parentId}::${name}`;
  const run = async (): Promise<{ id: string; name: string; existed: boolean }> => {
    const hit = folderIdCache.get(key);
    if (hit && Date.now() - hit.at < FOLDER_CACHE_MS) return { id: hit.id, name, existed: true };
    const existing = await findFolder(accountId, name, parentId);
    if (existing) { folderIdCache.set(key, { id: existing, at: Date.now() }); return { id: existing, name, existed: true }; }
    const drive = await getDrive(accountId);
    const res = await drive.files.create({
      requestBody: { name, mimeType: 'application/vnd.google-apps.folder', parents: [parentId] },
      fields: 'id, name',
      supportsAllDrives: true,
    });
    folderIdCache.set(key, { id: res.data.id!, at: Date.now() });
    return { id: res.data.id!, name: res.data.name!, existed: false };
  };

  const previous = folderCreationLocks.get(key) || Promise.resolve();
  const result = previous.then(run);
  // guarda uma cópia que nunca rejeita — senão uma falha travaria a fila pra
  // sempre esperando uma promise rejeitada que ninguém mais trata.
  folderCreationLocks.set(key, result.catch(() => undefined));
  return result;
}

/** Sobe um arquivo (buffer) para uma pasta */
export async function uploadFile(accountId: string, params: {
  name: string; mimeType: string; data: Buffer; parentId: string;
}): Promise<{ id: string; name: string; webViewLink: string | null }> {
  const drive = await getDrive(accountId);
  const res = await drive.files.create({
    // appProperties.afcrm: arquivo gerado/subido pelo CRM — o vigia de "arquivos incluídos por fora" (drive-de-fora.service) não relê o que é nosso (16/11).
    requestBody: { name: params.name, parents: [params.parentId], appProperties: { afcrm: '1' } },
    media: { mimeType: params.mimeType, body: Readable.from(params.data) },
    fields: 'id, name, webViewLink',
    supportsAllDrives: true,
  });
  return { id: res.data.id!, name: res.data.name!, webViewLink: res.data.webViewLink || null };
}

/** Renomeia um arquivo/pasta */
export async function renameFile(accountId: string, fileId: string, newName: string) {
  const drive = await getDrive(accountId);
  await drive.files.update({ fileId, requestBody: { name: newName }, supportsAllDrives: true });
}

export function folderLink(folderId: string): string {
  return `https://drive.google.com/drive/folders/${folderId}`;
}

export interface ReceivedDocFile { driveFileId: string; fileName: string; mimeType: string }

/**
 * Organiza a pasta de documentos de um cliente quando o card entra em
 * "Documentação Recebida": acha a pasta onde os anexos dele já estão (o
 * auto-upload do WhatsApp cria uma por cliente), renomeia pro nome do cliente,
 * põe os documentos numa subpasta "COMPRADOR" (renomeados por `nameFor` — a
 * IA; null = não é documento, fica fora da COMPRADOR) e move a pasta inteira
 * pra "LEADS ATIVOS" do setor. Só move e renomeia — nunca apaga nada, e o
 * driveFileId dos anexos continua valendo (o Drive mantém o id ao mover).
 */
/** DESNECESSARIO (Fabio 05/11): documento repetido, que não é documento ou que não vamos usar — sai das outras pastas (e da lista de anexos da vistoria). */
/** FORMULARIOS (Fabio 05/11): formulário de banco que o cliente devolve assinado (autorização USECASA do Santander). */
export type DocFolder = 'COMPRADOR' | 'IMOVEL' | 'VENDEDOR' | 'RAIZ' | 'DESNECESSARIO' | 'FORMULARIOS';

export async function organizeReceivedDocsFolder(accountId: string, params: {
  files: ReceivedDocFile[];
  clientFolderName: string;
  activeLeadsFolderId: string;
  nameFor: (file: ReceivedDocFile) => Promise<string | null>;
  /** Onde cada arquivo fica (Fabio 30/09): COMPRADOR (padrão), IMOVEL
   *  (matrícula, ônus, IPTU...), VENDEDOR (Financiamento Habitacional) ou
   *  RAIZ (direto na pasta do cliente: só a simulação da gente, com o nome original — `nameFor` devolve ''. Fabio 25/11: print do saldo devedor e
   *  descritivo da parcela vão pra DESNECESSARIO). */
  folderFor?: (file: ReceivedDocFile) => Promise<DocFolder>;
  /** Arquivo solto na pasta principal que não está em `files` (a equipe subiu direto no Drive): true = vai pra DESNECESSARIO, nome original (Fabio 26/11). */
  raizSolta?: (file: { id: string; name: string; mimeType: string; createdTime: string; doCrm: boolean }) => boolean;
}): Promise<{ folderId: string; folderUrl: string; named: { from: string; to: string; folder: DocFolder }[]; ignored: string[]; soltos: string[] }> {
  const drive = await getDrive(accountId);
  const conn = await prisma.googleConnection.findUnique({ where: { accountId } });

  const withParents: { file: ReceivedDocFile; parents: string[]; md5: string }[] = [];
  for (const f of params.files) {
    try {
      const r = await drive.files.get({ fileId: f.driveFileId, fields: 'id, parents, trashed, md5Checksum', supportsAllDrives: true });
      if (!r.data.trashed) withParents.push({ file: f, parents: r.data.parents || [], md5: r.data.md5Checksum || '' });
    } catch {
      // arquivo apagado/sem acesso — segue com os outros
    }
  }

  // Pasta do cliente = onde a maioria dos anexos está. Se já tinham ido pra
  // uma "COMPRADOR" (organizado antes), a pasta do cliente é a de cima dela.
  const count = new Map<string, number>();
  for (const w of withParents) for (const p of w.parents) count.set(p, (count.get(p) || 0) + 1);
  let clientFolderId = [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
  if (clientFolderId) {
    const meta = await drive.files.get({ fileId: clientFolderId, fields: 'id, name, parents', supportsAllDrives: true });
    if (/^(comprador|imovel|imóvel|vendedor|desnecessario|desnecessário|formularios|formulários)$/i.test((meta.data.name || '').trim())) clientFolderId = meta.data.parents?.[0] || null;
  }
  // Anexos soltos direto na pasta técnica (ou na raiz): cria a pasta do
  // cliente do zero em vez de renomear a pasta de todo mundo.
  const sharedFolders = new Set([conn?.whatsappAttachmentsFolderId, conn?.rootFolderId].filter(Boolean) as string[]);
  if (!clientFolderId || sharedFolders.has(clientFolderId)) {
    clientFolderId = (await createFolder(accountId, params.clientFolderName, params.activeLeadsFolderId)).id;
  }

  // Já existe a pasta desse cliente em LEADS ATIVOS (feita à mão ou numa organização anterior)? Usa ELA — antes a pasta de anexos do cliente era movida e renomeada pra cá sem olhar,
  // e o cliente ficava com duas pastas de mesmo nome (Robison, Rosana, Calixto, Antonio…, Fabio 15/10). Os arquivos entram nas subpastas dela; a pasta de anexos fica vazia.
  const jaExiste = await findFolderByNormalizedName(accountId, params.activeLeadsFolderId, params.clientFolderName).catch(() => null);
  const reusada = !!jaExiste;
  if (jaExiste && jaExiste !== clientFolderId) clientFolderId = jaExiste;

  const current = await drive.files.get({ fileId: clientFolderId, fields: 'parents', supportsAllDrives: true });
  const oldParents = (current.data.parents || []).filter((p) => p !== params.activeLeadsFolderId).join(',');
  await drive.files.update({
    fileId: clientFolderId,
    addParents: params.activeLeadsFolderId,
    ...(oldParents ? { removeParents: oldParents } : {}),
    ...(reusada ? {} : { requestBody: { name: params.clientFolderName } }), // pasta já existente (feita à mão / nome antigo): mantém o nome que a equipe deu
    fields: 'id',
    supportsAllDrives: true,
  });

  // Subpastas criadas só quando têm arquivo (COMPRADOR sempre existiu).
  const subfolders = new Map<string, string>();
  const folderId = async (f: DocFolder): Promise<string> => {
    if (f === 'RAIZ') return clientFolderId!;
    if (!subfolders.has(f)) {
      // Pasta do cliente feita à mão pode ter "COMPRADORA"/"VENDEDORA" (feminino): usa ela em vez de criar "COMPRADOR" ao lado.
      const feminino: Partial<Record<DocFolder, string>> = { COMPRADOR: 'COMPRADORA', VENDEDOR: 'VENDEDORA' };
      const exata = await findFolder(accountId, f, clientFolderId!).catch(() => null);
      const alt = !exata && feminino[f] ? await findFolder(accountId, feminino[f]!, clientFolderId!).catch(() => null) : null;
      subfolders.set(f, exata || alt || (await createFolder(accountId, f, clientFolderId!)).id);
    }
    return subfolders.get(f)!;
  };
  await folderId('COMPRADOR');
  const used = new Map<string, number>();
  const named: { from: string; to: string; folder: DocFolder }[] = [];
  const ignored: string[] = [];
  // Mesmo arquivo mandado de novo (conteúdo idêntico — md5 do Drive): vale o mais NOVO; os de antes vão pra DESNECESSARIO (Fabio 05/11). `files` vem do mais antigo pro mais novo.
  const ultimoPorMd5 = new Map<string, string>();
  for (const w of withParents) if (w.md5) ultimoPorMd5.set(w.md5, w.file.driveFileId);
  for (const { file, parents, md5 } of withParents) {
    let folder: DocFolder = params.folderFor ? await params.folderFor(file).catch(() => 'COMPRADOR' as DocFolder) : 'COMPRADOR';
    // RAIZ também passa pelo nome (Fabio 24/11, Fernanda Karita: 26 prints do app da CAIXA — descritivo da parcela, saldo devedor — ficavam soltos como "foto-….jpg" na
    // pasta principal, porque a RAIZ era só pra simulação, que guarda o nome original). A simulação continua com o nome dela (nameFor devolve '') e sem a regra do repetido.
    let base = await params.nameFor(file).catch(() => undefined);
    const repetido = !!md5 && ultimoPorMd5.get(md5) !== file.driveFileId && (folder !== 'RAIZ' || !!base);
    if (base === null) { ignored.push(file.fileName); folder = 'DESNECESSARIO'; base = ''; } // não é documento: sai das pastas de documento, nome original
    else if (repetido) { folder = 'DESNECESSARIO'; base = base ? `REPETIDO - ${base}` : base; }
    const ext = (file.fileName.match(/\.[a-z0-9]{2,5}$/i)?.[0] || '').toLowerCase();
    let name = file.fileName;
    if (base) {
      const n = (used.get(base) || 0) + 1;
      used.set(base, n);
      name = `${base}${n > 1 ? ` ${n}` : ''}${ext}`;
    }
    const target = await folderId(folder);
    const removeParents = parents.filter((p) => p !== target).join(',');
    await drive.files.update({
      fileId: file.driveFileId,
      addParents: target,
      ...(removeParents ? { removeParents } : {}),
      requestBody: { name },
      fields: 'id',
      supportsAllDrives: true,
    });
    named.push({ from: file.fileName, to: name, folder });
  }

  // Pasta principal: só fica a simulação (Fabio 26/11, "pra DESNECESSARIO"). O que a equipe subiu direto na raiz e o organizador não conhece sai pela regra `raizSolta`.
  const soltos: string[] = [];
  if (params.raizSolta) {
    const conhecidos = new Set(params.files.map((f) => f.driveFileId));
    const r = await drive.files.list({
      q: `'${clientFolderId}' in parents and trashed = false and mimeType != 'application/vnd.google-apps.folder'`,
      fields: 'files(id, name, mimeType, createdTime, appProperties)', pageSize: 200, supportsAllDrives: true, includeItemsFromAllDrives: true,
    });
    for (const f of r.data.files || []) {
      if (!f.id || conhecidos.has(f.id)) continue;
      if (!params.raizSolta({ id: f.id, name: f.name || '', mimeType: f.mimeType || '', createdTime: f.createdTime || '', doCrm: f.appProperties?.afcrm === '1' })) continue;
      await drive.files.update({ fileId: f.id, addParents: await folderId('DESNECESSARIO'), removeParents: clientFolderId!, fields: 'id', supportsAllDrives: true });
      soltos.push(f.name || f.id);
    }
  }

  return { folderId: clientFolderId, folderUrl: folderLink(clientFolderId), named, ignored, soltos };
}

// ─── Base de conhecimento (leitura de documentos da pasta) ──────────────────

/** Tipos de arquivo que sabemos ler para a base de conhecimento. */
export const KNOWLEDGE_MIME_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document', // .docx
  'application/msword', // .doc (legado)
  'application/vnd.google-apps.document', // Google Docs
] as const;

export interface DriveFileMeta {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime: string | null;
}

/** Lista os arquivos (Word/PDF/Google Docs) dentro de uma pasta do Drive. */
export async function listKnowledgeFiles(accountId: string, folderId: string): Promise<DriveFileMeta[]> {
  const drive = await getDrive(accountId);
  const mimeQ = KNOWLEDGE_MIME_TYPES.map(m => `mimeType = '${m}'`).join(' or ');
  const res = await drive.files.list({
    q: `'${folderId}' in parents and (${mimeQ}) and trashed = false`,
    fields: 'files(id, name, mimeType, modifiedTime)',
    orderBy: 'name',
    pageSize: 500,
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  });
  return (res.data.files || []).map(f => ({
    id: f.id!, name: f.name!, mimeType: f.mimeType!, modifiedTime: f.modifiedTime || null,
  }));
}

/** Baixa o conteúdo de um arquivo do Drive como Buffer (Google Docs são exportados como texto). */
/** Troca o conteúdo de um arquivo do Drive (mesmo id, mesmo nome e lugar). */
export async function updateFileContent(accountId: string, fileId: string, mimeType: string, data: Buffer): Promise<void> {
  const drive = await getDrive(accountId);
  await drive.files.update({ fileId, media: { mimeType, body: Readable.from(data) }, supportsAllDrives: true });
}
export async function downloadDriveFile(accountId: string, fileId: string, mimeType: string): Promise<Buffer> {
  const drive = await getDrive(accountId);
  if (mimeType === 'application/vnd.google-apps.document') {
    const res = await drive.files.export(
      { fileId, mimeType: 'text/plain' },
      { responseType: 'arraybuffer' },
    );
    return Buffer.from(res.data as ArrayBuffer);
  }
  const res = await drive.files.get(
    { fileId, alt: 'media', supportsAllDrives: true },
    { responseType: 'arraybuffer' },
  );
  return Buffer.from(res.data as ArrayBuffer);
}

/** HEIC/HEIF = formato padrão de foto do iPhone. A Anthropic não lê esse
 *  formato direto (só JPEG/PNG/GIF/WebP) — achado num caso real: a foto do
 *  RG e do comprovante de residência de um cliente estavam em HEIC e
 *  sumiam CALADAS de toda conferência de documento (nem entravam, nem
 *  apareciam como "deixado de fora" — o filtro de tipo simplesmente as
 *  descartava antes de qualquer outra lógica rodar). */
export const HEIC_MIME_TYPES = ['image/heic', 'image/heif'];

/** Converte um buffer HEIC/HEIF pra JPEG — usado tanto pra arquivo baixado
 *  do Drive quanto pra anexo do WhatsApp já salvo no banco (mesmo formato,
 *  duas origens). Se o mimeType não for HEIC/HEIF, devolve sem mexer. */
export async function convertHeicIfNeeded(buffer: Buffer, mimeType: string): Promise<{ buffer: Buffer; mimeType: string }> {
  if (!HEIC_MIME_TYPES.includes(mimeType)) return { buffer, mimeType };
  try {
    const converted = await convertHeic({ buffer, format: 'JPEG', quality: 0.92 });
    return { buffer: Buffer.from(converted), mimeType: 'image/jpeg' };
  } catch (err) {
    console.error('[Drive] Falha ao converter HEIC/HEIF:', (err as any)?.message);
    throw new Error('Falha ao converter a foto (formato HEIC/HEIF) para um formato legível.');
  }
}

/** Baixa um arquivo do Drive já pronto pra mandar pra visão da IA —
 *  converte HEIC/HEIF pra JPEG automaticamente (ver HEIC_MIME_TYPES).
 *  Devolve o mimeType efetivo do buffer retornado, que pode não ser mais o
 *  mimeType original do arquivo no Drive. */
export async function downloadDriveFileForVision(accountId: string, fileId: string, mimeType: string): Promise<{ buffer: Buffer; mimeType: string }> {
  const buffer = await downloadDriveFile(accountId, fileId, mimeType);
  return convertHeicIfNeeded(buffer, mimeType);
}

/**
 * OCR de um PDF/imagem via Google Drive: copia o arquivo como Google Doc (o Drive
 * roda OCR na conversão), lê o texto e apaga a cópia temporária. Reaproveita a
 * conexão do Drive — sem serviço nem custo extra de OCR.
 */
export async function ocrDriveFileToText(accountId: string, fileId: string): Promise<string> {
  const drive = await getDrive(accountId);
  let tempDocId: string | undefined;
  try {
    const copy = await drive.files.copy({
      fileId,
      requestBody: { name: `__ocr_tmp_${Date.now()}`, mimeType: 'application/vnd.google-apps.document' },
      ocrLanguage: 'pt',
      supportsAllDrives: true,
    });
    tempDocId = copy.data.id || undefined;
    if (!tempDocId) return '';
    const exported = await drive.files.export(
      { fileId: tempDocId, mimeType: 'text/plain' },
      { responseType: 'arraybuffer' },
    );
    return Buffer.from(exported.data as ArrayBuffer).toString('utf-8').trim();
  } finally {
    if (tempDocId) await drive.files.delete({ fileId: tempDocId, supportsAllDrives: true }).catch(() => {});
  }
}

/**
 * Cria (ou reutiliza) a pasta do cliente dentro da pasta-raiz e sobe todos os
 * documentos capturados do lead que ainda não foram enviados. Retorna o link
 * da pasta e a lista de arquivos enviados.
 */
export async function organizeLeadDocsToDrive(params: {
  accountId: string;
  leadId: string;
  clientFolderName: string;
  /** sub-pasta dentro da raiz onde criar a pasta do cliente (ex: "LEADS ATIVOS"); opcional */
  destinationFolderName?: string;
}): Promise<{ folderId: string; folderName: string; folderUrl: string; parentFolderName: string; uploaded: string[]; alreadyThere: number; noRoot?: boolean }> {
  const { accountId, leadId, clientFolderName, destinationFolderName } = params;

  const conn = await prisma.googleConnection.findUnique({ where: { accountId } });
  if (!conn?.refreshToken) throw new Error('Google Drive não conectado');
  if (!conn.rootFolderId) return { folderId: '', folderName: '', folderUrl: '', parentFolderName: '', uploaded: [], alreadyThere: 0, noRoot: true };

  // define onde a pasta do cliente será criada: raiz ou uma sub-pasta (ex: "LEADS ATIVOS")
  let parentId = conn.rootFolderId;
  let parentFolderName = conn.rootFolderName || 'raiz';
  const dest = destinationFolderName?.trim();
  if (dest) {
    const destFolder = await createFolder(accountId, dest, conn.rootFolderId);
    parentId = destFolder.id;
    parentFolderName = destFolder.name;
  }

  // pasta do cliente dentro do destino
  const existente = await findFolderByNormalizedName(accountId, parentId, clientFolderName.trim()).catch(() => null); // a mais antiga, mesmo com nome cortado/sufixo de banco
  const folder = existente ? { id: existente, name: await getFolderName(accountId, existente).catch(() => clientFolderName.trim()), existed: true } : await createFolder(accountId, clientFolderName.trim(), parentId);

  // anexos do lead ainda não enviados (com bytes)
  const attachments = await prisma.messageAttachment.findMany({
    where: { leadId, driveFileId: null, NOT: { data: null } },
    orderBy: { createdAt: 'asc' },
  });

  const uploaded: string[] = [];
  for (const att of attachments) {
    if (!att.data) continue;
    const up = await uploadFile(accountId, {
      name: att.fileName,
      mimeType: att.mimeType,
      data: Buffer.from(att.data),
      parentId: folder.id,
    });
    // marca como enviado e limpa os bytes do banco (economia de espaço)
    await prisma.messageAttachment.update({
      where: { id: att.id },
      data: { driveFileId: up.id, data: null },
    });
    uploaded.push(att.fileName);
  }

  const alreadyThere = await prisma.messageAttachment.count({ where: { leadId, NOT: { driveFileId: null } } });

  return {
    folderId: folder.id,
    folderName: folder.name,
    folderUrl: folderLink(folder.id),
    parentFolderName,
    uploaded,
    alreadyThere: alreadyThere - uploaded.length,
  };
}

/**
 * Sobe UM anexo (já salvo com bytes) direto para a pasta do cliente no Drive e
 * limpa os bytes do banco. Chamado em segundo plano assim que um anexo do
 * WhatsApp chega/é enviado — evita acumular peso no Postgres (foi a causa do
 * disco cheio em 2026-08-05). Se o Drive não estiver configurado (sem conexão
 * ou sem pasta-raiz), não faz nada — o anexo fica no banco como antes, e
 * alguém organiza manualmente depois (botão/assistente).
 */
/**
 * Organização única dos anexos ANTIGOS da pasta técnica do WhatsApp.
 *
 * Até 2026-08-26 o arquivamento periódico salvava arquivo solto com o nome do
 * cliente no prefixo ("João Silva — foto.jpg"); depois passou a usar subpasta
 * por cliente ("João Silva/foto.jpg"), igual ao auto-upload. Isso deixou os
 * dois formatos misturados na mesma pasta. Esta rotina move os soltos para a
 * subpasta certa e tira o prefixo do nome.
 *
 * - Só MOVE e RENOMEIA: nada é apagado, e o `driveFileId` guardado no banco
 *   continua válido (o Drive mantém o id ao mover) — os anexos seguem abrindo
 *   normal na Inbox.
 * - Arquivo cujo nome não tem o separador " — " é deixado quieto, sem adivinhar
 *   a quem pertence.
 * - `dryRun` só conta e devolve exemplos, sem tocar em nada.
 * - Processa no máximo `limit` por chamada (cota da API do Drive); `remaining`
 *   diz se ainda sobrou pra uma próxima rodada.
 */
export async function reorganizeWhatsAppArchive(
  accountId: string,
  opts: { dryRun?: boolean; limit?: number } = {},
): Promise<{
  dryRun: boolean;
  totalFlatFiles: number;
  eligible: number;
  moved: number;
  skippedNoSeparator: number;
  errors: number;
  remaining: number;
  sample: { from: string; toFolder: string; newName: string }[];
}> {
  const dryRun = opts.dryRun !== false; // seguro por padrão: só simula
  const limit = opts.limit ?? 300;

  const conn = await prisma.googleConnection.findUnique({ where: { accountId } });
  if (!conn?.refreshToken || !conn.rootFolderId) throw new Error('Conecte o Google Drive e escolha a pasta-raiz primeiro');

  const techFolderId = await findFolder(accountId, WHATSAPP_ARCHIVE_FOLDER, conn.rootFolderId);
  if (!techFolderId) {
    return { dryRun, totalFlatFiles: 0, eligible: 0, moved: 0, skippedNoSeparator: 0, errors: 0, remaining: 0, sample: [] };
  }

  // Lista PAGINADA: listFolderContents() para em 200 e aqui pode ter muito mais.
  const drive = await getDrive(accountId);
  const flat: { id: string; name: string }[] = [];
  let pageToken: string | undefined;
  do {
    const res = await drive.files.list({
      q: `'${techFolderId}' in parents and trashed = false and mimeType != 'application/vnd.google-apps.folder'`,
      fields: 'nextPageToken, files(id, name)',
      pageSize: 1000,
      pageToken,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    });
    for (const f of res.data.files || []) {
      if (f.id && f.name) flat.push({ id: f.id, name: f.name });
    }
    pageToken = res.data.nextPageToken || undefined;
  } while (pageToken);

  const SEP = ' — ';
  let skippedNoSeparator = 0;
  const eligible: { id: string; name: string; client: string; newName: string }[] = [];
  for (const f of flat) {
    const idx = f.name.indexOf(SEP); // primeiro separador: o nome do cliente vem antes
    if (idx <= 0) { skippedNoSeparator++; continue; }
    const client = f.name.slice(0, idx).trim();
    const newName = f.name.slice(idx + SEP.length).trim();
    if (!client || !newName) { skippedNoSeparator++; continue; }
    eligible.push({ id: f.id, name: f.name, client, newName });
  }

  const batch = eligible.slice(0, limit);
  const sample = batch.slice(0, 10).map((e) => ({ from: e.name, toFolder: e.client, newName: e.newName }));

  if (dryRun) {
    return {
      dryRun: true,
      totalFlatFiles: flat.length,
      eligible: eligible.length,
      moved: 0,
      skippedNoSeparator,
      errors: 0,
      remaining: eligible.length,
      sample,
    };
  }

  const folderCache = new Map<string, string>();
  let moved = 0;
  let errors = 0;
  for (const e of batch) {
    try {
      let folderId = folderCache.get(e.client);
      if (!folderId) {
        folderId = (await createFolder(accountId, e.client, techFolderId)).id;
        folderCache.set(e.client, folderId);
      }
      // Move e renomeia numa chamada só — metade das requisições à API do Drive.
      const current = await drive.files.get({ fileId: e.id, fields: 'parents', supportsAllDrives: true });
      await drive.files.update({
        fileId: e.id,
        addParents: folderId,
        removeParents: (current.data.parents || []).join(','),
        requestBody: { name: e.newName },
        supportsAllDrives: true,
      });
      moved++;
    } catch (err) {
      errors++;
      console.error('[Drive] Falha ao reorganizar anexo antigo:', e.name, (err as any)?.message);
    }
  }

  return {
    dryRun: false,
    totalFlatFiles: flat.length,
    eligible: eligible.length,
    moved,
    skippedNoSeparator,
    errors,
    remaining: Math.max(0, eligible.length - moved),
    sample,
  };
}

/** Pasta técnica onde TODO anexo de WhatsApp é guardado (auto-upload e
 *  arquivamento periódico usam a mesma). Fica separada de propósito: a
 *  organização manual do usuário na pasta-raiz (ex.: "1. LEADS ATIVOS",
 *  "3. CONCLUIDOS") nunca deve ser poluída com uma pasta por cliente.
 *  Só usada quando NÃO há uma pasta de anexos escolhida (conn
 *  .whatsappAttachmentsFolderId) — ver resolveAttachmentParentFolder. */
const WHATSAPP_ARCHIVE_FOLDER = 'WhatsApp — arquivo automático';

/** Figurinha do WhatsApp (webp / "sticker-…"): NÃO vai pra pasta do cliente nem entra em documentação — fica numa pasta própria "FIGURINHAS" (Fabio 14/10). */
export const isStickerAttachment = (a: { mimeType: string; fileName?: string | null }) => /^sticker-/i.test(a.fileName || '') || a.mimeType === 'image/webp';
/** Áudio e vídeo (do cliente ou nossos): também NÃO vão pra pasta do cliente (Fabio 14–15/10) — ficam nas pastas próprias "AUDIOS" e "VIDEOS". */
export const isAudioAttachment = (a: { mimeType: string }) => /^audio\//i.test(a.mimeType);
/** Pasta lateral de um anexo que não é documento: figurinha → FIGURINHAS, áudio → AUDIOS, vídeo → VIDEOS; null = segue a regra normal (pasta do cliente). */
export const isVideoAttachment = (a: { mimeType: string }) => /^video\//i.test(a.mimeType);
/** Captura de tela ("Captura de Tela 2026-10-14 às 17.01.10.png", "Screenshot_…", "Screen Shot …"): também NÃO vai pra pasta do cliente (Fabio 15/10) — pasta própria "CAPTURAS DE TELA". */
export const isScreenshotAttachment = (a: { fileName?: string | null }) => /^(captura de (tela|ecr[ãa]|pantalla)|screen ?shot)/i.test((a.fileName || '').trim());
export type SideFolder = 'FIGURINHAS' | 'AUDIOS' | 'VIDEOS' | 'CAPTURAS DE TELA';
export const sideFolderName = (a: { mimeType: string; fileName?: string | null }): SideFolder | null => (isStickerAttachment(a) ? 'FIGURINHAS' : isAudioAttachment(a) ? 'AUDIOS' : isVideoAttachment(a) ? 'VIDEOS' : isScreenshotAttachment(a) ? 'CAPTURAS DE TELA' : null);
async function sideFolderId(accountId: string, conn: { rootFolderId: string | null; whatsappAttachmentsFolderId: string | null }, name: SideFolder): Promise<string> {
  const parent = conn.whatsappAttachmentsFolderId || conn.rootFolderId;
  if (!parent) throw new Error('Drive sem pasta-raiz');
  return (await createFolder(accountId, name, parent)).id;
}
const stickersFolderId = (accountId: string, conn: { rootFolderId: string | null; whatsappAttachmentsFolderId: string | null }) => sideFolderId(accountId, conn, 'FIGURINHAS');

/** Leva pra pasta FIGURINHAS as figurinhas que já estavam salvas nas pastas dos clientes. */
export async function moveExistingStickersToFolder(accountId: string): Promise<{ moved: number; errors: number; folderId: string }> {
  const conn = await prisma.googleConnection.findUnique({ where: { accountId } });
  if (!conn?.refreshToken || !conn.rootFolderId) throw new Error('Conecte o Google Drive e escolha a pasta-raiz primeiro');
  const folderId = await stickersFolderId(accountId, conn);
  const drive = await getDrive(accountId);
  const atts = await prisma.messageAttachment.findMany({
    where: { driveFileId: { not: null }, OR: [{ fileName: { startsWith: 'sticker-' } }, { mimeType: 'image/webp' }] },
    select: { driveFileId: true },
  });
  let moved = 0, errors = 0;
  for (const a of atts) {
    try {
      const r = await drive.files.get({ fileId: a.driveFileId!, fields: 'id, parents, trashed', supportsAllDrives: true });
      if (r.data.trashed || (r.data.parents || []).includes(folderId)) continue;
      await drive.files.update({ fileId: a.driveFileId!, addParents: folderId, ...(r.data.parents?.length ? { removeParents: r.data.parents.join(',') } : {}), fields: 'id', supportsAllDrives: true });
      moved++;
    } catch { errors++; }
  }
  return { moved, errors, folderId };
}

/** Leva pras pastas FIGURINHAS, AUDIOS e VIDEOS o que já estava salvo nas pastas dos clientes. Devolve o que moveu por pasta. */
export async function moveExistingSideFiles(accountId: string, only?: SideFolder[]): Promise<{ moved: Record<string, number>; errors: number }> {
  const conn = await prisma.googleConnection.findUnique({ where: { accountId } });
  if (!conn?.refreshToken || !conn.rootFolderId) throw new Error('Conecte o Google Drive e escolha a pasta-raiz primeiro');
  const drive = await getDrive(accountId);
  const folders: Record<string, string> = {};
  const atts = await prisma.messageAttachment.findMany({
    where: { driveFileId: { not: null }, OR: [{ fileName: { startsWith: 'sticker-' } }, { mimeType: 'image/webp' }, { mimeType: { startsWith: 'audio/' } }, { mimeType: { startsWith: 'video/' } }, { fileName: { startsWith: 'Captura de', mode: 'insensitive' } }, { fileName: { startsWith: 'Screenshot', mode: 'insensitive' } }, { fileName: { startsWith: 'Screen Shot', mode: 'insensitive' } }] },
    select: { driveFileId: true, mimeType: true, fileName: true },
  });
  const moved: Record<string, number> = { FIGURINHAS: 0, AUDIOS: 0, VIDEOS: 0, 'CAPTURAS DE TELA': 0 };
  let errors = 0;
  for (const a of atts) {
    const name = sideFolderName(a);
    if (!name || (only && !only.includes(name))) continue;
    try {
      const folderId = (folders[name] ||= await sideFolderId(accountId, conn, name));
      const r = await drive.files.get({ fileId: a.driveFileId!, fields: 'id, parents, trashed', supportsAllDrives: true });
      if (r.data.trashed || (r.data.parents || []).includes(folderId)) continue;
      await drive.files.update({ fileId: a.driveFileId!, addParents: folderId, ...(r.data.parents?.length ? { removeParents: r.data.parents.join(',') } : {}), fields: 'id', supportsAllDrives: true });
      moved[name]++;
    } catch { errors++; }
  }
  return { moved, errors };
}

type LeadFolderInfo = {
  name: string | null;
  customFields?: unknown;
  contact?: { phone: string | null; whatsappPhone: string | null } | null;
};

/** Telefone do cliente pronto pra virar nome de pasta: DDD + número, só
 *  dígitos, SEM o DDI 55 (ex.: "5561999998888" → "61999998888"). Null quando o
 *  lead não tem telefone utilizável (grupo de WhatsApp, lead criado à mão sem
 *  número) — nesse caso o chamador usa o nome do cliente. */
function leadPhoneFolderName(lead: LeadFolderInfo): string | null {
  const cf = (lead.customFields || {}) as Record<string, unknown>;
  const raw = String(cf.telefone_1 || lead.contact?.whatsappPhone || lead.contact?.phone || '').replace(/\D/g, '');
  if (!raw) return null;
  let d = raw;
  if (d.length >= 12 && d.startsWith('55')) d = d.slice(2); // tira o DDI
  if (d.length < 10 || d.length > 11) return null; // não parece DDD + número
  return d;
}

/** Pasta-pai onde um anexo de WhatsApp deve ser guardado no Drive.
 *  - Com pasta de anexos escolhida (conn.whatsappAttachmentsFolderId):
 *    <essa pasta>/<telefone do cliente, ou o nome se não houver telefone>.
 *  - Sem ela: <raiz>/WhatsApp — arquivo automático/<nome do cliente>
 *    (comportamento antigo).
 *  Auto-upload e rede de segurança chamam ESTA função — os dois precisam
 *  escrever no mesmo lugar, senão os arquivos de um cliente se espalham. */
async function resolveAttachmentParentFolder(
  accountId: string,
  conn: { rootFolderId: string | null; whatsappAttachmentsFolderId: string | null },
  lead: LeadFolderInfo,
): Promise<string> {
  const nameFallback = (lead.name || 'Sem nome').trim() || 'Sem nome';
  if (conn.whatsappAttachmentsFolderId) {
    const sub = leadPhoneFolderName(lead) || nameFallback;
    return (await createFolder(accountId, sub, conn.whatsappAttachmentsFolderId)).id;
  }
  const archiveRoot = await createFolder(accountId, WHATSAPP_ARCHIVE_FOLDER, conn.rootFolderId!);
  return (await createFolder(accountId, nameFallback, archiveRoot.id)).id;
}

/** Espera entre tentativas do auto-upload (ms) — só usado dentro de
 *  autoUploadAttachmentToDrive, pra dar tempo de uma falha passageira (rede,
 *  token expirando, instabilidade momentânea do Drive) se resolver sozinha
 *  sem precisar esperar a rodada periódica (que só passa de novo em até 2
 *  dias). Curto de propósito: é fire-and-forget, não pode segurar o envio. */
const AUTO_UPLOAD_RETRY_DELAYS_MS = [3000, 10000];

export async function autoUploadAttachmentToDrive(accountId: string, leadId: string, attachmentId: string): Promise<void> {
  const conn = await prisma.googleConnection.findUnique({ where: { accountId } });
  if (!conn?.refreshToken || !conn.rootFolderId) return;

  const [att, lead] = await Promise.all([
    prisma.messageAttachment.findUnique({ where: { id: attachmentId } }),
    prisma.lead.findUnique({
      where: { id: leadId },
      select: { name: true, isGroup: true, customFields: true, contact: { select: { phone: true, whatsappPhone: true } } },
    }),
  ]);
  if (!att || !att.data || att.driveFileId) return;
  // Arquivo de GRUPO não sobe sozinho — o Fabio pediu que grupo só vá pro Drive
  // manualmente (botão/assistente de organizar). Os bytes ficam no banco; a
  // rede de segurança (archiveOldAttachmentsAutomatic) também pula grupo.
  if (lead?.isGroup) return;

  // Achado ao vivo em 2026-09-04: um anexo (cliente "Corretor Daniel") nunca
  // chegou a subir pro Drive e não sobrou nem rastro de erro visível — provável
  // falha passageira na primeira (e única) tentativa. Antes disso o auto-upload
  // tentava só UMA vez e, se falhasse, ficava só esperando o arquivamento
  // periódico pegar em até 2 dias — o usuário pediu explicitamente que o anexo
  // seja salvo "na mesma hora" que chega, então agora tenta de novo (com
  // pausa curta) antes de desistir e deixar pra rodada periódica.
  let lastErr: unknown;
  for (let attempt = 1; attempt <= AUTO_UPLOAD_RETRY_DELAYS_MS.length + 1; attempt++) {
    try {
      // Onde guardar: <pasta de anexos>/<telefone do cliente> se configurada;
      // senão <raiz>/WhatsApp — arquivo automático/<nome>. Ver
      // resolveAttachmentParentFolder.
      const parentId = sideFolderName(att) ? await sideFolderId(accountId, conn, sideFolderName(att)!) : await resolveAttachmentParentFolder(accountId, conn, lead ?? { name: null });
      const up = await uploadFile(accountId, {
        name: att.fileName,
        mimeType: att.mimeType,
        data: Buffer.from(att.data),
        parentId,
      });
      await prisma.messageAttachment.update({
        where: { id: att.id },
        data: { driveFileId: up.id, data: null },
      });
      return; // sucesso — não precisa das próximas tentativas
    } catch (err) {
      lastErr = err;
      const delay = AUTO_UPLOAD_RETRY_DELAYS_MS[attempt - 1];
      if (delay === undefined) break; // já era a última tentativa
      console.error(`[Drive] Auto-upload do anexo ${attachmentId} falhou (tentativa ${attempt}), tentando de novo em ${delay}ms:`, (err as any)?.message);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  // As 3 tentativas falharam: relança pro .catch() de quem chamou (loga o erro
  // final) — os bytes continuam no banco, e o arquivamento periódico ainda
  // pega esse anexo depois como última rede de segurança.
  await noteDriveError(accountId, lastErr);
  throw lastErr;
}

/**
 * Limpeza única: sobe para o Drive todos os anexos antigos que ainda estão com
 * bytes guardados no banco (de antes do auto-upload existir), agrupados por
 * cliente. Usado para liberar espaço do Postgres de uma vez.
 */
export async function bulkArchiveOldAttachments(accountId: string): Promise<{ archived: number; errors: number; leads: number }> {
  const conn = await prisma.googleConnection.findUnique({ where: { accountId } });
  if (!conn?.refreshToken || !conn.rootFolderId) throw new Error('Conecte o Google Drive e escolha a pasta-raiz primeiro');

  const attachments = await prisma.messageAttachment.findMany({
    where: { driveFileId: null, NOT: { data: null } },
    orderBy: { createdAt: 'asc' },
  });
  const leadIds = [...new Set(attachments.map(a => a.leadId))];
  const leads = await prisma.lead.findMany({
    where: { id: { in: leadIds } },
    select: { id: true, name: true, isGroup: true, customFields: true, contact: { select: { phone: true, whatsappPhone: true } } },
  });
  const leadById = new Map(leads.map(l => [l.id, l]));

  const byLead = new Map<string, { lead: typeof leads[number]; items: typeof attachments }>();
  for (const att of attachments) {
    const lead = leadById.get(att.leadId);
    if (!lead) continue;       // lead pode ter sido excluído
    if (lead.isGroup) continue; // grupo não sobe sozinho (só manualmente)
    if (!byLead.has(att.leadId)) byLead.set(att.leadId, { lead, items: [] as any });
    byLead.get(att.leadId)!.items.push(att);
  }

  let archived = 0;
  let errors = 0;
  for (const [, group] of byLead) {
    try {
      const folderId = await resolveAttachmentParentFolder(accountId, conn, group.lead);
      for (const att of group.items) {
        if (!att.data) continue;
        try {
          const up = await uploadFile(accountId, {
            name: att.fileName, mimeType: att.mimeType, data: Buffer.from(att.data), parentId: sideFolderName(att) ? await sideFolderId(accountId, conn, sideFolderName(att)!) : folderId,
          });
          await prisma.messageAttachment.update({ where: { id: att.id }, data: { driveFileId: up.id, data: null } });
          archived++;
        } catch {
          errors++;
        }
      }
    } catch {
      errors += group.items.length;
    }
  }

  return { archived, errors, leads: byLead.size };
}

/**
 * Arquivamento automático de anexos ANTIGOS (padrão: 30+ dias) — roda sozinho em
 * segundo plano para o Postgres não encher de novo (ver incidente 2026-08-05),
 * mas sem mexer nas pastas organizadas pelo usuário: tudo cai numa pasta técnica
 * própria ("WhatsApp — arquivo automático"), separada da estrutura de clientes.
 * Anexos recentes ficam no CRM (com miniatura) até o usuário organizar manualmente.
 */
export async function archiveOldAttachmentsAutomatic(accountId: string, olderThanDays = 2): Promise<{ archived: number; errors: number }> {
  const conn = await prisma.googleConnection.findUnique({ where: { accountId } });
  if (!conn?.refreshToken || !conn.rootFolderId) return { archived: 0, errors: 0 };

  // Janela curta (2 dias, era 30) porque agora o anexo sobe pro Drive JÁ na
  // chegada/envio. Se depois de 2 dias ainda tem bytes no banco, foi upload que
  // falhou (ou anexo de antes desta mudança) — é exatamente o que essa rede de
  // segurança tem que recolher, não algo pra segurar por um mês. Segurar 30 dias
  // foi o que deixou o disco encher duas vezes.
  const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000);

  // Grupo não sobe sozinho (só manualmente) — tira da jogada logo na query pra
  // não ocupar as 200 vagas por rodada com anexo que nunca vai ser arquivado.
  const groupLeadIds = (await prisma.lead.findMany({ where: { isGroup: true }, select: { id: true } })).map((l) => l.id);

  // Sem `data` aqui de propósito: carregar os bytes de 200 anexos de uma vez
  // estourava a memória do container (arquivo grande × 200) e o arquivamento
  // simplesmente não rodava — justo quando o disco mais precisava dele. Os bytes
  // são lidos um a um dentro do laço.
  const attachments = await prisma.messageAttachment.findMany({
    where: {
      driveFileId: null,
      NOT: { data: null },
      createdAt: { lt: cutoff },
      ...(groupLeadIds.length ? { leadId: { notIn: groupLeadIds } } : {}),
    },
    orderBy: { createdAt: 'asc' },
    select: { id: true, leadId: true, fileName: true, mimeType: true },
    take: 200, // por execução — evita rodadas gigantes de uma vez
  });
  if (!attachments.length) return { archived: 0, errors: 0 };

  const leadIds = [...new Set(attachments.map(a => a.leadId))];
  const leads = await prisma.lead.findMany({
    where: { id: { in: leadIds } },
    select: { id: true, name: true, isGroup: true, customFields: true, contact: { select: { phone: true, whatsappPhone: true } } },
  });
  const leadById = new Map(leads.map(l => [l.id, l]));

  // Cache por lead pra não repetir a busca/criação de pasta no Drive a cada
  // anexo do mesmo cliente dentro da mesma rodada. O destino real (pasta de
  // anexos + telefone, ou pasta técnica + nome) sai do resolveAttachmentParent
  // Folder — MESMA regra do auto-upload, senão os arquivos de um cliente se
  // espalham entre dois lugares.
  const leadFolderIds = new Map<string, string>();
  async function folderForLead(leadId: string): Promise<string> {
    const cached = leadFolderIds.get(leadId);
    if (cached) return cached;
    const lead = leadById.get(leadId) ?? { name: null };
    const id = await resolveAttachmentParentFolder(accountId, conn!, lead);
    leadFolderIds.set(leadId, id);
    return id;
  }

  let archived = 0;
  let errors = 0;
  for (const att of attachments) {
    try {
      if (leadById.get(att.leadId)?.isGroup) continue; // trava extra (a query já filtra)
      // Lê os bytes só deste anexo, agora — mantém a memória constante por
      // rodada, independente do tamanho do lote.
      const withData = await prisma.messageAttachment.findUnique({
        where: { id: att.id },
        select: { data: true },
      });
      if (!withData?.data) continue; // já foi arquivado por outro caminho nesse meio-tempo
      const up = await uploadFile(accountId, {
        name: att.fileName,
        mimeType: att.mimeType,
        data: Buffer.from(withData.data),
        parentId: sideFolderName(att) ? await sideFolderId(accountId, conn!, sideFolderName(att)!) : await folderForLead(att.leadId),
      });
      await prisma.messageAttachment.update({ where: { id: att.id }, data: { driveFileId: up.id, data: null } });
      archived++;
    } catch (err) {
      errors++;
      console.error('[Drive] Arquivamento automático falhou:', (err as any)?.message);
    }
  }

  return { archived, errors };
}

/** Roda o arquivamento automático (2+ dias) para TODAS as contas com Drive conectado. */
export async function archiveOldAttachmentsAllAccounts(): Promise<void> {
  const conns = await prisma.googleConnection.findMany({
    where: { rootFolderId: { not: null } },
    select: { accountId: true },
  });
  for (const conn of conns) {
    try {
      const result = await archiveOldAttachmentsAutomatic(conn.accountId);
      if (result.archived > 0 || result.errors > 0) {
        console.log(`[Drive] Arquivamento automático accountId=${conn.accountId}: ${result.archived} arquivados, ${result.errors} erros`);
      }
    } catch (err) {
      console.error(`[Drive] Arquivamento automático falhou para accountId=${conn.accountId}:`, (err as any)?.message);
    }
  }
}

// ─── Navegação/gestão geral do Drive (usado pelo assistente de chat) ────────

/**
 * Acha uma pasta pelo nome dentro da pasta-raiz configurada — direto na raiz,
 * ou dentro de UMA sub-pasta dela (ex: "LEADS ATIVOS"), que é onde
 * organizeLeadDocsToDrive costuma criar as pastas de cliente. Não cria nada,
 * só procura. Serve tanto para achar "a pasta do cliente Fulano" quanto
 * qualquer outra pasta pelo nome (ex: "LEADS ATIVOS" em si).
 */
export async function findFolderByNameUnderRoot(accountId: string, name: string): Promise<{ folderId: string; path: string } | null> {
  const conn = await prisma.googleConnection.findUnique({ where: { accountId } });
  if (!conn?.rootFolderId) return null;

  const trimmed = name.trim();
  if (!trimmed) return null;

  const direct = await findFolder(accountId, trimmed, conn.rootFolderId);
  if (direct) return { folderId: direct, path: conn.rootFolderName || 'raiz' };

  const subfolders = await listFolders(accountId, conn.rootFolderId);
  for (const sub of subfolders) {
    const found = await findFolder(accountId, trimmed, sub.id);
    if (found) return { folderId: found, path: sub.name };
  }

  // Nome exato não bateu em lugar nenhum — tenta um nome PARECIDO (ex.: o
  // colaborador diz "leads ativos" e a pasta real é "1. LEADS ATIVOS"),
  // primeiro na raiz, depois dentro de cada sub-pasta já listada acima.
  const looseDirect = await findFolderLoose(accountId, trimmed, conn.rootFolderId);
  if (looseDirect) return { folderId: looseDirect.id, path: conn.rootFolderName || 'raiz' };

  for (const sub of subfolders) {
    const found = await findFolderLoose(accountId, trimmed, sub.id);
    if (found) return { folderId: found.id, path: sub.name };
  }

  return null;
}

export interface DriveItem {
  id: string;
  name: string;
  mimeType: string;
  isFolder: boolean;
  modifiedTime?: string;
  link: string;
}

/** Lista TODO o conteúdo (arquivos e sub-pastas) de uma pasta do Drive, por ID. */
export async function listFolderContents(accountId: string, folderId: string): Promise<DriveItem[]> {
  const drive = await getDrive(accountId);
  const res = await drive.files.list({
    q: `'${folderId}' in parents and trashed = false`,
    fields: 'files(id, name, mimeType, modifiedTime)',
    orderBy: 'folder,name',
    pageSize: 200,
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  });
  return (res.data.files || []).map((f) => {
    const isFolder = f.mimeType === 'application/vnd.google-apps.folder';
    return {
      id: f.id!,
      name: f.name!,
      mimeType: f.mimeType!,
      isFolder,
      modifiedTime: f.modifiedTime || undefined,
      link: isFolder ? folderLink(f.id!) : `https://drive.google.com/file/d/${f.id}/view`,
    };
  });
}

/** Busca um ARQUIVO (não pasta) pelo nome dentro de uma pasta e de todas as
 *  suas sub-pastas, até uma profundidade máxima — cobre o caso comum de o
 *  cliente ter uma subpasta temática (ex.: "ITBI", "COMPROVANTES") dentro da
 *  própria pasta, onde uma busca só no nível direto não encontraria nada.
 *  Retorna todos os arquivos cujo nome contém o termo, com o caminho (path)
 *  de sub-pastas percorrido, para o chamador poder desambiguar se achar mais de um. */
export async function findFilesInFolderTree(
  accountId: string,
  rootFolderId: string,
  nameQuery: string,
  maxDepth = 3
): Promise<{ id: string; name: string; mimeType: string; path: string }[]> {
  const drive = await getDrive(accountId);
  const query = nameQuery.trim().toLowerCase();
  const results: { id: string; name: string; mimeType: string; path: string }[] = [];

  async function walk(folderId: string, path: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    const res = await drive.files.list({
      q: `'${folderId}' in parents and trashed = false`,
      fields: 'files(id, name, mimeType)',
      pageSize: 200,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    });
    const files = res.data.files || [];
    for (const f of files) {
      const isFolder = f.mimeType === 'application/vnd.google-apps.folder';
      if (isFolder) {
        await walk(f.id!, path ? `${path} > ${f.name}` : f.name!, depth + 1);
      } else if (query && f.name!.toLowerCase().includes(query)) {
        results.push({ id: f.id!, name: f.name!, mimeType: f.mimeType!, path });
      }
    }
  }

  await walk(rootFolderId, '', 0);
  return results;
}

/** Lista TODOS os arquivos (sem filtro de nome) dentro de uma pasta e de todas
 *  as suas sub-pastas, com o tamanho em bytes de cada um — usado para conferir
 *  o cadastro de um cliente contra tudo que tem na pasta dele no Drive, sem
 *  saber de antemão como os documentos foram nomeados/organizados. */
export async function listAllFilesInFolderTree(
  accountId: string,
  rootFolderId: string,
  maxDepth = 3
): Promise<{ id: string; name: string; mimeType: string; path: string; size: number }[]> {
  const drive = await getDrive(accountId);
  const results: { id: string; name: string; mimeType: string; path: string; size: number }[] = [];

  async function walk(folderId: string, path: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    const res = await drive.files.list({
      q: `'${folderId}' in parents and trashed = false`,
      fields: 'files(id, name, mimeType, size)',
      pageSize: 200,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    });
    const files = res.data.files || [];
    for (const f of files) {
      const isFolder = f.mimeType === 'application/vnd.google-apps.folder';
      if (isFolder) {
        await walk(f.id!, path ? `${path} > ${f.name}` : f.name!, depth + 1);
      } else {
        results.push({ id: f.id!, name: f.name!, mimeType: f.mimeType!, path, size: Number(f.size) || 0 });
      }
    }
  }

  await walk(rootFolderId, '', 0);
  return results;
}

/** Busca VÁRIAS pastas (não arquivos) por nome EXATO em toda a árvore a partir
 *  de um folder raiz, numa ÚNICA varredura (com os irmãos de cada nível
 *  buscados em paralelo) — usado para auditar se as pastas de vários clientes
 *  estão no lugar certo, sem repetir uma varredura da árvore inteira por
 *  cliente (isso era lento demais: uma conta com anos de "CONCLUIDOS" tem
 *  centenas de sub-pastas, e antes cada lead pagava esse custo sozinho).
 *  Retorna um Map (nome em minúsculas → lista de {id, path}), só com os nomes
 *  que foram encontrados. Nome exato (não "contains") para não confundir
 *  pastas de clientes com nomes parecidos entre si. */
export async function findFoldersByNamesInTree(
  accountId: string,
  rootFolderId: string,
  names: string[],
  maxDepth = 4
): Promise<Map<string, { id: string; path: string }[]>> {
  const drive = await getDrive(accountId);
  const targets = new Set(names.map((n) => n.trim().toLowerCase()).filter(Boolean));
  const results = new Map<string, { id: string; path: string }[]>();

  async function walk(folderId: string, path: string, depth: number): Promise<void> {
    if (depth > maxDepth || targets.size === 0) return;
    const res = await drive.files.list({
      q: `'${folderId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
      fields: 'files(id, name)',
      pageSize: 200,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    });
    const folders = res.data.files || [];
    const descidas: Promise<void>[] = [];
    for (const f of folders) {
      const folderPath = path ? `${path} > ${f.name}` : f.name!;
      const key = f.name!.trim().toLowerCase();
      if (targets.has(key)) {
        const arr = results.get(key) || [];
        arr.push({ id: f.id!, path: folderPath });
        results.set(key, arr);
        continue; // não desce dentro da pasta do próprio cliente encontrada
      }
      descidas.push(walk(f.id!, folderPath, depth + 1));
    }
    await Promise.all(descidas); // busca os irmãos deste nível em paralelo, não um de cada vez
  }

  await walk(rootFolderId, '', 0);
  return results;
}

/** Pasta do cliente no Drive onde ficam os anexos dele — a MESMA do auto-upload do WhatsApp (<pasta de anexos>/<telefone, ou o nome de quem não tem>). Cria se
 *  não existir. O cadastro da CAIXA guarda nela o que a equipe anexa no card e põe o link no card (Fabio 12/11). null = Drive não conectado/lead não achado. */
export async function leadAttachmentsFolder(accountId: string, leadId: string): Promise<{ id: string; link: string } | null> {
  const conn = await prisma.googleConnection.findUnique({ where: { accountId } });
  if (!conn?.refreshToken || !(conn.whatsappAttachmentsFolderId || conn.rootFolderId)) return null;
  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { name: true, customFields: true, contact: { select: { phone: true, whatsappPhone: true } } } });
  if (!lead) return null;
  const id = await resolveAttachmentParentFolder(accountId, conn, lead);
  return { id, link: folderLink(id) };
}

/** Põe um arquivo numa pasta se ele ainda não está nela (e só nela); opcionalmente troca o nome. true = mexeu. */
export async function putFileInFolder(accountId: string, fileId: string, folderId: string, nome?: string): Promise<boolean> {
  const drive = await getDrive(accountId);
  const atual = await drive.files.get({ fileId, fields: 'parents, name', supportsAllDrives: true });
  const pais = atual.data.parents || [];
  const jaEsta = pais.length === 1 && pais[0] === folderId;
  const trocaNome = !!nome && nome !== atual.data.name;
  if (jaEsta && !trocaNome) return false;
  const tirar = pais.filter((x) => x !== folderId).join(',');
  await drive.files.update({ fileId, ...(jaEsta ? {} : { addParents: folderId, ...(tirar ? { removeParents: tirar } : {}) }), ...(trocaNome ? { requestBody: { name: nome } } : {}), fields: 'id', supportsAllDrives: true });
  return true;
}

/** Move um arquivo/pasta do Drive para outro pai (outra pasta), por ID. */
export async function moveDriveItem(accountId: string, itemId: string, newParentId: string): Promise<{ id: string; name: string }> {
  const drive = await getDrive(accountId);
  const current = await drive.files.get({ fileId: itemId, fields: 'parents', supportsAllDrives: true });
  const removeParents = (current.data.parents || []).join(',');
  const res = await drive.files.update({
    fileId: itemId,
    addParents: newParentId,
    ...(removeParents ? { removeParents } : {}),
    fields: 'id, name',
    supportsAllDrives: true,
  });
  return { id: res.data.id!, name: res.data.name! };
}

/** Formulário refeito (Fabio 23/11: "as fichas cadastrais que foram atualizadas devem ficar em uma pasta dentro da pasta formularios escrito formularios
 *  antigos"): o de mesmo nome sai da pasta FORMULARIOS pra subpasta "FORMULARIOS ANTIGOS", com a data dele no nome — nunca pra lixeira. Devolve quantos moveu. */
export async function arquivarFormulariosAntigos(accountId: string, pastaFormulariosId: string, nome: string): Promise<number> {
  const velhos = (await listFolderContents(accountId, pastaFormulariosId)).filter((f) => !f.isFolder && f.name === nome);
  if (!velhos.length) return 0;
  const antigos = await createFolder(accountId, 'FORMULARIOS ANTIGOS', pastaFormulariosId);
  const ext = /\.[a-z0-9]{2,5}$/i.exec(nome)?.[0] || '';
  for (const v of velhos) {
    const data = new Date(v.modifiedTime || Date.now()).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }).replace(/\//g, '-');
    await putFileInFolder(accountId, v.id, antigos.id, `${ext ? nome.slice(0, -ext.length) : nome} - ${data}${ext}`);
  }
  return velhos.length;
}

/** Move um arquivo/pasta do Drive para a lixeira (o CRM trata como irreversível,
 *  mesmo que o Google mantenha por ~30 dias — exige dupla confirmação no chat). */
export async function trashDriveItem(accountId: string, itemId: string): Promise<{ id: string; name: string }> {
  const drive = await getDrive(accountId);
  const res = await drive.files.update({
    fileId: itemId,
    requestBody: { trashed: true },
    fields: 'id, name',
    supportsAllDrives: true,
  });
  return { id: res.data.id!, name: res.data.name! };
}
