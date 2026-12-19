import { PrismaClient } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { getOrCreateInboxPipeline } from './department.service';
import { generateAiAutoReply } from './ai-auto-reply.service';
import { applyAiExtractedActions } from './ai-shared.service';
import { paramsCitacao } from './ai-citacao';
import { logActivity } from './activity.service';
import { normalizeClientName, splitAiReply, isCallableName } from '../lib/text';
// runAutomations/maybeMessageReceivedAutomations: require()
// tardio (dentro da função, não aqui em cima) — automation.service.ts
// importa de volta este arquivo (pra mandar
// mensagem), um import estático nos dois sentidos criaria dependência
// circular.


/**
 * Config da API Oficial. Um WhatsAppConfig por DEPARTAMENTO agora (não mais
 * por conta) — cada setor pode ter seu próprio número (ex: Financiamento
 * Habitacional e Consórcio).
 * - departmentId informado (setor de verdade): tenta achar a config EXATA
 *   desse setor; se esse setor ainda não tiver um número próprio (comum —
 *   nem toda conta configura um número por setor), cai pra config
 *   "genérica" ou a única que a conta tiver, em vez de simplesmente falhar.
 * - departmentId ausente/null: direto pra "genérica ou a única".
 */
export async function getWhatsAppConfig(accountId: string, departmentId?: string | null) {
  if (departmentId) {
    const exact = await prisma.whatsAppConfig.findFirst({ where: { accountId, departmentId } });
    if (exact) return exact;
  }
  return (
    (await prisma.whatsAppConfig.findFirst({ where: { accountId, departmentId: null } })) ||
    (await prisma.whatsAppConfig.findFirst({ where: { accountId } }))
  );
}

export async function saveWhatsAppConfig(accountId: string, departmentId: string | null, data: {
  phoneNumberId: string;
  accessToken: string;
  verifyToken: string;
  active: boolean;
}) {
  // upsert() exigiria a chave composta accountId_departmentId, que o Prisma
  // não deixa usar com NULL — faz o "upsert" na mão via id.
  if (departmentId) {
    const existing = await prisma.whatsAppConfig.findFirst({ where: { accountId, departmentId } });
    if (existing) return prisma.whatsAppConfig.update({ where: { id: existing.id }, data });
    return prisma.whatsAppConfig.create({ data: { accountId, departmentId, ...data } });
  }
  // Sem setor escolhido no seletor: atualiza a config "genérica" se existir;
  // senão, se a conta já tiver QUALQUER config (ex: migrada pra um setor na
  // hora que os departamentos foram criados), atualiza essa mesma — evita
  // criar uma config duplicada só porque salvou sem trocar o seletor de setor.
  const generic = await prisma.whatsAppConfig.findFirst({ where: { accountId, departmentId: null } });
  if (generic) return prisma.whatsAppConfig.update({ where: { id: generic.id }, data });
  const anyExisting = await prisma.whatsAppConfig.findFirst({ where: { accountId } });
  if (anyExisting) return prisma.whatsAppConfig.update({ where: { id: anyExisting.id }, data });
  return prisma.whatsAppConfig.create({ data: { accountId, departmentId: null, ...data } });
}

// ─── Templates do WhatsApp (Meta) ────────────────────────────────────────────
// Templates precisam ser aprovados pela Meta antes de poder enviar mensagem
// fora da janela de 24h de atendimento. Usam o WABA ID salvo em WhatsAppConfig.
// Compartilhado entre a tela de Configurações (settings.ts) e o assistente de
// IA (ai.ts) — a lógica de chamar a Graph API mora só aqui.

/** Nome técnico do template exigido pela Meta: minúsculo, só letras/números/_. */
export function slugifyTemplateName(raw: string): string {
  const slug = raw
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 512);
  return slug || 'template';
}

export type TemplateCategory = 'MARKETING' | 'UTILITY' | 'AUTHENTICATION';

/** Lista os templates da conta na Meta, com status de aprovação. Lança erro
 *  (Error) com mensagem pronta para mostrar ao usuário/colaborador em caso de
 *  falha (WABA/token não configurado, erro da Graph API etc). */
export async function listMetaTemplates(accountId: string, departmentId?: string | null): Promise<any[]> {
  const config = await getWhatsAppConfig(accountId, departmentId);
  if (!config?.accessToken) throw new Error('Configure o Access Token primeiro (aba API Oficial).');
  if (!config.wabaId) throw new Error('Informe o WABA ID em "Ativar recebimento" primeiro.');

  // Incidente real: essa chamada pra Meta não tinha limite de tempo nenhum —
  // se a Meta demorasse/travasse, o pedido ficava pendurado pra sempre, e
  // como o front só tenta buscar 1x por sessão, o colaborador ficava
  // travado sem conseguir nem tentar de novo (nem recarregando a tela
  // resolvia sozinho). Grave porque template é a ÚNICA forma de mandar
  // mensagem quando a janela de 24h fecha. Agora desiste depois de 15s com
  // um erro claro, em vez de travar pra sempre.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  let r: Response;
  try {
    r = await fetch(
      `https://graph.facebook.com/v20.0/${config.wabaId}/message_templates?fields=name,status,category,language,components,rejected_reason&limit=100`,
      { headers: { Authorization: `Bearer ${config.accessToken}` }, signal: controller.signal },
    );
  } catch (err: any) {
    if (err?.name === 'AbortError') throw new Error('A Meta demorou demais pra responder (mais de 15s) — tente de novo em instantes.');
    throw new Error(`Falha de conexão com a Meta: ${err?.message || err}`);
  } finally {
    clearTimeout(timeout);
  }
  const j = await r.json() as any;
  if (!r.ok || j.error) {
    const code = j.error?.code ?? r.status;
    const msg = j.error?.error_user_msg || j.error?.message || 'Erro desconhecido';
    throw new Error(`${msg} (código: ${code})`);
  }
  // Em ordem alfabética (Fabio 05/10) — a Meta devolve do mais novo pro mais antigo.
  return (j.data || []).sort((a: any, b: any) => String(a.name).localeCompare(String(b.name), 'pt-BR', { sensitivity: 'base', numeric: true }));
}

/** Botões de um template MARKETING/UTILITY (AUTHENTICATION tem o próprio
 *  botão fixo de copiar código, ver abaixo — não usa isto). Mesmo limite
 *  "seguro" que o próprio WhatsApp Business App oferece: até 3 de resposta
 *  rápida, 1 de link e 1 de telefone (misturar tipos além disso a Meta pode
 *  rejeitar). O texto do link pode terminar em "{{1}}" pra um sufixo
 *  dinâmico (ex.: "https://af.com.br/proposta/{{1}}") — por isso a URL não é
 *  validada como link estrito, só como texto não vazio. */
export interface MetaTemplateButtons {
  quickReplies?: string[];
  url?: { text: string; url: string } | null;
  phone?: { text: string; phoneNumber: string } | null;
}

function buildButtonsComponent(buttons?: MetaTemplateButtons): Record<string, unknown> | null {
  if (!buttons) return null;
  const list: Record<string, unknown>[] = [];
  for (const label of (buttons.quickReplies || []).map((s) => s.trim()).filter(Boolean).slice(0, 3)) {
    list.push({ type: 'QUICK_REPLY', text: label });
  }
  if (buttons.url?.text?.trim() && buttons.url?.url?.trim()) {
    const url = buttons.url.url.trim();
    // URL com variável ({{1}} no fim, pra sufixo dinâmico) exige um "example"
    // com a URL completa — sem isso a Meta rejeita com INVALID_FORMAT, do
    // mesmo jeito que o corpo. A tela ainda não coleta esse exemplo, então
    // bloqueia com uma mensagem clara em vez de deixar a Meta recusar.
    if (url.includes('{{')) {
      throw new Error('Botão de link com variável ({{1}}) ainda não é suportado aqui — use uma URL fixa.');
    }
    list.push({ type: 'URL', text: buttons.url.text.trim(), url });
  }
  if (buttons.phone?.text?.trim() && buttons.phone?.phoneNumber?.trim()) {
    list.push({ type: 'PHONE_NUMBER', text: buttons.phone.text.trim(), phone_number: buttons.phone.phoneNumber.trim() });
  }
  return list.length ? { type: 'BUTTONS', buttons: list } : null;
}

/**
 * Monta o "example.body_text" que a Meta exige quando o corpo tem {{1}}, {{2}}…
 * Sem esse exemplo, TODO template com variável é rejeitado com INVALID_FORMAT.
 * Valida também que as variáveis são sequenciais (1,2,3… sem pular) e que os
 * exemplos não têm quebra de linha / espaços demais (a Meta recusa).
 * Retorna null quando o corpo não tem variável (aí nem manda "example").
 */
function buildBodyExample(bodyText: string, rawExamples?: string[]): { body_text: string[][] } | null {
  const nums = [...bodyText.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => Number(m[1]));
  if (nums.length === 0) return null;

  const unique = [...new Set(nums)].sort((a, b) => a - b);
  const sequential = unique.every((n, i) => n === i + 1);
  if (!sequential) {
    throw new Error(`As variáveis do corpo precisam ser {{1}}, {{2}}, {{3}}… em sequência, sem pular número (achei: ${unique.map((n) => `{{${n}}}`).join(', ')}).`);
  }

  const maxVar = unique[unique.length - 1];
  const examples = (rawExamples || []).slice(0, maxVar).map((s) => (s ?? '').trim());
  if (examples.length < maxVar || examples.some((s) => !s)) {
    throw new Error(`Dê um exemplo pra cada variável do corpo ({{1}}…{{${maxVar}}}) — a Meta rejeita template com variável e sem exemplo (INVALID_FORMAT).`);
  }
  const bad = examples.find((s) => /[\n\t]/.test(s) || /\s{5,}/.test(s));
  if (bad) {
    throw new Error(`O exemplo "${bad}" tem quebra de linha ou espaços demais — a Meta não aceita isso num exemplo de variável.`);
  }
  return { body_text: [examples] };
}

/** Envia um novo template para aprovação da Meta. Lança erro (Error) com
 *  mensagem pronta para mostrar em caso de falha. */
export async function createMetaTemplate(accountId: string, params: {
  name: string;
  category: TemplateCategory;
  language?: string;
  body?: string;
  footer?: string;
  /** Só usado em AUTHENTICATION: minutos até o código expirar (padrão 10). */
  codeExpirationMinutes?: number;
  /** Botões (MARKETING/UTILITY) — ver buildButtonsComponent. */
  buttons?: MetaTemplateButtons;
  /** Exemplo de cada variável do corpo ({{1}}, {{2}}…), na ordem. Obrigatório
   *  quando o corpo tem variável — ver buildBodyExample. */
  bodyExamples?: string[];
  /** Imagem no topo (MARKETING/UTILITY) — base64 sem o prefixo "data:". Ver uploadTemplateSampleImage. */
  headerImage?: { base64: string; mimeType: string; fileName?: string } | null;
}, departmentId?: string | null): Promise<any> {
  const config = await getWhatsAppConfig(accountId, departmentId);
  if (!config?.accessToken) throw new Error('Configure o Access Token primeiro (aba API Oficial).');
  if (!config.wabaId) throw new Error('Informe o WABA ID em "Ativar recebimento" primeiro.');

  const { name, category, language = 'pt_BR', body, footer, codeExpirationMinutes } = params;

  let components: Record<string, unknown>[];
  if (category === 'AUTHENTICATION') {
    // Autenticação: a Meta gera o texto do código sozinha — o componente BODY
    // não pode ter "text" (é rejeitado com código 100). Só dá pra configurar a
    // recomendação de segurança, a expiração do código e o botão de copiar.
    components = [
      { type: 'BODY', add_security_recommendation: true },
      { type: 'FOOTER', code_expiration_minutes: codeExpirationMinutes ?? 10 },
      { type: 'BUTTONS', buttons: [{ type: 'OTP', otp_type: 'COPY_CODE' }] },
    ];
  } else {
    if (!body?.trim()) throw new Error('Corpo da mensagem é obrigatório para esta categoria.');
    const bodyText = body.trim();
    const bodyComponent: Record<string, unknown> = { type: 'BODY', text: bodyText };
    const example = buildBodyExample(bodyText, params.bodyExamples);
    if (example) bodyComponent.example = example;
    components = [bodyComponent];
    if (footer?.trim()) components.push({ type: 'FOOTER', text: footer.trim() });
    const buttonsComponent = buildButtonsComponent(params.buttons);
    if (buttonsComponent) components.push(buttonsComponent);
  }

  // Imagem no topo (Fabio 17/12): a Meta pede um exemplo subido pela API de upload do app (header_handle).
  let image: { buffer: Buffer; mimeType: string; fileName: string } | null = null;
  if (params.headerImage?.base64 && category !== 'AUTHENTICATION') {
    const mimeType = String(params.headerImage.mimeType || '').toLowerCase();
    if (!/^image\/(jpeg|png)$/.test(mimeType)) throw new Error('A imagem precisa ser JPG ou PNG (é o que a Meta aceita no topo do template).');
    const buffer = Buffer.from(params.headerImage.base64.replace(/^data:[^,]*,/, ''), 'base64');
    if (!buffer.length) throw new Error('Imagem vazia.');
    if (buffer.length > 5 * 1024 * 1024) throw new Error('A imagem passa de 5 MB, o limite da Meta pro topo do template.');
    image = { buffer, mimeType, fileName: (params.headerImage.fileName || `imagem.${mimeType.endsWith('png') ? 'png' : 'jpg'}`).slice(0, 120) };
    const handle = await uploadTemplateSampleImage(config.accessToken, image.buffer, image.mimeType, image.fileName);
    components.unshift({ type: 'HEADER', format: 'IMAGE', example: { header_handle: [handle] } });
  }

  const templateName = slugifyTemplateName(name);
  const r = await fetch(`https://graph.facebook.com/v20.0/${config.wabaId}/message_templates`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: templateName, category, language, components }),
  });
  const j = await r.json() as any;
  if (!r.ok || j.error) {
    const code = j.error?.code ?? r.status;
    const msg = j.error?.error_user_msg || j.error?.message || 'Erro desconhecido';
    throw new Error(`${msg} (código: ${code})`);
  }
  if (image) {
    // A imagem fica no CRM: é ela que vai no envio (a da Meta é só o exemplo da aprovação).
    const data = { mimeType: image.mimeType, fileName: image.fileName, data: image.buffer, mediaId: null, mediaPhoneNumberId: null, mediaIdAt: null };
    await prisma.whatsAppTemplateImage.upsert({
      where: { accountId_templateName: { accountId, templateName } },
      create: { accountId, templateName, ...data },
      update: data,
    });
  }
  clearTemplateListCache(accountId);
  return j;
}

/** ID do app da Meta dono do token — a API de upload (exemplo da imagem do template) é por app. */
async function metaAppId(accessToken: string): Promise<string> {
  try {
    const r = await fetch(`https://graph.facebook.com/v20.0/app?access_token=${encodeURIComponent(accessToken)}`);
    const j = await r.json() as any;
    if (j?.id) return String(j.id);
  } catch { /* tenta o próximo */ }
  try {
    const t = encodeURIComponent(accessToken);
    const r = await fetch(`https://graph.facebook.com/v20.0/debug_token?input_token=${t}&access_token=${t}`);
    const j = await r.json() as any;
    if (j?.data?.app_id) return String(j.data.app_id);
  } catch { /* cai no env */ }
  if (process.env.META_APP_ID) return process.env.META_APP_ID;
  throw new Error('Não achei o app da Meta deste token pra subir a imagem (defina META_APP_ID no servidor).');
}

/** Sobe a imagem de exemplo pela "Resumable Upload API" da Meta e devolve o
 *  handle que vai em example.header_handle do template. */
async function uploadTemplateSampleImage(accessToken: string, buffer: Buffer, mimeType: string, fileName: string): Promise<string> {
  const appId = await metaAppId(accessToken);
  const qs = `file_name=${encodeURIComponent(fileName)}&file_length=${buffer.length}&file_type=${encodeURIComponent(mimeType)}`;
  const r1 = await fetch(`https://graph.facebook.com/v20.0/${appId}/uploads?${qs}`, { method: 'POST', headers: { Authorization: `Bearer ${accessToken}` } });
  const j1 = await r1.json() as any;
  if (!r1.ok || !j1?.id) throw new Error(`A Meta não abriu o envio da imagem: ${j1?.error?.message || r1.status}`);
  const r2 = await fetch(`https://graph.facebook.com/v20.0/${j1.id}`, {
    method: 'POST',
    headers: { Authorization: `OAuth ${accessToken}`, file_offset: '0', 'Content-Type': mimeType },
    body: buffer as any,
  });
  const j2 = await r2.json() as any;
  if (!r2.ok || !j2?.h) throw new Error(`A Meta não recebeu a imagem: ${j2?.error?.message || r2.status}`);
  return String(j2.h);
}

/** Lista de templates guardada 30 min por conta — só pro envio saber se o template tem imagem no topo. */
const templateListCache = new Map<string, { at: number; list: any[] }>();
function clearTemplateListCache(accountId: string) {
  for (const k of Array.from(templateListCache.keys())) if (k.startsWith(`${accountId}|`)) templateListCache.delete(k);
}
async function cachedTemplates(accountId: string, departmentId?: string | null): Promise<any[]> {
  const key = `${accountId}|${departmentId || ''}`;
  const hit = templateListCache.get(key);
  if (hit && Date.now() - hit.at < 30 * 60 * 1000) return hit.list;
  const list = await listMetaTemplates(accountId, departmentId);
  templateListCache.set(key, { at: Date.now(), list });
  return list;
}

/** Cabeçalho de imagem pro envio do template, ou null quando o template não tem imagem.
 *  Imagem guardada no CRM → sobe em /media (id reaproveitado por 25 dias). Template
 *  com imagem criado fora do CRM → usa o link do exemplo que a Meta guardou. */
export async function templateHeaderImage(accountId: string, templateName: string, departmentId?: string | null): Promise<{ id: string } | { link: string } | null> {
  const config = await getWhatsAppConfig(accountId, departmentId);
  if (!config) return null;
  const stored = await prisma.whatsAppTemplateImage.findUnique({ where: { accountId_templateName: { accountId, templateName } } });
  if (stored) {
    const fresh = stored.mediaId && stored.mediaPhoneNumberId === config.phoneNumberId && stored.mediaIdAt && Date.now() - stored.mediaIdAt.getTime() < 25 * 86_400_000;
    if (fresh) return { id: stored.mediaId! };
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('file', new Blob([stored.data], { type: stored.mimeType }), stored.fileName);
    const r = await fetchGraph(`https://graph.facebook.com/v19.0/${config.phoneNumberId}/media`, { method: 'POST', headers: { Authorization: `Bearer ${config.accessToken}` }, body: form as any });
    const j = await r.json() as any;
    if (!r.ok || !j?.id) throw new Error(`Não consegui subir a imagem do template: ${j?.error?.message || r.status}`);
    await prisma.whatsAppTemplateImage.update({ where: { id: stored.id }, data: { mediaId: String(j.id), mediaPhoneNumberId: config.phoneNumberId, mediaIdAt: new Date() } });
    return { id: String(j.id) };
  }
  try {
    const tpl = (await cachedTemplates(accountId, departmentId)).find((t: any) => t.name === templateName);
    const header = tpl?.components?.find((c: any) => c.type === 'HEADER');
    if (header?.format !== 'IMAGE') return null;
    const link = header.example?.header_handle?.[0];
    return link ? { link: String(link) } : null;
  } catch {
    return null;
  }
}

/** Exclui um template já criado (aprovado, rejeitado ou pendente) na Meta —
 *  a Graph API apaga pelo NOME do template, não por id. Lança erro (Error)
 *  com mensagem pronta para mostrar em caso de falha. */
export async function deleteMetaTemplate(accountId: string, name: string, departmentId?: string | null): Promise<void> {
  const config = await getWhatsAppConfig(accountId, departmentId);
  if (!config?.accessToken) throw new Error('Configure o Access Token primeiro (aba API Oficial).');
  if (!config.wabaId) throw new Error('Informe o WABA ID em "Ativar recebimento" primeiro.');

  const r = await fetch(
    `https://graph.facebook.com/v20.0/${config.wabaId}/message_templates?name=${encodeURIComponent(name)}`,
    { method: 'DELETE', headers: { Authorization: `Bearer ${config.accessToken}` } },
  );
  const j = await r.json() as any;
  if (!r.ok || j.error) {
    const code = j.error?.code ?? r.status;
    const msg = j.error?.error_user_msg || j.error?.message || 'Erro desconhecido';
    throw new Error(`${msg} (código: ${code})`);
  }
  await prisma.whatsAppTemplateImage.deleteMany({ where: { accountId, templateName: name } }).catch(() => {});
  clearTemplateListCache(accountId);
}

/** Garante DDI 55 e o 9º dígito do celular brasileiro (ex: 556184549012 → 5561984549012). */
/** Normaliza um telefone BR pra E.164 (com DDI 55) — inclui o 9º dígito
 *  quando falta (número móvel sem ele, ex.: "6182667819" → "556198266
 *  7819"): DDD + 8 dígitos locais começando em 6-9 é celular sem o 9º
 *  dígito (fixo começa em 2-5, não leva 9). Exportada porque tanto o envio
 *  quanto o cadastro de telefone (routes/leads.ts) precisam da MESMA regra
 *  — sem isso, o mesmo número gravado com/sem o 9 vira dois contatos
 *  diferentes pro sistema (já aconteceu: telefone_1 salvo sem essa
 *  normalização criou um Contact duplicado). */
/**
 *  NÚMERO ESTRANGEIRO (Fabio 15/12, cliente na Espanha: +34 6XX XXX XXX): antes todo número de 11 dígitos ganhava o 55 — o "34 6…" virava
 *  "55 34 6…", a Meta recusava como inexistente (131026) e o card ia pra Perdidos. Agora:
 *  - escrito com "+" ou "00" (ou `e164: true`, como o `from` dos webhooks da Meta, que sempre vem com o DDI): vale o DDI que veio; só o 55 passa pelas regras do Brasil;
 *  - 11 dígitos sem o 9 na 3ª posição não é celular brasileiro (celular BR = DDD + 9 + 8 dígitos), nem 10/11 dígitos que não começam por um DDD
 *    que existe (56 9… = Chile): é estrangeiro já com o DDI, fica como está;
 *  - "55" + 11 dígitos sem o 9 na 5ª posição é estrangeiro que ganhou o 55 por engano (contatos gravados até 15/12): tira o 55;
 *  - um "0" na frente (0 + DDD, costume no Brasil; ou 0 + DDI) cai.
 *  Limite conhecido: estrangeiro de 11 dígitos que começa por um DDD que existe e tem 9 na 3ª posição (Peru 51 9…), gravado sem "+", ainda é lido como brasileiro. */
const DDDS_BR = new Set('11 12 13 14 15 16 17 18 19 21 22 24 27 28 31 32 33 34 35 37 38 41 42 43 44 45 46 47 48 49 51 53 54 55 61 62 63 64 65 66 67 68 69 71 73 74 75 77 79 81 82 83 84 85 86 87 88 89 91 92 93 94 95 96 97 98 99'.split(' '));
export function normalizeBrazilianWhatsAppPhone(to: string, opts?: { e164?: boolean }): string {
  const raw = String(to ?? '').trim();
  let phone = raw.replace(/\D/g, '');
  let internacional = !!opts?.e164 || raw.startsWith('+');
  if (/^00[1-9]/.test(phone)) { phone = phone.slice(2); internacional = true; }
  else if (!internacional && /^0[1-9]/.test(phone) && (phone.length === 11 || phone.length === 12)) phone = phone.slice(1);

  if (internacional) {
    if (!phone.startsWith('55')) return phone;
  } else {
    if (phone.length === 10 || phone.length === 11) {
      if (!DDDS_BR.has(phone.slice(0, 2)) || (phone.length === 11 && phone[2] !== '9')) return phone;
      phone = `55${phone}`;
    }
  }
  if (phone.length === 13 && phone.startsWith('55') && phone[4] !== '9') return phone.slice(2);

  if (phone.length === 12 && phone.startsWith('55')) {
    const local = phone.slice(4); // 8 dígitos locais (ex: 84549012)
    const first = parseInt(local[0], 10);
    if (first >= 6 && first <= 9) {
      phone = phone.slice(0, 4) + '9' + local; // 5561 + 9 + 84549012
    }
  }

  return phone;
}

/** Telefone já normalizado (só dígitos, com DDI) pra mostrar no card: Brasil "(61) 99999-9999"; estrangeiro "+34612345678" (antes saía "(34) 61234-5678", parecendo DDD de MG). */
export function formatWhatsAppPhoneDisplay(e164Digits: string): string {
  const d = String(e164Digits ?? '').replace(/\D/g, '');
  if (d.startsWith('55') && (d.length === 12 || d.length === 13)) {
    const l = d.slice(2);
    return l.length === 11 ? `(${l.slice(0, 2)}) ${l.slice(2, 7)}-${l.slice(7)}` : `(${l.slice(0, 2)}) ${l.slice(2, 6)}-${l.slice(6)}`;
  }
  return `+${d}`;
}

/** Forma ERRADA com que um número estrangeiro ficou gravado até 15/12 ("55" + número com DDI) — pra achar o contato antigo em vez de abrir card novo. null pra número do Brasil. */
export function legacyBrPrefixedPhone(e164Digits: string): string | null {
  const d = String(e164Digits ?? '').replace(/\D/g, '');
  return d && !d.startsWith('55') ? `55${d}` : null;
}

/** Traduz/explica os erros mais comuns que a Meta devolve — o texto original
 *  vem cru, em inglês, cheio de jargão da API, sem dizer o que fazer a
 *  respeito. Usado tanto na falha síncrona (parseGraphError, abaixo) quanto
 *  na falha assíncrona reportada depois por webhook (processWhatsAppStatus).
 *  null = código ainda não mapeado; quem chama decide o que fazer nesse caso
 *  (mostra o texto original da Meta, não perde a informação). */
export function friendlyWhatsAppError(code: number | undefined): string | null {
  switch (code) {
    case 190:
      return 'Token de acesso inválido ou expirado. Acesse Configurações → API Oficial e gere um novo token.';
    case 131047:
      return 'Não é possível enviar texto livre: já se passaram mais de 24h desde a última mensagem do cliente. Envie um template aprovado pela Meta (aba Templates) para reabrir a conversa.';
    case 131026:
      return 'Esse número não tem WhatsApp (ou está em formato inválido) — confira o telefone cadastrado no card.';
    case 131031:
      return 'A conta do WhatsApp Business está restrita pela Meta no momento — não é possível enviar mensagens até a Meta liberar.';
    case 131048:
    case 130429:
      return 'Limite de envio da Meta atingido (muitas mensagens em pouco tempo) — espere um pouco e tente de novo.';
    case 133010:
      return 'O número configurado na API Oficial não está registrado/ativo na Meta — confira em Configurações → API Oficial.';
    case 131042:
      return 'A Meta bloqueou o envio de mensagens por pendência de pagamento na conta do WhatsApp Business (fatura em aberto ou forma de pagamento com problema) — acesse o Gerenciador de Negócios da Meta (business.facebook.com), aba Pagamentos, e regularize pra voltar a enviar.';
    case 131049:
      return 'A Meta bloqueou só esta mensagem por um limite de "engajamento saudável" — acontece quando várias mensagens parecidas são mandadas pro mesmo número em pouco tempo sem ele responder. Não é a conta toda bloqueada, só essa tentativa: espere algumas horas e tente de novo, evitando repetir a mesma mensagem várias vezes seguidas pro mesmo contato.';
    case 131053:
      return 'O arquivo de áudio enviado não é um áudio válido de verdade (o conteúdo não bate com o formato declarado) — tente gravar de novo. Se continuar acontecendo, tente enviar o áudio como um arquivo comum em vez de gravar pelo microfone.';
    default:
      return null;
  }
}

/** Interpreta o erro da Graph API num formato consistente. */
function parseGraphError(json: { error?: { message: string; code: number } }, res: Response, phone: string, accountId?: string): string {
  const errMsg  = json.error?.message || 'Erro desconhecido';
  const errCode = json.error?.code ?? res.status;
  // Erro grave (pagamento, conta restrita, token): acende o aviso vermelho.
  const { noteWhatsAppFailure } = require('./whatsapp-alert.service') as typeof import('./whatsapp-alert.service');
  noteWhatsAppFailure(accountId, errCode).catch(() => {});
  const friendly = friendlyWhatsAppError(errCode);
  return `${friendly || errMsg} (código: ${errCode}, número: ${phone})`;
}

/** POST na Graph API com nova tentativa quando a CONEXÃO cai (Fabio 13/11, Cleci: "fetch failed / ECONNRESET" às 14h51 — a resposta da IA já pronta se perdeu
 *  e a cliente ficou sem resposta). Só erro de rede (conexão reaproveitada que a Meta já tinha fechado, DNS, recusa); qualquer resposta da Meta, mesmo de erro,
 *  volta na hora. Esgotadas as tentativas, lança o erro marcado com `redeGraph` (quem chama devolve `transitorio: true`). */
const ESPERAS_GRAPH = [1_000, 3_000];
const REDE_PASSAGEIRA = /ECONNRESET|EPIPE|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|other side closed/i;
async function fetchGraph(url: string, init: RequestInit): Promise<Response> {
  for (let i = 0; ; i++) {
    try {
      return await fetch(url, init);
    } catch (e: any) {
      const motivo = `${e?.cause?.code || ''} ${e?.cause?.message || ''} ${e?.message || ''}`;
      const passageira = REDE_PASSAGEIRA.test(motivo);
      if (i >= ESPERAS_GRAPH.length || !passageira) { if (passageira && e && typeof e === 'object') e.redeGraph = true; throw e; }
      console.warn(`[WhatsApp] conexão com a Meta caiu (${(e?.cause?.code || e?.message || '').trim()}) — tento de novo em ${ESPERAS_GRAPH[i] / 1000} s`);
      await new Promise((r) => setTimeout(r, ESPERAS_GRAPH[i]));
    }
  }
}
/** Erro da Meta que passa sozinho (instabilidade, limite de envio por minuto): vale tentar de novo daqui a pouco. */
function erroGraphPassageiro(res: Response, json: { error?: { code: number } }): boolean {
  return res.status >= 500 || [1, 2, 4, 80007, 130429, 131000, 131016, 131048].includes(Number(json.error?.code));
}

export async function sendWhatsAppMessage(
  to: string,
  message: string,
  accountId: string,
  departmentId?: string | null,
  replyToWamid?: string | null
): Promise<{ success: boolean; externalId?: string; error?: string; transitorio?: boolean; semCitacao?: boolean }> {
  const config = await getWhatsAppConfig(accountId, departmentId);
  console.log(`[WA Send] accountId=${accountId} config exists=${!!config} active=${config?.active} phoneNumberId=${config?.phoneNumberId}`);

  if (!config) {
    return { success: false, error: 'WhatsApp não configurado. Acesse Configurações → API Oficial e salve suas credenciais.' };
  }
  if (!config.active) {
    return { success: false, error: 'WhatsApp inativo. Acesse Configurações → API Oficial e ative a integração.' };
  }

  const phone = normalizeBrazilianWhatsAppPhone(to);
  console.log(`[WA Send] to="${to}" → phone="${phone}" (${phone.length} digits) phoneNumberId="${config.phoneNumberId}"`);
  const url = `https://graph.facebook.com/v19.0/${config.phoneNumberId}/messages`;

  try {
    const enviar = async (citar: boolean) => {
      const res = await fetchGraph(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: phone,
          type: 'text',
          text: { body: message },
          // Citação: a Meta só aceita responder a uma mensagem que também tenha
          // vindo/ido por este mesmo canal (id no formato "wamid...").
          ...(citar ? { context: { message_id: replyToWamid } } : {}),
        }),
      });
      const json = await res.json() as {
        messages?: { id: string }[];
        error?: { message: string; code: number };
      };
      return { res, json };
    };
    const comCitacao = !!replyToWamid?.startsWith('wamid');
    let { res, json } = await enviar(comCitacao);
    let semCitacao = false;
    // A Meta recusou a mensagem COM citação (mensagem citada que ela não acha mais, id inválido): manda de novo sem citar — a citação nunca segura a resposta (Fabio 18/11).
    if (comCitacao && (!res.ok || json.error) && !erroGraphPassageiro(res, json)) {
      console.warn(`[WhatsApp] envio citando ${replyToWamid} recusado (${json.error?.code}: ${json.error?.message}) — mandando sem citação`);
      ({ res, json } = await enviar(false));
      semCitacao = true;
    }

    if (!res.ok || json.error) {
      console.error(`[WhatsApp] Send error para "${phone}":`, json.error);
      return { success: false, error: parseGraphError(json, res, phone, accountId), transitorio: erroGraphPassageiro(res, json) };
    }

    return { success: true, externalId: json.messages?.[0]?.id, ...(semCitacao ? { semCitacao: true } : {}) };
  } catch (err) {
    console.error('[WhatsApp] Fetch error:', err);
    return { success: false, error: 'Falha na conexão com a API do WhatsApp', transitorio: !!(err as any)?.redeGraph };
  }
}

/** Envia um arquivo (imagem/vídeo/áudio/documento) pela API Oficial — a
 *  Graph API exige 2 passos: 1) sobe o binário pro endpoint de mídia
 *  (devolve um media_id), 2) manda a mensagem referenciando esse id. */
export async function sendWhatsAppMedia(
  to: string,
  buffer: Buffer,
  fileName: string,
  mimeType: string,
  caption: string,
  accountId: string,
  departmentId?: string | null
): Promise<{ success: boolean; externalId?: string; error?: string }> {
  const config = await getWhatsAppConfig(accountId, departmentId);
  if (!config) return { success: false, error: 'WhatsApp não configurado. Acesse Configurações → API Oficial e salve suas credenciais.' };
  if (!config.active) return { success: false, error: 'WhatsApp inativo. Acesse Configurações → API Oficial e ative a integração.' };

  const phone = normalizeBrazilianWhatsAppPhone(to);
  const mediaType = mimeType.startsWith('image/') ? 'image'
    : mimeType.startsWith('video/') ? 'video'
    : mimeType.startsWith('audio/') ? 'audio'
    : 'document';

  try {
    // 1) upload do binário — endpoint separado, devolve só um media_id.
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('file', new Blob([buffer], { type: mimeType }), fileName);
    const uploadRes = await fetchGraph(`https://graph.facebook.com/v19.0/${config.phoneNumberId}/media`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.accessToken}` },
      body: form as any,
    });
    const uploadJson = await uploadRes.json() as { id?: string; error?: { message: string; code: number } };
    if (!uploadRes.ok || uploadJson.error || !uploadJson.id) {
      console.error(`[WhatsApp] Erro no upload de mídia para "${phone}":`, uploadJson.error);
      return { success: false, error: parseGraphError(uploadJson, uploadRes, phone, accountId) };
    }

    // 2) manda a mensagem de verdade, referenciando o media_id do passo 1.
    const mediaObj: Record<string, unknown> = { id: uploadJson.id };
    if (mediaType === 'document') mediaObj.filename = fileName;
    if (caption && mediaType !== 'audio') mediaObj.caption = caption; // áudio não aceita legenda na API

    const sendRes = await fetchGraph(`https://graph.facebook.com/v19.0/${config.phoneNumberId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to: phone, type: mediaType, [mediaType]: mediaObj }),
    });
    const sendJson = await sendRes.json() as { messages?: { id: string }[]; error?: { message: string; code: number } };
    if (!sendRes.ok || sendJson.error) {
      console.error(`[WhatsApp] Erro ao mandar mídia para "${phone}":`, sendJson.error);
      return { success: false, error: parseGraphError(sendJson, sendRes, phone, accountId) };
    }
    return { success: true, externalId: sendJson.messages?.[0]?.id };
  } catch (err) {
    console.error('[WhatsApp] Fetch error (mídia):', err);
    return { success: false, error: 'Falha na conexão com a API do WhatsApp' };
  }
}

/** Reage com um emoji a uma mensagem (nossa ou do cliente) — `emoji: ''`
 *  remove a reação. Só reage, não manda mensagem nova nenhuma. `wamid` é o
 *  id (com prefixo "wamid.") da mensagem alvo, sempre no formato que a Meta
 *  usa nesse canal. */
export async function sendWhatsAppReaction(
  to: string,
  wamid: string,
  emoji: string,
  accountId: string,
  departmentId?: string | null
): Promise<{ success: boolean; error?: string }> {
  const config = await getWhatsAppConfig(accountId, departmentId);
  if (!config) return { success: false, error: 'WhatsApp não configurado.' };
  if (!config.active) return { success: false, error: 'WhatsApp inativo.' };

  const phone = normalizeBrazilianWhatsAppPhone(to);
  const url = `https://graph.facebook.com/v19.0/${config.phoneNumberId}/messages`;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: phone,
        type: 'reaction',
        reaction: { message_id: wamid, emoji },
      }),
    });
    const json = await res.json() as { error?: { message: string; code: number } };
    if (!res.ok || json.error) {
      console.error(`[WhatsApp] Erro ao reagir para "${phone}":`, json.error);
      return { success: false, error: parseGraphError(json, res, phone, accountId) };
    }
    return { success: true };
  } catch (err) {
    console.error('[WhatsApp] Fetch error (reação):', err);
    return { success: false, error: 'Falha na conexão com a API do WhatsApp' };
  }
}

/** Envia uma mensagem com até 3 botões de resposta rápida (interactive reply
 *  buttons) — usado pelas Respostas rápidas com botão (ex.: "Sim"/"Não" clicáveis). Diferente de
 *  template, NÃO precisa aprovação da Meta (é uma mensagem de texto comum
 *  com botões). */
export async function sendWhatsAppButtonsMessage(
  to: string,
  body: string,
  buttons: string[],
  accountId: string,
  departmentId?: string | null
): Promise<{ success: boolean; externalId?: string; error?: string; transitorio?: boolean }> {
  const config = await getWhatsAppConfig(accountId, departmentId);
  if (!config) return { success: false, error: 'WhatsApp não configurado. Acesse Configurações → API Oficial e salve suas credenciais.' };
  if (!config.active) return { success: false, error: 'WhatsApp inativo. Acesse Configurações → API Oficial e ative a integração.' };

  const phone = normalizeBrazilianWhatsAppPhone(to);
  const url = `https://graph.facebook.com/v19.0/${config.phoneNumberId}/messages`;
  // Meta permite no máximo 3 botões e 20 caracteres por título.
  const trimmedButtons = buttons.slice(0, 3);

  try {
    const res = await fetchGraph(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: phone,
        type: 'interactive',
        interactive: {
          type: 'button',
          body: { text: body },
          action: {
            buttons: trimmedButtons.map((label, i) => ({
              type: 'reply',
              reply: { id: `salesbot_btn_${i}`, title: label.slice(0, 20) },
            })),
          },
        },
      }),
    });

    const json = await res.json() as {
      messages?: { id: string }[];
      error?: { message: string; code: number };
    };

    if (!res.ok || json.error) {
      console.error(`[WhatsApp] Send buttons error para "${phone}":`, json.error);
      return { success: false, error: parseGraphError(json, res, phone, accountId), transitorio: erroGraphPassageiro(res, json) };
    }

    return { success: true, externalId: json.messages?.[0]?.id };
  } catch (err) {
    console.error('[WhatsApp] Fetch error (buttons):', err);
    return { success: false, error: 'Falha na conexão com a API do WhatsApp', transitorio: !!(err as any)?.redeGraph };
  }
}

/** Envia mensagem avulsa com UM botão de link (interactive "cta_url") — a API
 *  do WhatsApp não deixa combinar com botões de resposta rápida na mesma
 *  mensagem (isso só existe em template aprovado). Só funciona na API
 *  Oficial; no QR o link vai como texto puro (o WhatsApp já sublinha
 *  sozinho). */
export async function sendWhatsAppCtaUrlMessage(
  to: string,
  body: string,
  buttonText: string,
  url: string,
  accountId: string,
  departmentId?: string | null
): Promise<{ success: boolean; externalId?: string; error?: string }> {
  const config = await getWhatsAppConfig(accountId, departmentId);
  if (!config) return { success: false, error: 'WhatsApp não configurado. Acesse Configurações → API Oficial e salve suas credenciais.' };
  if (!config.active) return { success: false, error: 'WhatsApp inativo. Acesse Configurações → API Oficial e ative a integração.' };

  const phone = normalizeBrazilianWhatsAppPhone(to);
  const graphUrl = `https://graph.facebook.com/v19.0/${config.phoneNumberId}/messages`;

  try {
    const res = await fetchGraph(graphUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: phone,
        type: 'interactive',
        interactive: {
          type: 'cta_url',
          body: { text: body },
          action: {
            name: 'cta_url',
            parameters: { display_text: buttonText.slice(0, 20), url },
          },
        },
      }),
    });

    const json = await res.json() as {
      messages?: { id: string }[];
      error?: { message: string; code: number };
    };

    if (!res.ok || json.error) {
      console.error(`[WhatsApp] Send cta_url error para "${phone}":`, json.error);
      return { success: false, error: parseGraphError(json, res, phone, accountId) };
    }

    return { success: true, externalId: json.messages?.[0]?.id };
  } catch (err) {
    console.error('[WhatsApp] Fetch error (cta_url):', err);
    return { success: false, error: 'Falha na conexão com a API do WhatsApp' };
  }
}

/** Envia uma mensagem de TEMPLATE (aprovado pela Meta) — único jeito de reabrir
 *  conversa fora da janela de 24h de atendimento gratuito. */
export async function sendWhatsAppTemplateMessage(
  to: string,
  templateName: string,
  language: string,
  bodyParams: string[],
  accountId: string,
  departmentId?: string | null
): Promise<{ success: boolean; externalId?: string; error?: string; withImage?: boolean }> {
  const config = await getWhatsAppConfig(accountId, departmentId);
  if (!config) {
    return { success: false, error: 'WhatsApp não configurado. Acesse Configurações → API Oficial e salve suas credenciais.' };
  }
  if (!config.active) {
    return { success: false, error: 'WhatsApp inativo. Acesse Configurações → API Oficial e ative a integração.' };
  }

  const phone = normalizeBrazilianWhatsAppPhone(to);
  const url = `https://graph.facebook.com/v19.0/${config.phoneNumberId}/messages`;
  const components: Record<string, unknown>[] = bodyParams.length > 0
    ? [{ type: 'body', parameters: bodyParams.map((text) => ({ type: 'text', text })) }]
    : [];
  // Template com imagem no topo (Fabio 17/12): a Meta exige a imagem em todo envio.
  let image: { id: string } | { link: string } | null = null;
  try {
    image = await templateHeaderImage(accountId, templateName, departmentId);
  } catch (err: any) {
    return { success: false, error: err?.message || 'Falha ao preparar a imagem do template' };
  }
  if (image) components.unshift({ type: 'header', parameters: [{ type: 'image', image }] });

  try {
    const res = await fetchGraph(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: phone,
        type: 'template',
        template: { name: templateName, language: { code: language }, components },
      }),
    });

    const json = await res.json() as {
      messages?: { id: string }[];
      error?: { message: string; code: number };
    };

    if (!res.ok || json.error) {
      console.error(`[WhatsApp] Template send error para "${phone}":`, json.error);
      return { success: false, error: parseGraphError(json, res, phone, accountId) };
    }

    return { success: true, externalId: json.messages?.[0]?.id, withImage: !!image };
  } catch (err) {
    console.error('[WhatsApp] Template fetch error:', err);
    return { success: false, error: 'Falha na conexão com a API do WhatsApp' };
  }
}

// Funil de entrada dos leads de WhatsApp (e da importação). Agora é sempre a
// Caixa de Entrada global única — ver getOrCreateInboxPipeline em
// department.service.ts. `departmentId` fica na assinatura só pra não mexer
// nos callers; é ignorado (não existe mais uma Caixa por setor).
export async function getOrCreateWhatsAppPipeline(accountId: string, _departmentId?: string | null) {
  return getOrCreateInboxPipeline(accountId);
}

// Format phone for display: "5561999990000" → "(61) 99999-0000"; estrangeiro "34612345678" → "+34612345678" (`raw` é o `from` da Meta, sempre com o DDI).
function formatPhoneDisplay(raw: string): string {
  return formatWhatsAppPhoneDisplay(normalizeBrazilianWhatsAppPhone(raw, { e164: true }));
}

// Processa callbacks de status (sent → delivered → read)
export async function processWhatsAppStatus(body: any, io: any) {
  try {
    for (const entry of body?.entry || []) {
      for (const change of entry?.changes || []) {
        const statuses = change?.value?.statuses;
        if (!statuses?.length) continue;

        for (const s of statuses) {
          const externalId = s.id as string;             // wamid.XXX
          const rawStatus  = (s.status as string || '').toUpperCase(); // sent/delivered/read

          // Mapeia para enum do banco
          const statusMap: Record<string, string> = {
            SENT:      'SENT',
            DELIVERED: 'DELIVERED',
            READ:      'READ',
            FAILED:    'FAILED',
          };
          const newStatus = statusMap[rawStatus];
          if (!newStatus || !externalId) continue;

          // Quando falha, a Meta manda o motivo em s.errors — sem guardar isso,
          // a mensagem só aparecia "falhou" sem nenhuma explicação do porquê.
          // O texto cru da Meta vem em inglês; friendlyWhatsAppError traduz os
          // casos mais comuns (ex.: janela de 24h fechada), com fallback pro
          // original + código pra qualquer erro ainda não mapeado.
          let statusError: string | null = null;
          if (newStatus === 'FAILED' && Array.isArray(s.errors) && s.errors.length > 0) {
            const e = s.errors[0];
            const details = e?.error_data?.details;
            const raw = [e?.title || e?.message, details].filter(Boolean).join(' — ');
            statusError = friendlyWhatsAppError(e?.code) || raw;
            if (e?.code) statusError = `${statusError} (código: ${e.code})`;
            // Falha grave avisada pelo webhook (ex.: 131042 pagamento): aviso vermelho.
            if (e?.code) {
              const failed = await prisma.message.findFirst({ where: { externalId }, select: { lead: { select: { accountId: true } } } });
              const { noteWhatsAppFailure } = require('./whatsapp-alert.service') as typeof import('./whatsapp-alert.service');
              noteWhatsAppFailure(failed?.lead?.accountId, Number(e.code)).catch(() => {});
            }
            console.error(`[WA Status] Falha ao entregar ${externalId}:`, JSON.stringify(s.errors));
          }

          // Atualiza mensagem pelo externalId. O status SÓ AVANÇA (enviada → entregue → lida): a Meta às vezes manda os avisos fora de ordem (ex.: "lida" e depois "enviada"),
          // e o "enviada" atrasado sobrescrevia o "lida" — a mensagem chegou, mas ficava com um tracinho só (Fabio 19/10, Mara).
          const previous: Record<string, string[]> = { SENT: ['SENT'], DELIVERED: ['SENT'], READ: ['SENT', 'DELIVERED'], FAILED: ['SENT'] };
          const updated = await prisma.message.updateMany({
            where: { externalId, status: { in: previous[newStatus] as any } },
            data:  { status: newStatus as any, ...(statusError ? { statusError } : {}) },
          });

          if (updated.count > 0) {
            console.log(`[WA Status] ${externalId} → ${newStatus}${statusError ? ` (${statusError})` : ''}`);
            // Entregou de verdade depois de um alerta: o problema passou.
            if (newStatus === 'DELIVERED' || newStatus === 'READ') {
              const ok = await prisma.message.findFirst({ where: { externalId }, select: { createdAt: true, lead: { select: { accountId: true } } } });
              if (ok) {
                const { noteWhatsAppDelivered } = require('./whatsapp-alert.service') as typeof import('./whatsapp-alert.service');
                noteWhatsAppDelivered(ok.lead?.accountId, ok.createdAt).catch(() => {});
              }
            }
            // Busca a mensagem para emitir via socket
            const msg = await prisma.message.findFirst({ where: { externalId } });
            if (msg && io) {
              io.to(`lead:${msg.leadId}`).emit('message_status', {
                id: msg.id,
                status: newStatus,
                statusError: msg.statusError,
              });
            }
            // Número que não existe, em cliente que nunca respondeu: o card vai pra Perdidos (Fabio 09/11).
            if (msg && newStatus === 'FAILED' && Number(s.errors?.[0]?.code) === 131026) {
              const { perdidoSeNumeroInexistente } = require('./numero-inexistente.service') as typeof import('./numero-inexistente.service');
              await perdidoSeNumeroInexistente(msg.leadId, io).catch((err: any) => console.warn('[Número inexistente] falhou:', err?.message));
            }
          }
        }
      }
    }
  } catch (err) {
    console.error('[WA Status] Erro:', err);
  }
}

/** Extrai metadados de uma mídia recebida pela Cloud API (image/audio/video/document/sticker).
 *  Retorna null para texto e para tipos sem mídia (location, contacts, reaction, etc.). */
function getCloudApiMediaInfo(msg: any): { mediaId: string; fileName: string; mimeType: string; caption?: string } | null {
  const node = msg?.[msg?.type];
  const mediaId = node?.id;
  if (!mediaId) return null;
  // O WhatsApp às vezes manda "audio/ogg; codecs=opus" — guardamos só o mime base.
  const mimeType = (node.mime_type || 'application/octet-stream').split(';')[0].trim();
  let fileName: string;
  switch (msg.type) {
    case 'image':    fileName = `foto-${Date.now()}.${mimeType.includes('png') ? 'png' : 'jpg'}`; break;
    case 'video':    fileName = `video-${Date.now()}.${mimeType.includes('3gpp') ? '3gp' : 'mp4'}`; break;
    case 'audio':    fileName = `audio-${Date.now()}.${mimeType.includes('mpeg') ? 'mp3' : mimeType.includes('ogg') ? 'ogg' : 'm4a'}`; break;
    case 'sticker':  fileName = `sticker-${Date.now()}.webp`; break; // a figurinha continua na conversa; só NÃO vai pra pasta do cliente (received-docs.service: isStickerAttachment)
    case 'document': fileName = node.filename || `documento-${Date.now()}`; break;
    default: return null;
  }
  return { mediaId, fileName, mimeType, caption: node.caption };
}

/** Baixa a mídia da Cloud API: 1) resolve a URL temporária pelo media-id, 2) baixa os bytes.
 *  Os dois passos exigem o token. Retorna null (sem derrubar o recebimento) se algo falhar. */
async function downloadCloudApiMedia(mediaId: string, token: string): Promise<Buffer | null> {
  try {
    const metaRes = await fetch(`https://graph.facebook.com/v19.0/${mediaId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const meta = await metaRes.json() as { url?: string; error?: { message?: string } };
    if (!meta.url) {
      console.error('[WA Media] sem URL para media', mediaId, meta.error?.message);
      return null;
    }
    const fileRes = await fetch(meta.url, { headers: { Authorization: `Bearer ${token}` } });
    if (!fileRes.ok) {
      console.error('[WA Media] download falhou:', fileRes.status);
      return null;
    }
    return Buffer.from(await fileRes.arrayBuffer());
  } catch (err) {
    console.error('[WA Media] erro ao baixar:', (err as any)?.message);
    return null;
  }
}

/** Acha (ou cria) o Contact + Lead correspondente a um número de telefone que
 *  chegou pela API Oficial — mensagem OU ligação, mesma lógica de dedupe e
 *  roteamento pros dois casos. Extraído de dentro de processIncomingWhatsApp
 *  (mesmo comportamento, só fatorado) pra ser reaproveitado pela Calling API
 *  sem duplicar a lógica de matching de telefone uma terceira vez.
 *  `textForCampaignDetection` só faz sentido pra mensagem de texto (usado pra
 *  rotear a ficha de campanha do site); ligação não tem texto, passa vazio —
 *  detectCampaignRoute simplesmente não acha nenhuma assinatura e segue o
 *  roteamento normal por setor do número. */
export async function resolveContactAndLeadByPhone(
  accountId: string,
  from: string,
  profileName: string,
  io: any,
  departmentId?: string | null,
  textForCampaignDetection: string = ''
): Promise<{ contact: any; leadId: string; formattedPhone: string; formAdvanced: boolean; propostaAdiante: boolean }> {
  const formattedPhone = formatPhoneDisplay(from);
  // Proposta completa levou o card pra Pré-Análise: a automação da etapa já
  // responde ("Recebi sua proposta...") — a IA não responde em cima.
  let formAdvanced = false;
  let propostaAdiante = false;

  // ── Find or create contact ──────────────────────────────────────────
  // Incidente real: cliente já tinha Contact/Lead criado pelo webhook do
  // site (Contact.whatsappPhone SEMPRE normalizado com o 9º dígito, ver
  // normalizeBrazilianWhatsAppPhone) — mas a Meta às vezes manda `from`
  // SEM o 9º dígito (bug conhecido da Cloud API pra número brasileiro).
  // Comparar `from` cru contra um valor sempre normalizado nunca batia,
  // e o fallback por `phone.contains(...)` também não ajudava (o
  // Contact.phone fica formatado "(DD) 9XXXX-XXXX" — o traço cai bem no
  // meio dos últimos 8 dígitos, então NUNCA é substring de verdade).
  // Resultado: um card novo nascia pra cada variação, cliente duplicado.
  // Agora compara pelas DUAS formas (com e sem o 9º dígito).
  const normalizedFrom = normalizeBrazilianWhatsAppPhone(from, { e164: true });
  const withoutNinthDigit = normalizedFrom.length === 13 && normalizedFrom.startsWith('55')
    ? normalizedFrom.slice(0, 4) + normalizedFrom.slice(5)
    : normalizedFrom;
  // Número estrangeiro gravado até 15/12 com um 55 na frente (ver normalizeBrazilianWhatsAppPhone): acha o contato antigo e corrige o número dele.
  const legado = legacyBrPrefixedPhone(normalizedFrom);
  let contact = await prisma.contact.findFirst({
    where: {
      accountId,
      OR: [
        { whatsappPhone: normalizedFrom },
        { whatsappPhone: withoutNinthDigit },
        ...(legado ? [{ whatsappPhone: legado }] : []),
        { phone: { contains: from.slice(-8) } },
      ],
    },
    include: { leads: { take: 1, orderBy: { updatedAt: 'desc' } } },
  });
  if (contact && legado && contact.whatsappPhone === legado) {
    const mesmoNumero = (contact.phone || '').replace(/\D/g, '') === normalizedFrom;
    await prisma.contact.update({ where: { id: contact.id }, data: { whatsappPhone: normalizedFrom, ...(mesmoNumero ? { phone: formattedPhone } : {}) } }).catch(() => {});
    contact = { ...contact, whatsappPhone: normalizedFrom, ...(mesmoNumero ? { phone: formattedPhone } : {}) };
    console.log(`[WhatsApp] contato ${contact.id}: número estrangeiro sem o 55 errado`);
  }

  if (!contact) {
    // Grava sempre normalizado (com o 9º dígito) — mesmo formato que o
    // webhook do site usa (site-lead.service.ts) — pra não perpetuar o
    // mesmo desencontro na direção oposta (cliente manda WhatsApp
    // primeiro, preenche o site depois).
    contact = await prisma.contact.create({
      data: {
        name: profileName,
        whatsappPhone: normalizedFrom,
        phone: formattedPhone,
        accountId,
      },
      include: { leads: { take: 1, orderBy: { updatedAt: 'desc' } } },
    });
    console.log(`[WhatsApp] Contato criado: ${contact.id} — ${profileName}`);
  } else if (!contact.whatsappPhone) {
    await prisma.contact.update({
      where: { id: contact.id },
      data: { whatsappPhone: normalizedFrom, phone: contact.phone || formattedPhone },
    });
  }

  // Número sem card, mas que já está num card como o OUTRO telefone do cliente (telefone_1/telefone_alt — ex.: sobrou de uma unificação): a conversa
  // continua NAQUELE card e as respostas passam a ir pra esse número (mesma regra da unificação: vale o número que escreveu por último). Antes nascia
  // um card novo com a IA ligada, a IA respondia e só depois a unificação juntava (Fabio 08/11, Andréa: card Perdido com IA desligada recebeu resposta da IA).
  if (!contact.leads.length) {
    const core = normalizedFrom.replace(/\D/g, '').slice(-8);
    const achado = core.length === 8 ? (await prisma.$queryRaw<{ id: string }[]>`
      SELECT l.id FROM "Lead" l LEFT JOIN "Contact" c ON c.id = l."contactId"
      WHERE l."accountId" = ${accountId} AND l.archived = false AND l."isGroup" = false AND l."contactId" IS DISTINCT FROM ${contact.id}
        AND ${core} IN (
          right(regexp_replace(COALESCE(l."customFields"->>'telefone_1', ''), '\\D', '', 'g'), 8),
          right(regexp_replace(COALESCE(l."customFields"->>'telefone_alt', ''), '\\D', '', 'g'), 8),
          right(regexp_replace(COALESCE(c.phone, ''), '\\D', '', 'g'), 8),
          right(regexp_replace(COALESCE(c."whatsappPhone", ''), '\\D', '', 'g'), 8))
      ORDER BY l."updatedAt" DESC LIMIT 1`)[0] : undefined;
    const card = achado && await prisma.lead.findUnique({ where: { id: achado.id }, include: { contact: { select: { phone: true, whatsappPhone: true } } } });
    if (card) {
      const anterior = (card.contact?.whatsappPhone || card.contact?.phone || '').trim();
      const trocaAlt = !!anterior && anterior.replace(/\D/g, '').slice(-8) !== core;
      await prisma.lead.update({ where: { id: card.id }, data: { contactId: contact.id } });
      if (trocaAlt) await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = jsonb_set(COALESCE("customFields", '{}'::jsonb), '{telefone_alt}', to_jsonb(${anterior}::text), true) WHERE id = ${card.id}`;
      await prisma.note.create({ data: { leadId: card.id, type: 'DATA_EDIT', content: `📞 O cliente escreveu pelo outro número dele (${normalizedFrom}): a conversa segue neste card e as respostas passam a ir pra esse número.${trocaAlt ? ` O anterior (${anterior}) ficou registrado como outro número.` : ''}` } }).catch(() => {});
      console.log(`[WhatsApp] ${normalizedFrom} sem card próprio → card ${card.id} (outro número do mesmo cliente)`);
      const { contact: _c, ...semContato } = card;
      contact = { ...contact, leads: [semContato] };
    }
  }

  // ── Find or create lead ─────────────────────────────────────────────
  let leadId: string;

  if (contact.leads.length > 0) {
    // Existing lead — update customFields if telefone_1 is missing
    const existingLead = contact.leads[0];
    const cf = (existingLead as any).customFields as Record<string, string> | null;
    if (!cf?.telefone_1) {
      await prisma.lead.update({
        where: { id: existingLead.id },
        data: {
          customFields: {
            ...((cf as any) || {}),
            participante_1: cf?.participante_1 || profileName,
            telefone_1: formattedPhone,
          } as any,
        },
      });
    }
    leadId = existingLead.id;

    // Formulário completo do site chegando numa conversa que JÁ existe (o
    // roteamento por campanha abaixo só lê a ficha na 1ª mensagem de um
    // contato novo): preenche o card com os dados dela, esteja a IA ligada
    // ou não. Pedido do usuário 2026-09-25.
    const { parseProposalForm } = require('./campaign-detection.service') as typeof import('./campaign-detection.service');
    const form = parseProposalForm(textForCampaignDetection);
    if (form) {
      const fresh = await prisma.lead.findUnique({ where: { id: existingLead.id }, select: { customFields: true, name: true, contactId: true } });
      // Card que nasceu só com o telefone (ex.: criado pela equipe pelo número) ganha o nome da proposta — card e contato (Fabio 27/10, Luciano ficou "(62) 98207-9591").
      const renomear = !!form.fields.participante_1 && isCallableName(form.fields.participante_1) && !isCallableName(fresh?.name);
      await prisma.lead.update({
        where: { id: existingLead.id },
        data: { customFields: { ...((fresh?.customFields as any) || {}), ...form.fields } as any, ...(renomear ? { name: normalizeClientName(form.fields.participante_1) } : {}) },
      });
      // Finalidade do imóvel pela proposta (Fabio 06/11) — só com o campo vazio; a varredura de 10 em 10 min pega o resto (e-mail, documentos).
      (require('./finalidade-imovel.service') as typeof import('./finalidade-imovel.service')).preencherFinalidade(existingLead.id, io, textForCampaignDetection).catch((e: any) => console.error('[Finalidade]', e?.message));
      if (renomear) {
        if (fresh?.contactId) await prisma.contact.update({ where: { id: fresh.contactId }, data: { name: normalizeClientName(form.fields.participante_1) } }).catch(() => {});
        await prisma.note.create({ data: { leadId: existingLead.id, type: 'DATA_EDIT', content: `📝 Nome do card corrigido pela proposta do site: "${fresh?.name}" → "${normalizeClientName(form.fields.participante_1)}".` } }).catch(() => {});
      }
      logActivity({
        accountId, userId: null, userName: 'Formulário do site', action: 'lead_edited', leadId: existingLead.id, leadName: fresh?.name,
        summary: `preencheu o card com o formulário do site (${Object.keys(form.fields).join(', ')})`,
      });
      console.log(`[Formulário] "${form.label}" preencheu o card ${existingLead.id} (${Object.keys(form.fields).length} campos)`);

      // E leva pra Pré-Análise (se ainda estava antes dela) — dispara as
      // automações dessa etapa como se alguém tivesse movido o card (ex.:
      // mensagem "Recebi sua proposta certinha..." e desligar a IA).
      const { advanceLeadOnProposalForm } = require('./campaign-detection.service') as typeof import('./campaign-detection.service');
      const moved = await advanceLeadOnProposalForm(accountId, existingLead.id, textForCampaignDetection).catch((err) => {
        console.error('[Formulário] Falha ao mover pra pré-análise:', err);
        return null;
      });
      if (moved) {
        formAdvanced = true;
        logActivity({
          accountId, userId: null, userName: 'Formulário do site', action: 'lead_stage_changed', leadId: existingLead.id, leadName: fresh?.name,
          summary: `moveu o card pra "${moved.stageName}" (formulário completo recebido)`,
        });
        console.log(`[Formulário] card ${existingLead.id} movido pra "${moved.stageName}"`);
        const { runAutomations } = require('./automation.service') as typeof import('./automation.service');
        runAutomations({ accountId, trigger: 'STAGE_CHANGE', leadId: existingLead.id, io, context: { newStageId: moved.stageId } }).catch(() => {});
      } else if (await isSiteFormAckPending(existingLead.id, textForCampaignDetection)) {
        // A proposta chegou ANTES por e-mail (card já na Pré-Análise, sem resposta —
        // e-mail não é respondido): agora, pelo WhatsApp, sai a confirmação.
        const nowStage = await prisma.lead.findUnique({ where: { id: existingLead.id }, select: { stageId: true, stage: { select: { name: true } } } });
        if (nowStage && /pre-?\s?an[aá]lise/i.test(nowStage.stage?.name || '') && !/aprovad/i.test(nowStage.stage?.name || '')) {
          formAdvanced = true;
          console.log(`[Formulário] card ${existingLead.id}: proposta chegou pelo WhatsApp depois do e-mail — mandando a confirmação`);
          const { runAutomations } = require('./automation.service') as typeof import('./automation.service');
          runAutomations({ accountId, trigger: 'STAGE_CHANGE', leadId: existingLead.id, io, context: { newStageId: nowStage.stageId } }).catch(() => {});
        }
      }
      // Card já adiante da Pré-Análise: o aviso de etapa (proposta-adiante.service) responde a esta proposta — a IA da conversa não (Fabio 08/11).
      if (!formAdvanced && await (require('./proposta-adiante.service') as typeof import('./proposta-adiante.service')).temPropostaAdiante(existingLead.id).catch(() => false)) propostaAdiante = true;
    }
  } else {
    // Lead de campanha (ficha do site preenchida) já nasce no funil/estágio
    // certo, com os campos da ficha pré-preenchidos — em vez da Caixa de
    // Entrada genérica. Só na criação do lead (1ª mensagem do contato);
    // sem match, segue o roteamento normal por setor do número.
    const { detectCampaignRoute } = require('./campaign-detection.service') as typeof import('./campaign-detection.service');
    const campaignRoute = await detectCampaignRoute(accountId, textForCampaignDetection).catch(() => null);

    // Get dedicated WhatsApp pipeline (do setor deste número/config, se houver)
    const pipeline = campaignRoute ? null : await getOrCreateWhatsAppPipeline(accountId, departmentId);
    const admin =
      (departmentId && await prisma.user.findFirst({ where: { accountId, departmentIds: { has: departmentId } }, orderBy: { createdAt: 'asc' } })) ||
      (await prisma.user.findFirst({ where: { accountId }, orderBy: { createdAt: 'asc' } }));

    if ((!campaignRoute && !pipeline!.stages.length) || !admin) {
      throw new Error('Pipeline sem estágios ou sem usuário admin');
    }

    const lead = await prisma.lead.create({
      data: {
        name: profileName,
        accountId,
        pipelineId: campaignRoute ? campaignRoute.pipelineId : pipeline!.id,
        stageId: campaignRoute ? campaignRoute.stageId : pipeline!.stages[0].id,
        userId: admin.id,
        contactId: contact.id,
        status: 'OPEN',
        tags: campaignRoute ? ['WhatsApp', 'Campanha'] : ['WhatsApp'],
        // Auto-fill participant fields — ficha de campanha tem prioridade
        // sobre o nome/telefone do perfil do WhatsApp quando os dois existem.
        customFields: {
          participante_1: profileName,
          telefone_1: formattedPhone,
          ...(campaignRoute?.fields || {}),
        } as any,
      },
    });
    if (campaignRoute) console.log(`[Campanha] Lead roteado por "${campaignRoute.signature}": ${lead.id}`);
    leadId = lead.id;
    console.log(`[WhatsApp] Lead criado: ${lead.id} — ${profileName} (${formattedPhone})`);
    const { runAutomations } = require('./automation.service') as typeof import('./automation.service');
    runAutomations({ accountId, trigger: 'NEW_LEAD', leadId: lead.id, io }).catch(() => {});
    // Ficha completa (campaignRoute) nasce DIRETO no estágio-alvo (ex.:
    // Pré-Análise) — nunca passa pela rota de mudança de estágio de
    // verdade, então uma automação STAGE_CHANGE configurada pra esse
    // estágio nunca disparava (mesma lacuna já corrigida antes pro
    // FORM_SUBMITTED/"Ativar IA" — aqui é o caminho de criação via
    // WhatsApp, não o webhook do site). Dispara manualmente como se
    // tivesse "mudado" pro estágio de nascimento.
    if (campaignRoute) {
      formAdvanced = true;
      runAutomations({ accountId, trigger: 'STAGE_CHANGE', leadId: lead.id, io, context: { newStageId: campaignRoute.stageId } }).catch(() => {});
    }
  }

  return { contact, leadId, formattedPhone, formAdvanced, propostaAdiante };
}

/** Localização que o cliente manda pelo WhatsApp (type "location"): vira texto com o nome/endereço e o link do mapa. Antes era DESCARTADA (Fabio 26/10: "não estou recebendo a localização no Inbox do CRM"). Pura (testável). */
/** Texto que chega INTEIRO codificado como URL ("Ol%C3%A1%21%20Vim%20pelo%20Instagram…" — link de anúncio/Instagram com a mensagem pronta): decodifica pra leitura normal.
 *  Sem isso a palavra gigante sem espaço estourava a largura da conversa no celular (Fabio 26/10, João Vito). Só mexe quando não há espaço e há %XX; se não decodificar, devolve igual. Pura (testável). */
export function decodeIfUrlEncoded(text: string): string {
  const t = String(text || '');
  if (!t || /\s/.test(t) || !/%[0-9A-Fa-f]{2}/.test(t)) return t;
  try { const d = decodeURIComponent(t.replace(/\+/g, ' ')); return d.trim() ? d : t; } catch { return t; }
}

/** Contato(s) compartilhado(s) — cartão/vCard (`type: "contacts"` da API Oficial). Antes era descartado (Fabio 11/11, Jaime mandou o contato do corretor:
 *  "o CRM não conseguiu identificar esse contato"). Nome + telefone de cada um; o 1º telefone de cada contato. Pura. */
export function cloudSharedContacts(contacts: any): { nome: string; telefone: string }[] {
  return (Array.isArray(contacts) ? contacts : []).map((c: any) => {
    const nome = String(c?.name?.formatted_name || [c?.name?.first_name, c?.name?.last_name].filter(Boolean).join(' ') || c?.org?.company || '').trim();
    const f = (Array.isArray(c?.phones) ? c.phones : []).find((x: any) => x?.phone || x?.wa_id) || {};
    const telefone = String(f.phone || (f.wa_id ? `+${f.wa_id}` : '')).trim();
    return { nome, telefone };
  }).filter((c) => c.nome || c.telefone);
}

export function formatCloudLocation(loc: { latitude?: number | string; longitude?: number | string; name?: string; address?: string; url?: string } | null | undefined): string {
  const lat = Number(loc?.latitude), lng = Number(loc?.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return '';
  const nome = String(loc?.name || '').trim();
  const end = String(loc?.address || '').trim();
  const link = `https://www.google.com/maps?q=${lat},${lng}`;
  return `📍 Localização${nome ? `: ${nome}` : ''}${end ? `${nome ? ' — ' : ': '}${end}` : ''}\n${link}`;
}

export async function processIncomingWhatsApp(body: any, accountId: string, io: any, departmentId?: string | null) {
  try {
    const config = await getWhatsAppConfig(accountId, departmentId);
    const entry = body?.entry?.[0];
    const changes = entry?.changes?.[0];
    const value = changes?.value;

    if (!value?.messages?.length) return;

    for (const msg of value.messages) {
      const mediaInfo = getCloudApiMediaInfo(msg);
      // Clique em botão de resposta rápida (ex.: Sim/Não de uma Resposta rápida) — antes
      // disto, uma resposta assim era descartada inteira (nem virava Message),
      // por não ser nem "text" nem mídia suportada.
      // Botão de TEMPLATE (ex.: "Tenho interesse" das boas-vindas) chega como
      // type "button" — era descartado inteiro até 26/09 (229 boas-vindas e só
      // 1 resposta registrada).
      const buttonReplyTitle: string | undefined = msg.type === 'interactive'
        ? (msg.interactive?.button_reply?.title || msg.interactive?.list_reply?.title)
        : msg.type === 'button'
        ? (msg.button?.text || msg.button?.payload)
        : undefined;

      // Reação (emoji) do cliente numa mensagem existente — não vira Message
      // nova, só atualiza a mensagem alvo. Precisa vir ANTES do filtro de
      // descarte abaixo (reaction não é texto/botão/mídia, cairia fora sem isso).
      if (msg.type === 'reaction') {
        const targetWamid = msg.reaction?.message_id as string | undefined;
        const emoji = (msg.reaction?.emoji as string | undefined) || '';
        if (targetWamid) {
          try {
            const existing = await prisma.message.findFirst({
              where: { externalId: targetWamid, lead: { accountId } },
              select: { id: true, leadId: true, reactions: true },
            });
            if (existing) {
              const current = (Array.isArray(existing.reactions) ? existing.reactions : []) as { emoji: string; fromMe: boolean; at: string }[];
              const withoutReactor = current.filter((r) => r.fromMe); // reação do cliente: sempre fromMe:false
              const next = emoji ? [...withoutReactor, { emoji, fromMe: false, at: new Date().toISOString() }] : withoutReactor;
              await prisma.message.update({ where: { id: existing.id }, data: { reactions: next as any } });
              io.to(`lead:${existing.leadId}`).emit('message_reaction', { id: existing.id, reactions: next });
            }
          } catch (err) {
            console.error('[WhatsApp] Erro ao processar reação recebida:', err);
          }
        }
        continue;
      }

      // Resposta do cliente a um pedido de permissão pra ligar (Fase 2 da
      // Calling API) — também chega por aqui (campo `messages`, não
      // `calls`), como um `interactive` de tipo próprio. Mesmo motivo do
      // require() tardio usado pros outros services deste arquivo: evita
      // import circular (whatsapp-calling.service.ts já importa daqui).
      const { handleCallPermissionReply } = require('./whatsapp-calling.service') as typeof import('./whatsapp-calling.service');
      if (await handleCallPermissionReply(msg, accountId, io)) continue;

      // Processa texto, clique em botão, OU mídia suportada (imagem/áudio/
      // vídeo/documento/sticker). Localização e contato compartilhado (11/11) viram texto — mas
      // loga o que for descartado por tipo desconhecido (não 'text'), pra
      // não repetir o incidente do call_permission_reply que sumia sem
      // nenhum rastro por causa de um match exato que não bateu.
      const locationText = msg.type === 'location' ? formatCloudLocation(msg.location) : '';
      // Contato compartilhado (Fabio 11/11): vira mensagem com o cartão (sharedContactName/Phone — a Inbox mostra "Conversar"/"Criar lead").
      const contatos = msg.type === 'contacts' ? cloudSharedContacts(msg.contacts) : [];
      const contactText = contatos.map((c) => `📇 Contato: ${c.nome || 'sem nome'}${c.telefone ? ` — ${c.telefone}` : ''}`).join('\n');
      if (msg.type !== 'text' && !buttonReplyTitle && !mediaInfo && !locationText && !contactText) {
        if (msg.type && msg.type !== 'unknown') {
          console.log(`[WhatsApp] Mensagem tipo="${msg.type}" descartada (não tratada):`, JSON.stringify(msg));
        }
        continue;
      }

      const from = msg.from as string; // e.g. "5561999990001"
      let text = mediaInfo
        ? `📎 ${mediaInfo.fileName}${mediaInfo.caption ? ` — ${mediaInfo.caption}` : ''}`
        : buttonReplyTitle || locationText || contactText || decodeIfUrlEncoded((msg.text?.body as string) || '') || '';
      const externalId = msg.id as string;
      const profileName = normalizeClientName(value.contacts?.[0]?.profile?.name || `+${from}`);

      console.log(`[WhatsApp] Incoming from=${from} name="${profileName}"`);

      let leadId: string;
      let formattedPhone: string;
      let formAdvanced = false;
      let propostaAdiante = false;
      try {
        const resolved = await resolveContactAndLeadByPhone(accountId, from, profileName, io, departmentId, text);
        leadId = resolved.leadId;
        formattedPhone = resolved.formattedPhone;
        formAdvanced = resolved.formAdvanced;
        propostaAdiante = resolved.propostaAdiante;
      } catch (err) {
        console.error('[WhatsApp] Erro ao resolver contato/lead:', err);
        continue;
      }

      // Resposta/clique num botão de uma mensagem NOSSA: vai pro card da
      // mensagem respondida (a Meta manda o wamid dela em context.id). O
      // telefone sozinho pode achar outro card do mesmo número (contato
      // duplicado, card antigo arquivado) — foi o que aconteceu no teste do
      // "Tenho interesse" em 26/09: o clique caiu no card arquivado.
      const repliedWamid = msg.context?.id as string | undefined;
      if (repliedWamid) {
        const replied = await prisma.message.findFirst({
          where: { externalId: repliedWamid, direction: 'OUTBOUND', lead: { accountId } },
          select: { leadId: true },
        });
        if (replied && replied.leadId !== leadId) {
          console.log(`[WhatsApp] Resposta à mensagem ${repliedWamid} → card ${replied.leadId} (telefone apontava ${leadId})`);
          leadId = replied.leadId;
        }
      }

      // ── Avoid duplicate messages ────────────────────────────────────────
      const existing = await prisma.message.findFirst({ where: { externalId } });
      if (existing) continue;

      // ── Baixa a mídia, se houver (não bloqueia o texto se falhar) ────────
      let mediaBuffer: Buffer | null = null;
      if (mediaInfo && config?.accessToken) {
        mediaBuffer = await downloadCloudApiMedia(mediaInfo.mediaId, config.accessToken);
      }

      // ── Áudio do cliente: transcreve (fica embaixo do áudio na conversa,
      // igual legenda) e a IA responde o que foi falado. Fabio 28/09.
      let voiceTranscript: string | null = null;
      if (msg.type === 'audio' && mediaBuffer && mediaInfo) {
        const { transcribeVoiceNote } = require('./speech-to-text.service') as typeof import('./speech-to-text.service');
        voiceTranscript = await transcribeVoiceNote(mediaBuffer, mediaInfo.mimeType, { inline: true });
        if (voiceTranscript) {
          text = `📎 ${mediaInfo.fileName} — 🎤 ${voiceTranscript}`;
          console.log(`[Transcrição] áudio de ${from}: ${voiceTranscript.length} caracteres`);
        }
      }

      // ── Citação (cliente respondeu citando uma mensagem, dele ou nossa) ──
      // A Meta manda `context.id` com o wamid da mensagem citada. Só existia
      // o caminho contrário (agente cita ao responder, via replyTo* no envio
      // — ver sendOutboundWhatsApp) — aqui a citação chegava e sumia: a
      // mensagem em si salvava normal, só sem o balãozinho de "respondendo
      // a...". Mesmos 3 campos, preenchidos igual pro lado de cá.
      let replyToExternalId: string | undefined;
      let replyToContent: string | undefined;
      let replyToSender: string | undefined;
      const quotedWamid = msg.context?.id as string | undefined;
      if (quotedWamid) {
        const quoted = await prisma.message.findFirst({
          where: { externalId: quotedWamid, leadId },
          select: { content: true, direction: true, senderName: true, sentBy: { select: { name: true } } },
        });
        if (quoted) {
          replyToExternalId = quotedWamid;
          replyToContent = quoted.content;
          replyToSender = quoted.direction === 'OUTBOUND' ? (quoted.sentBy?.name || 'Você') : (quoted.senderName || profileName);
        }
      }

      // ── Save message ────────────────────────────────────────────────────
      const message = await prisma.message.create({
        data: {
          content: text,
          direction: 'INBOUND',
          channel: 'WHATSAPP',
          leadId,
          read: false,
          externalId,
          status: 'DELIVERED',
          ...(replyToExternalId ? { replyToExternalId, replyToContent, replyToSender } : {}),
          // Um contato só → cartão na Inbox; vários → o texto lista todos (o cartão esconderia os outros).
          ...(contatos.length === 1 ? { sharedContactName: contatos[0].nome || null, sharedContactPhone: contatos[0].telefone || null } : {}),
          ...(mediaBuffer && mediaInfo ? {
            attachments: {
              create: { leadId, fileName: mediaInfo.fileName, mimeType: mediaInfo.mimeType, data: mediaBuffer },
            },
          } : {}),
        },
        include: { attachments: true },
      });

      // Corretor/vendedor indicado pelo cliente do Financiamento (Fabio 11/11): o cartão de contato vira pedido da documentação do imóvel e do vendedor
      // (o CRM chama a pessoa — contato-indicado.service); arquivo que essa pessoa manda na conversa dela vai pro card do cliente.
      if (contatos.length) {
        const { registrarContatoIndicado } = require('./contato-indicado.service') as typeof import('./contato-indicado.service');
        for (const c of contatos) registrarContatoIndicado(accountId, leadId, c, message.id).catch((e: any) => console.error('[Contato indicado]', e?.message));
      }
      if (mediaBuffer && mediaInfo && msg.type !== 'audio' && msg.type !== 'sticker') {
        const { repassarArquivoDoTerceiro } = require('./contato-indicado.service') as typeof import('./contato-indicado.service');
        repassarArquivoDoTerceiro(accountId, leadId, { fileName: mediaInfo.fileName, mimeType: mediaInfo.mimeType, caption: mediaInfo.caption || null, buffer: mediaBuffer }, io).catch((e: any) => console.error('[Contato indicado] arquivo:', e?.message));
      }

      // Anexo sobe pro Drive na hora e os bytes saem do banco. Sem isso o
      // Postgres enchia (incidentes de 2026-08-05 e 2026-08-26 — disco 100%,
      // CRM fora do ar). Fire-and-forget: falha/Drive desconectado não pode
      // atrapalhar o recebimento — nesse caso os bytes ficam no banco mesmo, e
      // o arquivamento periódico pega depois. A rota do anexo já sabe servir do
      // Drive quando `data` está vazio.
      for (const att of message.attachments || []) {
        const { autoUploadAttachmentToDrive } = require('./google.service') as typeof import('./google.service');
        autoUploadAttachmentToDrive(accountId, leadId, att.id).catch((err: any) =>
          console.error('[Drive] Auto-upload do anexo falhou:', err?.message));
      }
      // Documentação ZIPADA (Fabio 12/11): o CRM abre o .zip e anexa cada PDF/imagem nesta mensagem, como anexo comum (Drive → conferência). .rar/.7z: só avisa a equipe.
      if (mediaBuffer && msg.type === 'document' && message.attachments?.[0]) {
        const { aoReceberCompactado } = require('./zip-attachment.service') as typeof import('./zip-attachment.service');
        aoReceberCompactado({ accountId, leadId, messageId: message.id, attachment: message.attachments[0], buffer: mediaBuffer, io }).catch((err: any) => console.error('[Zip] falhou:', err?.message));
      }
      // Arquivo mandado por LINK de compartilhamento (Adobe, Google Drive, Dropbox — Fabio 03/11): o CRM baixa e anexa nesta mensagem, como um anexo comum.
      if (text && /https?:\/\//i.test(text)) {
        const { importShareLinks } = require('./share-link.service') as typeof import('./share-link.service');
        importShareLinks({ accountId, leadId, messageId: message.id, text, io }).catch((err: any) => console.error('[Link compartilhado] falhou:', err?.message));
      }

      // ── Emit via Socket.io ──────────────────────────────────────────────
      if (io) {
        // Para quem está com o lead aberto (atualiza o chat em tempo real)
        io.to(`lead:${leadId}`).emit('new_message', message);
        // Para o dashboard inteiro — evento SEPARADO só para som/badge (sem duplicar mensagem)
        io.to(`account_${accountId}`).emit('new_notification', { leadId, message });
      }
      const { sendPushToAccount } = require('./push.service') as typeof import('./push.service');
      sendPushToAccount(accountId, { title: profileName || 'Nova mensagem', body: text || '📎 Anexo recebido', leadId }).catch(() => {});
      // Mensagens guardadas pra sair na 1ª resposta do cliente (reply-pending.service): ex.: pedido de documento depois de um template que abriu a janela.
      { const { releaseOnReply } = require('./reply-pending.service') as typeof import('./reply-pending.service'); releaseOnReply(prisma, { accountId, leadId, io }).catch((err: any) => console.warn('[Resposta pendente]', err?.message)); }
      // Aviso + certidão de ônus que esperavam a janela de 24 h abrir (template "Olá, tudo bem?" já foi) saem quando o cliente responde (certidao-followup).
      { const { releaseCertidaoPending } = require('./certidao-followup.service') as typeof import('./certidao-followup.service'); releaseCertidaoPending(prisma, { accountId, leadId, io }).catch((err: any) => console.warn('[Certidão] aviso pendente:', err?.message)); }

      // Oferta de emissão da certidão pelo ONR esperando resposta (Fabio 20/10): se o cliente aceitou, a extensão do ONR é acionada agora. Sem oferta pendente não gasta nada.
      if (text) { const { checkCertidaoAcceptance } = require('./certidao-offer.service') as typeof import('./certidao-offer.service'); checkCertidaoAcceptance(accountId, leadId, text, io).catch((e: any) => console.warn('[Certidão] aceitação:', e?.message)); }
      // Cliente disse que pagou o PIX da certidão (Fabio 30/10): só aí a extensão confere no RI Digital.
      if (text) { const { checkPaidClaim } = require('./certidao.service') as typeof import('./certidao.service'); checkPaidClaim(prisma, { accountId, leadId, text, io }).catch((e: any) => console.warn('[Certidão] disse que pagou:', e?.message)); }
      // Resposta do cliente à pergunta "você confirma que quer seguir com a proposta do Inter?" (Fabio 21/10): SIM claro libera o aviso à equipe pra clicar em "Seguir com proposta".
      if (text) { const { onClientReply } = require('./inter-seguir.service') as typeof import('./inter-seguir.service'); onClientReply(accountId, leadId, text).catch((e: any) => console.warn('[Inter seguir] resposta:', e?.message)); }
      // Vistoria do Financiamento (Fabio 30/10): resposta à lista da declaração de saúde do Santander e aos dados da vistoria (contato do corretor/vendedor, conta do vendedor…).
      if (text) { const { onClientReplyVistoriaFh } = require('./vistoria-santander-fh.service') as typeof import('./vistoria-santander-fh.service'); onClientReplyVistoriaFh(accountId, leadId, text, io).catch((e: any) => console.warn('[Vistoria FH] resposta:', e?.message)); }
      // Quem acompanha a vistoria (Fabio 14/11 — todos os bancos): resposta à pergunta vai pro "Contato vistoria" e libera o pedido armado (vistoria-contato.service). Cartão de contato também conta.
      { const { onClientReplyContatoVistoria } = require('./vistoria-contato.service') as typeof import('./vistoria-contato.service'); onClientReplyContatoVistoria(accountId, leadId, io as any).catch((e: any) => console.warn('[Contato vistoria] resposta:', e?.message)); }
      // Questionário da contratação do Inter (Fabio 30/10): resposta ao template abre a janela e a pergunta sai; resposta às perguntas é lida e vai pro e-mail do consultor.
      { const { onClientReplyQuestionario } = require('./inter-questionario.service') as typeof import('./inter-questionario.service'); onClientReplyQuestionario(accountId, leadId, io as any).catch((e: any) => console.warn('[Questionário Inter] resposta:', e?.message)); }
      // Cliente cobrando o resultado da análise (Fabio 21/10): a extensão é acionada na hora — conferir o portal ou rodar de novo (credit-recovery).
      if (text) { const { onClientChase } = require('./credit-recovery.service') as typeof import('./credit-recovery.service'); onClientChase(accountId, leadId, text).catch((e: any) => console.warn('[Cobrança] retomar análise:', e?.message)); }
      if (text) { const { marcarTransferenciaPendente } = require('./certidao-offer.service') as typeof import('./certidao-offer.service'); marcarTransferenciaPendente(accountId, leadId, text).catch((e: any) => console.warn('[Dono] transferência pendente:', e?.message)); }
      // Cliente só com a escritura e sem a certidão de ônus (essencial pra solicitar a vistoria — Fabio 21/10, Luiz Fernando): a IA se oferece pra emitir pelo ONR. Espera 30 s pra a resposta da IA sair antes (não duplica mensagem).
      if (text) setTimeout(() => { (require('./certidao-offer.service') as typeof import('./certidao-offer.service')).maybeOfferCertidao(accountId, leadId, io).catch((e: any) => console.warn('[Certidão] oferta:', e?.message)); }, 30_000);
      // Dados que o cliente manda (CPF, renda, e-mail, imóvel…) vão pro card MESMO com a IA do card desligada (Fabio 28/10). Com ela ligada, quem preenche é a
      // própria resposta da IA (extractedFields) — card-fill.service confere isso na hora e só lê a rajada inteira, 20 s depois da última mensagem.
      { const { scheduleCardFill } = require('./card-fill.service') as typeof import('./card-fill.service'); scheduleCardFill(accountId, leadId, io); }
      // Código do SMS da CAIXA (desbloqueio do outro correspondente, Fabio 18/11) — IA ligada ou não: o número que o cliente manda depois do "Enviar Token" vai pro card,
      // a extensão (parada na tela do token) pega e digita.
      if (text) { const { aoReceberDoCliente } = require('./caixa-desbloqueio.service') as typeof import('./caixa-desbloqueio.service'); aoReceberDoCliente(accountId, leadId, text).catch((e: any) => console.warn('[CAIXA desbloqueio] mensagem do cliente:', e?.message)); }
      // Cliente fala em seguir pela CAIXA com a IA do card DESLIGADA (Fabio 11/11: "ele informar ou a gente"): consulta do nome na CAIXA antes de qualquer documento.
      if (text) { const { detectarPedidoCaixa } = require('./caixa-screening.service') as typeof import('./caixa-screening.service'); detectarPedidoCaixa(accountId, leadId, text, 'cliente', io as any).catch((e: any) => console.warn('[CAIXA] pedido do cliente:', e?.message)); }
      // Card em "Aguardando Documentação": o cliente mandou um DOCUMENTO
      // (foto ou arquivo) → agenda a conferência (espera ele terminar de
      // mandar). Só com documento — texto/áudio não gastam crédito de IA
      // (Fabio 29/09). IA ligada ou não. Ver docs-checker.service.ts.
      if (msg.type === 'document' || msg.type === 'image') {
        const { scheduleDocsCheck } = require('./docs-checker.service') as typeof import('./docs-checker.service');
        scheduleDocsCheck(accountId, leadId, io).catch(() => {});
      }
      // Comprovante do PIX da certidão (ONR): confirma o pagamento e só então a extensão vai buscar a certidão (certidao.service).
      if (msg.type === 'document' || msg.type === 'image') {
        const { checkPaymentProof } = require('./certidao.service') as typeof import('./certidao.service');
        for (const att of message.attachments || []) checkPaymentProof(prisma, { accountId, leadId, att: { id: att.id, fileName: att.fileName, mimeType: att.mimeType, data: att.data, driveFileId: att.driveFileId }, io }).catch((err: any) => console.warn('[Certidão] comprovante:', err?.message));
      }
      // Comprovante do boleto da vistoria CAIXA (Fabio 18/12): confere e, se for o pagamento da taxa, a extensão do SIOPI abre a OS (Taxa existente).
      if (msg.type === 'document' || msg.type === 'image') {
        const { conferirComprovanteVistoria } = require('./vistoria-caixa.service') as typeof import('./vistoria-caixa.service');
        for (const att of message.attachments || []) conferirComprovanteVistoria(accountId, leadId, { id: att.id, fileName: att.fileName, mimeType: att.mimeType, data: att.data, driveFileId: att.driveFileId }, io).catch((err: any) => console.warn('[Vistoria CAIXA] comprovante:', err?.message));
      }
      // "Te mando mais tarde / amanhã" em Aguardando Documentação: agenda a cobrança (antes da janela de 24 h fechar) sem tirar o card da etapa.
      if (msg.type === 'text' && text) {
        const { maybeScheduleDocsFollowUp } = require('./docs-checker.service') as typeof import('./docs-checker.service');
        maybeScheduleDocsFollowUp(accountId, leadId, text).catch(() => {});
        // "Me manda msg às 16", "me chama amanhã" em qualquer outra etapa: o CRM chama no horário (Fabio 04/11).
        (require('./ai-promise.service') as typeof import('./ai-promise.service')).registrarPedidoDoCliente(leadId, text).catch(() => {});
        // Prospecção/Follow Up: o cliente disse quando preenche a proposta → o loop do Follow Up espera a data (Fabio 29/10).
        (require('./follow-loop.service') as typeof import('./follow-loop.service')).maybeSetFollowPrazo(accountId, leadId, text).catch(() => {});
        const { maybeRecheckOwnerAnswer } = require('./docs-checker.service') as typeof import('./docs-checker.service');
        maybeRecheckOwnerAnswer(accountId, leadId, io).catch(() => {}); // respondeu de quem é o imóvel → reconfere os documentos
      }

      // Foto/print na conversa de venda (ex.: tela do simulador com erro): a IA
      // olha a imagem e responde (Fabio 08/10, Marta). Na fase de documentos
      // quem cuida das fotos é a conferência acima — a IA não entra.
      if (msg.type === 'image') {
        const st = await prisma.lead.findUnique({ where: { id: leadId }, select: { stage: { select: { name: true } }, pipeline: { select: { name: true } } } });
        const fase = `${st?.pipeline?.name || ''} ${st?.stage?.name || ''}`.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
        if (!/document|contrata|conclu|aprovad/.test(fase)) {
          maybeAiAutoReplyCloudApi(accountId, leadId, text || '(imagem)', from, io, departmentId)
            .catch((e) => console.error('[IA] Resposta a imagem falhou:', e?.message));
        }
      }

      // Gatilho automático (Templates → "Disparar automaticamente") e
      // assistente de IA (Inbox → botão de IA na conversa) — só para texto de
      // verdade, não mídia. Template tem prioridade sobre a resposta de IA.
      const textForFlow = text;
      if ((msg.type === 'text' || buttonReplyTitle || voiceTranscript) && text) {
        // Áudio transcrito: o fluxo (IA, gatilhos) recebe o que foi falado.
        const text = voiceTranscript ? `(áudio) ${voiceTranscript}` : textForFlow;
        // "Tenho interesse" no botão do template de boas-vindas → link da
        // proposta manual do produto do card (pedido do Fabio 26/09). Quando
        // manda, nada mais responde essa mensagem (nem a IA).
        // "Não tenho interesse" no botão → Perdido + pergunta o motivo; a
        // resposta seguinte do cliente vira o motivo no card (no-interest.service).
        const noInterest = require('./no-interest.service') as typeof import('./no-interest.service');
        if (msg.type !== 'button') await noInterest.maybeCaptureLostReason(accountId, leadId, text, io).catch((e) => console.error('[Sem interesse] captura do motivo falhou:', e?.message));
        const approvalNotice = require('./approval-notice.service') as typeof import('./approval-notice.service');
        // Respondeu que já tentou o mesmo crédito por outro canal (pergunta do aviso de aprovação, Fabio 29/10): nota + push pra equipe; a IA segue respondendo.
        await approvalNotice.checkOutroCanalAnswer(accountId, leadId, text).catch((e) => console.error('[Aprovação] resposta do outro canal:', e?.message));
        // Resposta ao pedido de CNPJ/admissão da ficha de cadastro (Fabio 30/10): grava na ficha e o cadastro da CAIXA volta pra fila.
        await (require('./ficha-cadastral.service') as typeof import('./ficha-cadastral.service')).capturarCnpjDaResposta(accountId, leadId, text).catch((e: any) => console.error('[Ficha] resposta do CNPJ:', e?.message));
        // Resposta ao feedback do processo concluído (Fabio 14/11): botão Ótima/Boa/Poderia ser melhor → nota + agradecimento com o link do Google; comentário depois → nota + push.
        const feedbackHandled = await (require('./feedback-concluido.service') as typeof import('./feedback-concluido.service')).maybeHandleFeedbackReply(accountId, leadId, text, msg.type === 'button', io).catch((e: any) => { console.error('[Feedback] resposta do cliente:', e?.message); return false; });
        const interestHandled = feedbackHandled || (msg.type === 'button' && (
          // "Sim, tenho interesse" ao "Ainda deseja prosseguir com o crédito?" (Fabio 28/10): liga a IA e confere a documentação; sem nada a dizer, a IA responde.
          await (require('./prosseguir.service') as typeof import('./prosseguir.service')).handleProsseguirYes(accountId, leadId, text, io, () => maybeAiAutoReplyCloudApi(accountId, leadId, text, from, io, departmentId)).catch((e: any) => { console.error('[Prosseguir] Sim:', e?.message); return false; }) ||
          await approvalNotice.maybeSendApprovalOnYes(accountId, leadId, text, io).catch((e) => { console.error('[Aprovação] falhou:', e?.message); return false; }) ||
          await maybeSendProposalLinkOnInterest(accountId, leadId, text, io) ||
          await noInterest.handleNoInterestButton(accountId, leadId, text, io).catch((e) => { console.error('[Sem interesse] falhou:', e?.message); return false; })
        )) ||
          // Financiamento Habitacional (Fabio 27/10): "Seguir com esta" numa proposta do Financiamento e a resposta à pergunta da CAIXA/BRB (botão ou "sim"/"não").
          (await (require('./fh-approval.service') as typeof import('./fh-approval.service')).maybeHandleFhReply(accountId, leadId, text, msg.context?.id, io).catch((e: any) => { console.error('[Financiamento] resposta do cliente:', e?.message); return false; })) ||
          // "Seguir com esta" numa proposta do aviso de aprovação (Fabio 27/10): marca a proposta escolhida e confirma ao cliente.
          (msg.type === 'interactive' && await approvalNotice.maybeHandleChooseButton(accountId, leadId, text, msg.context?.id, io).catch((e) => { console.error('[Aprovação] botão Seguir com esta:', e?.message); return false; })) ||
          // Resposta ao pedido de assinatura da ficha cadastral (template assinatura_ficha_cadastral, Fabio 29/10): manda a ficha da pasta FORMULARIOS + como assinar pelo gov.br.
          (await (require('./ficha-assinatura.service') as typeof import('./ficha-assinatura.service')).maybeSendFichaParaAssinar(accountId, leadId, text, io).catch((e: any) => { console.error('[Ficha p/ assinar]', e?.message); return false; })) ||
          // Recado guardado pra próxima resposta (template abriu a conversa; Fabio 29/10).
          (await (require('./ficha-assinatura.service') as typeof import('./ficha-assinatura.service')).maybeSendMensagemNaResposta(accountId, leadId, io).catch((e: any) => { console.error('[Recado na resposta]', e?.message); return false; }));
        // Proposta do site que chega pelo WhatsApp DEPOIS do e-mail da mesma
        // proposta: o e-mail já levou o card pra Pré-Análise e a automação
        // já mandou o "Recebi sua proposta" — a IA respondia de novo
        // (Alexandre Barutti 27/09: duas confirmações seguidas).
        const formAlreadyAcknowledged = !propostaAdiante && (formAdvanced || await isSiteFormAlreadyAcknowledged(leadId, text));
        if (formAlreadyAcknowledged) console.log(`[Formulário] ${leadId}: proposta pelo WhatsApp já confirmada (chegou antes por e-mail) — sem resposta`);
        if (propostaAdiante) console.log(`[Formulário] ${leadId}: proposta de card adiante da Pré-Análise — o aviso de etapa responde`);
        const alreadyHandled = interestHandled || formAlreadyAcknowledged || propostaAdiante;
        if (!alreadyHandled) {
          const templateDisparou = await maybeAutoReplyCloudApi(accountId, leadId, text, from, io, departmentId);
          if (!templateDisparou) {
            const { maybeMessageReceivedAutomations } = require('./automation.service') as typeof import('./automation.service');
            const automationHandled = await maybeMessageReceivedAutomations(accountId, leadId, text, io);
            if (!automationHandled) {
              await maybeAiAutoReplyCloudApi(accountId, leadId, text, from, io, departmentId);
            }
          }
        } else if (formAlreadyAcknowledged) {
          // Proposta já confirmada ("Recebi sua proposta…"): a IA só confere os
          // números e, se algo não fecha (ex.: saldo devedor = valor do imóvel),
          // pergunta se o preenchimento está correto — Fabio 30/09 (Mayara).
          // Espera a automação da Pré-Análise mandar o "Recebi…" e ligar a IA.
          const reviewText = `[PROPOSTA RECEBIDA]\n${text}`;
          setTimeout(() => {
            maybeAiAutoReplyCloudApi(accountId, leadId, reviewText, from, io, departmentId)
              .catch((e: any) => console.error('[Formulário] Conferência da proposta falhou:', e?.message));
          }, 8000);
        }
      }
    }
  } catch (err) {
    console.error('[WhatsApp] Process incoming error:', err);
  }
}

/** true = a mensagem é o formulário de proposta do site, a MESMA proposta já
 *  chegou por e-mail (últimas 6h) e AINDA NÃO foi respondida pelo WhatsApp —
 *  é a hora de mandar o "Recebi sua proposta" (o e-mail não é respondido). */
async function isSiteFormAckPending(leadId: string, text: string): Promise<boolean> {
  try {
    const { parseProposalForm } = require('./campaign-detection.service') as typeof import('./campaign-detection.service');
    if (!parseProposalForm(text) && !/preenchi a proposta\b[\s\S]*\bno site/i.test(text)) return false;
    const email = await prisma.message.findFirst({
      where: { leadId, direction: 'INBOUND', channel: 'EMAIL', content: { startsWith: '📋 Proposta preenchida no site' }, createdAt: { gte: new Date(Date.now() - 6 * 60 * 60 * 1000) } },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    if (!email) return false;
    const ack = await prisma.message.findFirst({
      where: { leadId, direction: 'OUTBOUND', channel: 'WHATSAPP', createdAt: { gte: email.createdAt } },
      select: { id: true },
    });
    return !ack;
  } catch {
    return false;
  }
}

/** true = a mensagem é o formulário de proposta do site e a MESMA proposta
 *  já chegou por e-mail (últimas 6h) e já foi respondida pelo WhatsApp depois
 *  disso — não precisa de outra resposta. */
async function isSiteFormAlreadyAcknowledged(leadId: string, text: string): Promise<boolean> {
  try {
    const { parseProposalForm } = require('./campaign-detection.service') as typeof import('./campaign-detection.service');
    if (!parseProposalForm(text) && !/preenchi a proposta\b[\s\S]*\bno site/i.test(text)) return false;
    const email = await prisma.message.findFirst({
      where: { leadId, direction: 'INBOUND', channel: 'EMAIL', content: { startsWith: '📋 Proposta preenchida no site' }, createdAt: { gte: new Date(Date.now() - 6 * 60 * 60 * 1000) } },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    if (!email) return false;
    const ack = await prisma.message.findFirst({
      where: { leadId, direction: 'OUTBOUND', channel: 'WHATSAPP', createdAt: { gte: email.createdAt } },
      select: { id: true },
    });
    return !!ack;
  } catch {
    return false;
  }
}

/** Clique em "Tenho interesse" (botão de template) — Fabio 28/09: em vez de
 *  mandar o link da proposta direto, pergunta o que o cliente prefere: tirar
 *  dúvidas, fazer uma nova simulação ou já seguir pra aprovação. A resposta
 *  dele vai pra IA (FORM_FIRST_RULES em ai-auto-reply): dúvida → responde;
 *  simulação → link do simulador do site; aprovação → link da proposta.
 *  Só nos setores com proposta manual (Habitacional / Home Equity) e com o
 *  card ainda antes da pré-análise — fora disso segue o fluxo normal (IA). */
export const INTEREST_OPTIONS_MARK = 'quer fazer uma nova simulação';
/** Botões da pergunta das 3 opções (Fabio 09/10: "muitos clientes com
 *  dificuldade de responder essa pergunta") — título até 20 caracteres. */
export const INTEREST_OPTION_BUTTONS = ['Tirar dúvidas', 'Nova simulação', 'Seguir pra aprovação'];
async function maybeSendProposalLinkOnInterest(accountId: string, leadId: string, text: string, io: any): Promise<boolean> {
  try {
    if (!/^(sim,?\s*)?tenho interesse\b/i.test(text.trim())) return false;
    const lead = await prisma.lead.findFirst({
      where: { id: leadId, accountId },
      select: { name: true, customFields: true, stageId: true, pipelineId: true, stage: { select: { name: true } }, pipeline: { select: { name: true, department: { select: { name: true } } } } },
    });
    // Card já em contratação / concluído / perdidos: não faz sentido.
    if (/contrata|conclu|perdid/i.test(lead?.pipeline?.name || '')) return false;
    const dept = (lead?.pipeline?.department?.name || '').toLowerCase();
    if (!dept.includes('home equity') && !dept.includes('habitacional')) return false;
    const stage = (lead?.stage?.name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    if (/pre-analise|aprovad|aguardando|document|fechad|contrata|venda futura/.test(stage)) return false;
    // Voltou pelo remarketing (Fabio 06/10): o card sai do Remarketing — ou
    // de onde estava quando recebeu a mensagem de remarketing (Lead Sem
    // Retorno etc., Fabio 07/10) — pra Prospecção e a IA volta a responder.
    const { wasInRemarketing } = require('./remarketing.service') as typeof import('./remarketing.service');
    if ((stage.trim() === 'remarketing' || wasInRemarketing(lead?.customFields)) && lead?.pipelineId) {
      const prospec = (await prisma.stage.findMany({ where: { pipelineId: lead.pipelineId }, orderBy: { order: 'asc' }, select: { id: true, name: true } }))
        .find((s) => s.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().startsWith('prospec'));
      const moved = await prisma.lead.update({
        where: { id: leadId },
        data: {
          aiAutoReplyActive: true,
          ...(prospec ? {
            stageId: prospec.id,
            notes: { create: { type: 'STAGE_CHANGE', content: `Estágio: "${lead.stage?.name}" → "${prospec.name}" — por Assistente IA (cliente tocou em "Tenho interesse" no remarketing)` } },
          } : {}),
        },
      });
      io?.to(`account_${accountId}`).emit('lead_moved', { lead: moved });
      logActivity({ accountId, userId: null, userName: 'Assistente IA', action: 'lead_stage_changed', leadId, leadName: lead.name, summary: `cliente voltou pelo remarketing: card${prospec ? ` pra "${prospec.name}"` : ''} e IA religada` });
      console.log(`[Remarketing] ${lead.name}: "Tenho interesse" → ${prospec?.name || '(sem Prospecção)'} + IA ligada`);
    }
    // Clique repetido: já perguntou há pouco — não pergunta de novo.
    const already = await prisma.message.findFirst({
      where: { leadId, direction: 'OUTBOUND', channel: 'WHATSAPP', content: { contains: INTEREST_OPTIONS_MARK }, createdAt: { gte: new Date(Date.now() - 12 * 60 * 60 * 1000) } },
      select: { id: true },
    });
    if (already) return true;
    const cf = (lead?.customFields || {}) as Record<string, unknown>;
    const { callableFirstName } = require('../lib/text') as typeof import('../lib/text');
    const nome = callableFirstName(cf.falando_com, cf.nome_social_1, cf.participante_1, lead?.name) || '';
    const content = `${nome ? `${nome}, você` : 'Você'} tem alguma dúvida de como funciona, ${INTEREST_OPTIONS_MARK} ou já quer seguir pra aprovação do seu crédito?`;
    const { sendOutboundWhatsApp } = require('./message.service') as typeof import('./message.service');
    const sent = await sendOutboundWhatsApp({ accountId, leadId, content, buttons: INTEREST_OPTION_BUTTONS, io });
    if (sent.success) {
      // Quem disse que tem interesse é atendido pela IA dali em diante
      // (Fabio 08/10) — a resposta dele pra essa pergunta não pode ficar sem retorno.
      await prisma.lead.update({ where: { id: leadId }, data: { aiAutoReplyActive: true } }).catch(() => {});
      console.log(`[WhatsApp] "Tenho interesse" → pergunta dúvidas/simulação/aprovação pro lead ${leadId}`);
    }
    return sent.success;
  } catch (err) {
    console.error('[WhatsApp] Erro ao responder "Tenho interesse":', err);
    return false;
  }
}

/** Verifica se algum template com gatilho automático ativo bate com o início
 *  da mensagem recebida e, se achar, envia o corpo dele como resposta pela
 *  API Oficial. Implementado aqui (não em message.service) de propósito, pra
 *  não criar import circular. Retorna true se disparou. */
async function maybeAutoReplyCloudApi(accountId: string, leadId: string, incomingText: string, phone: string, io: any, departmentId?: string | null): Promise<boolean> {
  try {
    const norm = incomingText.trim().toLowerCase();
    if (!norm) return false;
    // Só considera gatilhos do MESMO setor do número que recebeu (ou
    // "compartilhados", sem setor) — evita um gatilho de Consórcio disparar
    // numa conversa de Financiamento, por exemplo.
    const templates = await prisma.messageTemplate.findMany({
      where: {
        accountId,
        triggerActive: true,
        ...(departmentId ? { OR: [{ departmentId }, { departmentId: null }] } : {}),
      },
    });
    const match = templates.find((t: any) => t.triggerText && norm.startsWith(String(t.triggerText).trim().toLowerCase()));
    if (!match) return false;

    const alreadySent = await prisma.message.findFirst({ where: { leadId, direction: 'OUTBOUND', content: match.body } });
    if (alreadySent) return false;

    const result = await sendWhatsAppMessage(phone, match.body, accountId, departmentId);
    if (!result.success) {
      console.error(`[WhatsApp] Gatilho automático "${match.name}" falhou ao enviar:`, result.error);
      return false;
    }
    const sent = await prisma.message.create({
      data: { content: match.body, direction: 'OUTBOUND', channel: 'WHATSAPP', leadId, read: true, externalId: result.externalId, status: 'SENT' },
    });
    if (io) io.to(`lead:${leadId}`).emit('new_message', sent);
    console.log(`[WhatsApp] Gatilho automático "${match.name}" disparado para lead ${leadId}`);
    return true;
  } catch (err) {
    console.error('[WhatsApp] Erro no gatilho automático:', err);
    return false;
  }
}

/** Assistente de IA respondendo o cliente sozinho (Inbox → botão de IA na
 *  conversa, Lead.aiAutoReplyActive) — só entra se o gatilho de template
 *  acima não disparou pra essa mensagem. Toda resposta enviada vira uma
 *  Note no card, pra equipe acompanhar/poder desligar se algo sair errado. */
// A IA espera 10s antes de responder, mostrando "digitando..." pro cliente
// como uma pessoa de verdade (pedido do usuário 2026-09-25). Se o cliente
// mandar outra mensagem nesse meio-tempo, só a última responde — e responde
// a rajada inteira de uma vez (quem manda "Oi" / "tudo bem?" / "queria
// saber..." em 3 mensagens recebia 3 respostas).
// 6s (Fabio 28/09 — era 4s). 10s (Fabio 16/10: "a IA do CRM deve atrasar algo de 10s pra falar com o cliente, ela tá respondendo muito rápido") — mais a geração da resposta.
const AI_REPLY_DELAY_MS = 10_000;

/** "digitando..." no WhatsApp do cliente (também marca a mensagem como
 *  lida). Some sozinho em até 25s ou quando a resposta é enviada. */
async function sendTypingIndicator(accountId: string, departmentId: string | null | undefined, wamid: string): Promise<void> {
  const config = await getWhatsAppConfig(accountId, departmentId);
  if (!config?.accessToken || !config.phoneNumberId) return;
  const res = await fetch(`https://graph.facebook.com/v20.0/${config.phoneNumberId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', status: 'read', message_id: wamid, typing_indicator: { type: 'text' } }),
  });
  if (!res.ok) console.warn('[WhatsApp] "digitando..." não foi aceito pela Meta:', res.status, (await res.text()).slice(0, 200));
}

/** Foto/print que chega SEM texto e sem contexto (a última mensagem nossa não pediu arquivo/imagem): a IA espera o cliente perguntar (Fabio 15/10, Mauricio: respondeu "essa foto é só do formulário em branco…" antes da pergunta dele).
 *  Quando o texto do cliente chegar, a rajada inclui a imagem e a resposta sai com tudo. */
async function imageWithoutContext(leadId: string): Promise<boolean> {
  const lastOut = await prisma.message.findFirst({ where: { leadId, direction: 'OUTBOUND' }, orderBy: { createdAt: 'desc' }, select: { createdAt: true, content: true } });
  const burst = await prisma.message.findMany({
    where: { leadId, direction: 'INBOUND', ...(lastOut ? { createdAt: { gt: lastOut.createdAt } } : {}) },
    orderBy: { createdAt: 'desc' }, take: 5, select: { content: true, attachments: { select: { mimeType: true } } },
  });
  // Card em "Aguardando Documentação": arquivo sem texto (foto OU PDF) é documento chegando — a IA não responde arquivo a arquivo; a conferência vem 10 min depois do último (docs-checker).
  const docsStage = await prisma.lead.findUnique({ where: { id: leadId }, select: { stage: { select: { name: true } } } });
  const naFaseDeDocs = /aguardando documenta/i.test((docsStage?.stage?.name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
  const soArquivos = burst.length > 0 && burst.every((m) => m.attachments.some((a) => !/^(audio|video)\//.test(a.mimeType)) && /^📎/.test(m.content || ''));
  if (naFaseDeDocs && soArquivos) return true;
  if (!burst.length || !burst.every((m) => m.attachments.some((a) => /^image\//.test(a.mimeType)) && /^📎/.test(m.content || ''))) return false;
  const pediu = !!lastOut && Date.now() - lastOut.createdAt.getTime() < 30 * 60_000 && /(mand|envi|encaminh|anex|print|captura|foto|imagem|document|arquivo)/i.test(lastOut.content || '');
  return !pediu;
}

// Pergunta/pedido do cliente (não é "ok", nem só arquivo): ficar mudo aqui deixa o cliente esperando.
const PERGUNTA_RX = /\?|\b(e|é) poss[ií]vel|\bd[aá] (pra|para)\b|\bconsegu|\bpode(m|ria)?\b|\bqual|\bquais|\bquanto|\bcomo\b|\bquando\b|\bonde\b|\bpor ?qu[eê]|\btentar\b|\bgostaria|\bquero\b|\bpreciso\b/i;

/** A IA escolheu não responder e não levou nada pra equipe (Fabio 30/10, Kelli: perguntou se dava pra tentar o Inter e ficou sem resposta, sem rastro nenhum).
 *  Mensagem com pergunta/pedido → nota no card + push "responda à mão". Sempre deixa log. */
/** A IA ficou quieta de propósito e o caso é do colaborador do card (pushColaborador — Fabio 11/11, cliente que simulou no site com valor/parcela maior que a
 *  aprovação da CAIXA): anotação + push só pro responsável. Nada vai ao cliente. */
async function avisarColaboradorDaIa(accountId: string, leadId: string, motivo: string, textoCliente: string): Promise<void> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { name: true, userId: true } });
  if (!lead) return;
  const fala = (textoCliente || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `🔕 A IA NÃO respondeu o cliente (regra do Fabio 11/11) e avisou o colaborador: ${motivo}${fala ? `\nMensagem do cliente: “${fala}”` : ''}` } }).catch(() => {});
  logActivity({ accountId, userId: null, userName: 'Assistente IA', action: 'ai_handoff', leadId, leadName: lead.name, summary: `avisou o colaborador sem responder o cliente — ${motivo.slice(0, 120)}` });
  const { sendPushToAccount } = require('./push.service') as typeof import('./push.service');
  await sendPushToAccount(accountId, { title: `🔔 ${lead.name}: falar com o cliente`, body: motivo.slice(0, 140), leadId }, lead.userId ? [lead.userId] : undefined).catch(() => {});
}

async function avisaSilencioDaIa(accountId: string, leadId: string, texto: string, semAcao: boolean): Promise<void> {
  const t = (texto || '').trim();
  console.log(`[IA] ${leadId}: noReply sem askTeam${semAcao ? '' : ' (com ação)'} — "${t.replace(/\s+/g, ' ').slice(0, 80)}"`);
  if (!semAcao || !t || !PERGUNTA_RX.test(t)) return;
  const { isAcknowledgmentOnly } = require('./ai-auto-reply.service') as typeof import('./ai-auto-reply.service');
  if (isAcknowledgmentOnly(t) || t.split('\n').every((l) => !l.trim() || /^📎|^\(imagem\)$/.test(l.trim()))) return;
  // A mesma dúvida já está no balão (regra do prompt: aí ela fica quieta de propósito).
  const aberta = await prisma.aiTeamQuestion.findFirst({ where: { leadId, status: 'OPEN' }, select: { id: true } });
  if (aberta) return;
  await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `⚠️ A IA não respondeu a última mensagem do cliente e não levou a dúvida pra equipe. Responda à mão.\nCliente: "${t.replace(/\s+/g, ' ').slice(0, 300)}"` } });
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { name: true } });
  (require('./push.service') as typeof import('./push.service')).sendPushToAccount(accountId, {
    title: 'IA não respondeu o cliente',
    body: `${lead?.name || 'Cliente'}: "${t.replace(/\s+/g, ' ').slice(0, 90)}" — responda à mão.`,
    leadId,
  }).catch(() => {});
}

/** IA LIGADA NO CARD (Fabio 05/11: "sempre que eu ativar a IA no card do cliente, a IA leia toda a conversa e saiba o que fazer… não só nessa etapa, mas também em
 *  outras"). Roda quando a IA passa de desligada pra ligada — botão "Ativar IA", card entrando em Aguardando Documentação, ação "Ativar IA" das automações, "Retomar"
 *  do STOP. Em ordem:
 *  1. Fluxos que ficaram "com a equipe" só porque a IA estava desligada voltam a andar sozinhos (ia-pendencias.destravarFluxosIa — renda do casal, ocorrências,
 *     quitação, transferência, laudo).
 *  2. Fase de documentos: a conferência roda e diz o que ainda NÃO foi dito (problemas, o que falta, dono do imóvel — só ficam "ditos" quando saem).
 *  3. Financiamento com banco escolhido sem simulação/documentos/passos → manda agora.
 *  4. O cliente falou por último e ninguém respondeu → a IA responde lendo a conversa inteira (com as ações).
 *  5. Pendências guardadas enquanto ela estava desligada (avisos, perguntas, repasses — guardarPendenciaIa) → a IA lê a conversa inteira + a lista e manda UMA
 *     mensagem retomando só o que ainda falta (o que a equipe já tratou fica de fora).
 *  Janela de 24 h fechada: nada sai — nota pra equipe e as pendências ficam pra próxima vez. */
export async function retomarComIa(accountId: string, leadId: string, io: any): Promise<void> {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { name: true, aiAutoReplyActive: true, customFields: true, contact: { select: { phone: true, whatsappPhone: true } }, pipeline: { select: { departmentId: true } }, stage: { select: { name: true } } } });
  const cf = (lead?.customFields || {}) as Record<string, any>;
  if (!lead?.aiAutoReplyActive || cf._autoPaused) return;
  const P = require('./ia-pendencias.service') as typeof import('./ia-pendencias.service');
  const nota = (content: string) => prisma.note.create({ data: { leadId, type: 'COMMENT', content } }).catch(() => {});
  const destravados = await P.destravarFluxosIa(leadId).catch(() => [] as string[]);
  const pend = await P.lerPendenciasIa(leadId);
  const ultimaIn = await prisma.message.findFirst({ where: { leadId, direction: 'INBOUND', channel: 'WHATSAPP', deleted: false }, orderBy: { createdAt: 'desc' }, select: { content: true, createdAt: true } });
  if (!ultimaIn) return;
  const ultimaOut = await prisma.message.findFirst({ where: { leadId, direction: 'OUTBOUND', channel: 'WHATSAPP', deleted: false }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } });
  const pendentes = await prisma.message.findMany({ where: { leadId, direction: 'INBOUND', channel: 'WHATSAPP', deleted: false, ...(ultimaOut ? { createdAt: { gt: ultimaOut.createdAt } } : {}) }, select: { content: true, attachments: { select: { id: true } } } });
  if (Date.now() - ultimaIn.createdAt.getTime() >= 23 * 3_600_000) {
    if (pendentes.length || Object.keys(pend).length) await nota(`🤖 IA ligada, mas a janela de 24 h do WhatsApp já fechou — a IA não consegue falar com o cliente agora. Mande um template pra reabrir a conversa.${Object.keys(pend).length ? ` Ficou pendente: ${Object.values(pend).map((p) => p.o).join(' | ').slice(0, 600)}` : ''}`);
    return;
  }
  const inicio = new Date();
  const falouAlgo = async () => (await prisma.message.count({ where: { leadId, direction: 'OUTBOUND', createdAt: { gte: inicio } } })) > 0;
  const fase = (lead.stage?.name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  // 2) documentos
  const D = require('./docs-checker.service') as typeof import('./docs-checker.service');
  if (D.etapaConfere(lead.stage?.name || '', cf)) await D.checkDocsComplete(accountId, leadId, io).catch((e: any) => console.error('[IA ligada] documentos:', e?.message));
  // 3) banco do FH escolhido sem o pacote
  await (require('./fh-approval.service') as typeof import('./fh-approval.service')).retomarEscolhaFh(accountId, leadId, io).catch((e: any) => console.error('[IA ligada] FH:', e?.message));
  // Regras da retomada (Fabio 14/11: "sempre que a IA estiver desligada e eu a ligar, ela precisa ler a conversa inteira do cliente, analisar e, se necessário, encaminhar
  // msg com base nas últimas conversas, sem solicitar algo que o cliente já mandou ou mandar algo que já havia mandado"). Valem pra resposta ao cliente que ficou esperando
  // e pra análise quando ele não escreveu. Antes, a IA religada respondia a última mensagem como se fosse nova (Nalia: o "Seguir com esta" de 13/11, já tratado pela equipe).
  const REGRAS_RETOMADA = `- Leia a conversa INTEIRA (WhatsApp, e-mails e o que a equipe disse) e o contexto do card antes de decidir. Responda com base nas ÚLTIMAS conversas: o que a equipe (ou o CRM) já disse, resolveu ou encaminhou depois, IGNORE.
- NUNCA peça documento ou informação que o cliente JÁ MANDOU (veja a conversa e a linha DOCUMENTOS do contexto), nem cobre de novo o que já foi pedido e segue em aberto — a não ser que ele pergunte.
- NUNCA repita o que JÁ FOI MANDADO: resumo/aviso de aprovação, simulação, lista de documentos, PIX, links, explicações e perguntas que já estão na conversa.
- Não diga que a IA estava desligada nem que é mensagem automática. Uma mensagem curta e natural, só com o que ainda falta.`;
  const quando = (d: string | Date) => new Date(d).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  // 4) o cliente falou por último
  const soDocsParaProposta = pendentes.length > 0 && pendentes.every((m) => m.attachments.length) && /prospec|follow|sem retorno/.test(fase); // a proposta pelos documentos pergunta o que falta
  if (pendentes.length && !soDocsParaProposta && !(await falouAlgo())) {
    const phone = [lead.contact?.whatsappPhone, lead.contact?.phone].map((x) => (x || '').trim()).find((x) => x && !x.includes('@'));
    const retomada = `RETOMADA (a equipe acabou de LIGAR a IA deste card; ela estava desligada): o cliente escreveu pelo WhatsApp enquanto ela estava desligada (a última mensagem dele é de ${quando(ultimaIn.createdAt)}) e ninguém respondeu por ali. Responda SÓ se ainda for necessário:\n${REGRAS_RETOMADA}\n- Se a mensagem dele já foi atendida (pela equipe, por e-mail, pelo CRM) ou não pede resposta agora, "noReply": true.`;
    if (phone) await maybeAiAutoReplyCloudApi(accountId, leadId, ultimaIn.content || '(mensagem)', phone, io, lead.pipeline?.departmentId, retomada);
  }
  // 5) análise da conversa: as pendências de quando ela estava desligada e, sem cliente esperando, se ainda há algo necessário a dizer (o normal é nada)
  if (Object.keys(pend).length || (!pendentes.length && !(await falouAlgo()))) {
    const lista = Object.values(pend).sort((a, b) => a.em.localeCompare(b.em)).map((p) => `• ${p.o} (desde ${quando(p.em)})`).join('\n');
    const aviso = `[AVISO DO CRM — a IA deste card acabou de ser religada; o cliente NÃO escreveu nada agora]${lista ? ` Enquanto a IA estava desligada, estas coisas ficaram por dizer ao cliente:\n${lista}` : ' Nada ficou registrado como pendente.'}\nAnalise a conversa e diga se ainda é NECESSÁRIO mandar algo agora.`;
    const retomada = `RETOMADA (a equipe acabou de LIGAR a IA deste card; ela estava desligada; o cliente não escreveu agora). As ações do JSON não serão aplicadas.\n${REGRAS_RETOMADA}\n- A última palavra da conversa foi nossa${lista ? ', mas há pendências listadas na mensagem' : ''}: só escreva se ${lista ? 'sobrar alguma pendência que a conversa ainda não tratou' : 'a conversa mostrar algo que o cliente está esperando de nós e que a equipe ainda não disse'}. Na dúvida, não escreva.\n- Se não for necessário mandar nada, a "reply" é exatamente NADA.`;
    const r = await generateAiAutoReply(accountId, leadId, aviso, [], { sugestao: true, retomada }).catch(() => null);
    const texto = String(r?.reply || '').trim();
    if (!lista && (!texto || /^nada[.!]?$/i.test(texto))) { /* sem pendência e nada a dizer: segue quieta */ }
    else if (texto && !/^nada[.!]?$/i.test(texto)) {
      const { sendOutboundWhatsApp } = require('./message.service') as typeof import('./message.service');
      const env = await sendOutboundWhatsApp({ accountId, leadId, content: texto, io, ...paramsCitacao(r?.citar) });
      await nota(env.success ? `🤖 IA ligada: retomou o que tinha ficado parado — "${texto}"` : `🤖 IA ligada: a mensagem retomando as pendências não saiu (${(env as any).error || 'erro'}). Pendências: ${lista}`);
      if (!env.success) return; // ficam pra próxima vez
    } else await nota(`🤖 IA ligada: as pendências de quando ela estava desligada já tinham sido tratadas na conversa — nada a dizer.\n${lista}`);
    if (lista) await P.limparPendenciasIa(leadId);
  }
  if (destravados.length) await nota(`🤖 IA ligada: voltaram a andar sozinhos ${destravados.map((k) => ({ _rendaCasal: 'a pergunta da renda do casal', _ocorrencias: 'a orientação das ocorrências no nome', _quitacaoAverbar: 'o pedido de averbar a quitação', _transferenciaAsk: 'o pedido de transferir o imóvel', _laudoAsk: 'as perguntas do laudo' } as Record<string, string>)[k] || k).join(', ')}.`);
}

// Resposta da IA cortada no meio por reinício do servidor (Fabio 08/11, Deyvede: o deploy das 13:24 parou o servidor enquanto a IA esperava a leitura dos bancos e o cliente
// ficou sem resposta). Cada resposta em andamento deixa a marca `_iaRespondendo` no card (só essa chave, por SQL); quem termina tira a SUA marca. Marca de antes de o
// servidor subir = resposta interrompida → `retomarRespostasInterrompidas` responde de novo, se o cliente ainda for o último a falar.
const SERVER_BOOT_AT = Date.now();
async function maybeAiAutoReplyCloudApi(accountId: string, leadId: string, incomingText: string, phone: string, io: any, departmentId?: string | null, retomada?: string): Promise<void> {
  const marca = new Date().toISOString();
  await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = jsonb_set(COALESCE("customFields", '{}'::jsonb), '{_iaRespondendo}', to_jsonb(${marca}::text), true) WHERE id = ${leadId}`.catch(() => {});
  try {
    await respostaIaCloudApi(accountId, leadId, incomingText, phone, io, departmentId, retomada);
  } finally {
    await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = "customFields" - '_iaRespondendo' WHERE id = ${leadId} AND "customFields"->>'_iaRespondendo' = ${marca}`.catch(() => {});
  }
}

/** Ao subir o servidor: respostas da IA que o reinício cortou (marca `_iaRespondendo` de antes do boot, até 30 min). Só responde se a última mensagem da conversa ainda
 *  for do cliente — a resposta pode ter saído antes de o servidor cair. Tira a marca antes (atômico), então roda uma vez só por card. */
export async function retomarRespostasInterrompidas(io: any): Promise<void> {
  const boot = new Date(SERVER_BOOT_AT).toISOString();
  const desde = new Date(SERVER_BOOT_AT - 30 * 60_000).toISOString();
  const leads = await prisma.$queryRaw<{ id: string; accountId: string }[]>`SELECT id, "accountId" FROM "Lead" WHERE "customFields"->>'_iaRespondendo' < ${boot} AND "customFields"->>'_iaRespondendo' > ${desde}`;
  for (const l of leads) {
    const pegou = await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = "customFields" - '_iaRespondendo' WHERE id = ${l.id} AND "customFields"->>'_iaRespondendo' < ${boot}`;
    if (!pegou) continue;
    const lead = await prisma.lead.findUnique({ where: { id: l.id }, select: { aiAutoReplyActive: true, isGroup: true, contact: { select: { phone: true, whatsappPhone: true } }, pipeline: { select: { departmentId: true } } } });
    if (!lead?.aiAutoReplyActive || lead.isGroup) continue;
    const ultima = await prisma.message.findFirst({ where: { leadId: l.id, channel: 'WHATSAPP', deleted: false, callWaCallId: null }, orderBy: { createdAt: 'desc' }, select: { direction: true, content: true } });
    if (ultima?.direction !== 'INBOUND') continue;
    const phone = [lead.contact?.whatsappPhone, lead.contact?.phone].map((x) => (x || '').trim()).find((x) => x && !x.includes('@'));
    if (!phone) continue;
    console.log(`[IA] ${l.id}: resposta cortada pelo reinício do servidor — respondendo de novo`);
    await maybeAiAutoReplyCloudApi(l.accountId, l.id, ultima.content || '(mensagem)', phone, io, lead.pipeline?.departmentId).catch((e: any) => console.error('[IA] retomada após reinício:', e?.message));
  }
}

/** A IA responde agora o que o cliente mandou e ficou sem resposta (ex.: ela calou esperando a conferência de documentos, que terminou sem falar — Fabio 13/11, Vicente).
 *  Só com a IA ligada e o cliente como o último a falar no WhatsApp; a resposta junta todas as mensagens dele que ficaram paradas (como uma resposta normal). */
export async function responderClienteSeUltimo(accountId: string, leadId: string, io: any, motivo: string): Promise<void> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { aiAutoReplyActive: true, isGroup: true, customFields: true, contact: { select: { phone: true, whatsappPhone: true } }, pipeline: { select: { departmentId: true } } } });
  if (!lead?.aiAutoReplyActive || lead.isGroup || (lead.customFields as any)?._autoPaused) return;
  const ultima = await prisma.message.findFirst({ where: { leadId, channel: 'WHATSAPP', deleted: false, callWaCallId: null }, orderBy: { createdAt: 'desc' }, select: { direction: true, content: true } });
  if (ultima?.direction !== 'INBOUND') return; // alguém já respondeu
  const phone = [lead.contact?.whatsappPhone, lead.contact?.phone].map((x) => (x || '').trim()).find((x) => x && !x.includes('@'));
  if (!phone) return;
  console.log(`[IA] ${leadId}: respondendo o que ficou parado — ${motivo}`);
  await maybeAiAutoReplyCloudApi(accountId, leadId, ultima.content || '(mensagem)', phone, io, lead.pipeline?.departmentId);
}

/** A cada 2 min: resposta da IA que não saiu porque a API da Anthropic estava fora/sobrecarregada (marca `_iaFalhaApi`, Fabio 13/11, Marcos) ou porque o ENVIO pela
 *  Meta falhou (origem 'whatsapp', Fabio 13/11, Cleci: ECONNRESET). Tenta de novo a cada 3 min enquanto o cliente for o último a falar e a IA estiver ligada; depois
 *  de 30 min sem conseguir, para e avisa a equipe (nota + push) pra responder à mão. */
const FALHA_API_MAX_MS = 30 * 60_000;
export async function retomarRespostasSemApi(io: any): Promise<void> {
  const agora = new Date().toISOString();
  const leads = await prisma.$queryRaw<{ id: string; accountId: string; desde: string | null; origem: string | null }[]>`
    SELECT id, "accountId", "customFields"->'_iaFalhaApi'->>'desde' AS desde, "customFields"->'_iaFalhaApi'->>'origem' AS origem FROM "Lead"
    WHERE jsonb_exists(COALESCE("customFields", '{}'::jsonb), '_iaFalhaApi') AND COALESCE("customFields"->'_iaFalhaApi'->>'tentarEm', '') <= ${agora} LIMIT 20`;
  for (const l of leads) {
    // Pega a vez: empurra a próxima tentativa (dois servidores no ar durante um deploy não respondem em dobro).
    const proxima = new Date(Date.now() + 3 * 60_000).toISOString();
    const pegou = await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = jsonb_set("customFields", '{_iaFalhaApi,tentarEm}', to_jsonb(${proxima}::text), true)
      WHERE id = ${l.id} AND jsonb_exists(COALESCE("customFields", '{}'::jsonb), '_iaFalhaApi') AND COALESCE("customFields"->'_iaFalhaApi'->>'tentarEm', '') <= ${agora}`;
    if (!pegou) continue;
    const tira = () => prisma.$executeRaw`UPDATE "Lead" SET "customFields" = "customFields" - '_iaFalhaApi' WHERE id = ${l.id}`.catch(() => {});
    const lead = await prisma.lead.findUnique({ where: { id: l.id }, select: { name: true, userId: true, aiAutoReplyActive: true, isGroup: true, customFields: true, contact: { select: { phone: true, whatsappPhone: true } }, pipeline: { select: { departmentId: true } } } });
    if (!lead?.aiAutoReplyActive || lead.isGroup || (lead.customFields as any)?._autoPaused) { await tira(); continue; } // IA desligada: a equipe cuida
    const ultima = await prisma.message.findFirst({ where: { leadId: l.id, channel: 'WHATSAPP', deleted: false, callWaCallId: null }, orderBy: { createdAt: 'desc' }, select: { direction: true, content: true, createdAt: true } });
    if (ultima?.direction !== 'INBOUND') { await tira(); continue; } // alguém já respondeu
    const desde = Date.parse(l.desde || '') || Date.now();
    const peloWhatsApp = l.origem === 'whatsapp';
    if (Date.now() - desde > FALHA_API_MAX_MS) {
      await tira();
      const hora = new Date(desde).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' });
      const causa = peloWhatsApp ? `o envio pelo WhatsApp (API da Meta) está falhando desde ${hora}` : `a API da IA (Anthropic) está fora do ar ou sobrecarregada desde ${hora}`;
      await prisma.note.create({ data: { leadId: l.id, type: 'COMMENT', content: `⚠️ A IA não conseguiu responder o cliente: ${causa}. Tentei de novo por 30 min — responda o cliente à mão.` } }).catch(() => {});
      const { sendPushToAccount } = require('./push.service') as typeof import('./push.service');
      sendPushToAccount(l.accountId, { title: `⚠️ ${lead.name}: IA sem resposta`, body: `${peloWhatsApp ? 'O envio pelo WhatsApp' : 'A API da IA'} está falhando desde ${hora} — responda o cliente à mão.`, leadId: l.id }, lead.userId ? [lead.userId] : undefined).catch(() => {});
      continue;
    }
    const phone = [lead.contact?.whatsappPhone, lead.contact?.phone].map((x) => (x || '').trim()).find((x) => x && !x.includes('@'));
    if (!phone) { await tira(); continue; }
    console.log(`[IA] ${l.id}: resposta que ${peloWhatsApp ? 'não saiu pelo WhatsApp' : 'a API da Anthropic recusou'} — tentando de novo`);
    await maybeAiAutoReplyCloudApi(l.accountId, l.id, ultima.content || '(mensagem)', phone, io, lead.pipeline?.departmentId).catch((e: any) => console.error('[IA] retomada sem API:', e?.message));
    // A API não falhou de novo (a marca não ganhou nova tentativa) mas a IA nem chegou a chamá-la (ex.: imagem sem contexto, ela espera o cliente): não insiste.
    await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = "customFields" - '_iaFalhaApi' WHERE id = ${l.id} AND "customFields"->'_iaFalhaApi'->>'tentarEm' = ${proxima}`.catch(() => {});
  }
}

async function respostaIaCloudApi(accountId: string, leadId: string, incomingText: string, phone: string, io: any, departmentId?: string | null, retomada?: string): Promise<void> {
  try {
    const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { aiAutoReplyActive: true, customFields: true } });
    if (!lead?.aiAutoReplyActive || (lead.customFields as any)?._autoPaused) return; // Stop total do cliente: a IA não responde
    if (await imageWithoutContext(leadId)) { console.log(`[IA] ${leadId}: imagem sem texto nem contexto — espera o cliente perguntar`); return; }

    const latestInbound = () => prisma.message.findFirst({
      where: { leadId, direction: 'INBOUND' }, orderBy: { createdAt: 'desc' }, select: { id: true, externalId: true, createdAt: true },
    });
    const mine = await latestInbound();
    // Confirmação solta ("ok", "beleza") normalmente não tem resposta — sem
    // "digitando..." aí, senão parece que alguém começou a responder e desistiu.
    const { isAcknowledgmentOnly } = require('./ai-auto-reply.service') as typeof import('./ai-auto-reply.service');
    if (mine?.externalId && !isAcknowledgmentOnly(incomingText)) {
      sendTypingIndicator(accountId, departmentId, mine.externalId).catch(() => {});
    }
    await new Promise((r) => setTimeout(r, AI_REPLY_DELAY_MS));
    const latest = await latestInbound();
    if (mine && latest && latest.id !== mine.id) return; // chegou outra mensagem: a resposta sai por ela

    const lastOut = await prisma.message.findFirst({
      where: { leadId, direction: 'OUTBOUND' }, orderBy: { createdAt: 'desc' }, select: { createdAt: true },
    });
    const burst = await prisma.message.findMany({
      where: { leadId, direction: 'INBOUND', ...(lastOut ? { createdAt: { gt: lastOut.createdAt } } : {}) },
      orderBy: { createdAt: 'desc' }, take: 5,
      select: { content: true, attachments: { select: { id: true, driveFileId: true, data: true, mimeType: true } } },
    });
    const { voiceNoteForAi } = require('./speech-to-text.service') as typeof import('./speech-to-text.service');
    // Foto/print sem legenda chega como "📎 foto-123.jpg": pra IA vira "(imagem)".
    const asText = (m: (typeof burst)[number]) => m.attachments.some((a) => /^image\//.test(a.mimeType)) && /^📎/.test(m.content || '') ? '(imagem)' : voiceNoteForAi(m.content || '');
    const textToAnswer = burst.length > 1 ? [...burst].reverse().map(asText).filter(Boolean).join('\n') : (burst[0] ? asText(burst[0]) : incomingText) || incomingText;
    // As imagens da rajada vão junto pra IA ver (até 3, as mais recentes).
    const { imageSourceForVision } = require('./received-docs.service') as typeof import('./received-docs.service');
    const images = (await Promise.all(
      burst.flatMap((m) => m.attachments).filter((a) => /^image\//.test(a.mimeType)).slice(0, 3).map((a) => imageSourceForVision(accountId, a)),
    )).filter((x): x is NonNullable<typeof x> => !!x).reverse();

    // Ainda ligada? (alguém pode ter desligado a IA nesses 2s)
    const still = await prisma.lead.findUnique({ where: { id: leadId }, select: { aiAutoReplyActive: true, customFields: true } });
    if (!still?.aiAutoReplyActive || (still.customFields as any)?._autoPaused) return;

    // "Já enviei os documentos" (botão do lembrete ou texto): a IA LÊ os documentos agora e pede o que falta/está errado — nunca responde só "recebi, tô conferindo" (Fabio 16/10, Celestino:
    // clicou no botão e só tinha a frente da CNH).
    try {
      const { isDocsSentClaim, checkDocsComplete } = require('./docs-checker.service') as typeof import('./docs-checker.service');
      if (isDocsSentClaim(incomingText) || isDocsSentClaim(textToAnswer)) {
        const stg = await prisma.lead.findUnique({ where: { id: leadId }, select: { stage: { select: { name: true } } } });
        if (/aguardando document/i.test((stg?.stage?.name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, ''))) {
          const falou = await checkDocsComplete(accountId, leadId, io, { force: true }).catch(() => false);
          if (falou) return; // a conferência já respondeu (o que falta / problema / documentação completa)
        }
      }
    } catch (e: any) { console.error('[IA] conferência por "já enviei" falhou:', e?.message); }
    const genResult = await generateAiAutoReply(accountId, leadId, textToAnswer, images, retomada ? { retomada } : {});
    if (!genResult) return;
    // Chegou outra mensagem enquanto a resposta era gerada (leva alguns
    // segundos): descarta esta — a da mensagem nova responde tudo, com o
    // histórico inteiro (Marta 08/10: 3 mensagens seguidas, 3 respostas
    // repetindo a mesma coisa).
    const newest = await latestInbound();
    if (mine && newest && newest.id !== mine.id) return;
    // IA desligada ou a EQUIPE respondeu enquanto a resposta era gerada (Fabio 05/11, Diego: ele desligou a IA, mandou a mensagem dele e 4 s depois saiu a da IA): descarta.
    const aindaLigada = await prisma.lead.findUnique({ where: { id: leadId }, select: { aiAutoReplyActive: true, customFields: true } });
    if (!aindaLigada?.aiAutoReplyActive || (aindaLigada.customFields as any)?._autoPaused) { console.log(`[IA] ${leadId}: IA desligada durante a geração — resposta descartada`); return; }
    if (mine && (await prisma.message.findFirst({ where: { leadId, direction: 'OUTBOUND', sentByUserId: { not: null }, createdAt: { gt: mine.createdAt } }, select: { id: true } }))) { console.log(`[IA] ${leadId}: a equipe respondeu durante a geração — resposta descartada`); return; }
    // Mensagem GUARDADA (reply-pending) saiu por causa desta mesma resposta do cliente (Fabio 14/11, Liene: template → a confirmação do endereço sai na resposta): ela é a resposta — a IA não fala por cima.
    { const saiu = (aindaLigada.customFields as any)?._replyPendingSaiuAt; if (mine && saiu && Date.parse(saiu) >= mine.createdAt.getTime()) { console.log(`[IA] ${leadId}: a mensagem guardada saiu nesta resposta do cliente — resposta da IA descartada`); return; } }
    const { reply, handoff, moveToStage, markLost, stopFollowUp, moveReason, resumeOn, extractedFields, runAnalysis, sendSimulation, sendApproval, simulate, chooseBank, caixaPedido, caixaRota, caixaConcorrente, certidaoPorEndereco, imovelSemRegistro } = genResult;
    // Banco que a IA marcou pra rodar + rede de segurança (Fabio 26/10): banco citado como "em análise" no texto que vai ao cliente também roda (só os que nunca rodaram — requestBankRunForAi confere).
    const { bancosEmAnaliseNoTexto } = require('./credit-analysis.service') as typeof import('./credit-analysis.service');
    const runBanks = Array.from(new Set([...(genResult.runBanks || []), ...(genResult.noReply ? [] : bancosEmAnaliseNoTexto(reply))]));
    // Cliente em outro correspondente disse "sim" (Fabio 18/11, Lucas): a extensão clica "Enviar Token" e a CAIXA manda o código por SMS.
    if (genResult.caixaToken) {
      const { pedirDesbloqueio } = require('./caixa-desbloqueio.service') as typeof import('./caixa-desbloqueio.service');
      const e = await pedirDesbloqueio(accountId, leadId, 'IA (o cliente concordou em seguir com a gente)', { modo: 'enviar', seNaoEnviado: true }).catch((x) => x?.message || 'erro');
      if (e) console.log(`[IA] ${leadId}: caixaToken não pedido — ${e}`);
    }

    if (genResult.noReply) {
      if (moveToStage || resumeOn || markLost || stopFollowUp || runAnalysis || runBanks.length || (sendSimulation && sendSimulation.length) || sendApproval || simulate || chooseBank || caixaPedido || caixaRota || certidaoPorEndereco || imovelSemRegistro || (extractedFields && Object.keys(extractedFields).length)) {
        await applyAiExtractedActions(accountId, leadId, { moveToStage, moveReason, resumeOn, markLost, stopFollowUp, extractedFields, runAnalysis, runBanks, sendSimulation, sendApproval, simulate, chooseBank, caixaPedido, caixaRota, caixaConcorrente, certidaoPorEndereco, imovelSemRegistro }, io);
      }
      // CAIXA aprovada pelo simulador do site e o cliente diz que simulou no site com valor/parcela maior (Fabio 11/11): "não informar nada ao cliente e
      // fazer um push informando o colaborador" — anotação no card + push só pro responsável (sem responsável, pra conta).
      if (genResult.pushColaborador) {
        await avisarColaboradorDaIa(accountId, leadId, genResult.pushColaborador, textToAnswer).catch((e) => console.error('[IA] push pro colaborador falhou:', e?.message));
        return;
      }
      // Não sabe responder: não fala nada pro cliente, só pergunta pra equipe
      // — a resposta certa vai pelo balão (Fabio 30/09: nada de "vou verificar").
      if (genResult.askTeam) {
        const { createAiTeamQuestion } = require('./ai-team-question.service') as typeof import('./ai-team-question.service');
        await createAiTeamQuestion({ accountId, leadId, question: genResult.askTeam, clientMessage: textToAnswer, io });
      } else {
        const semAcao = !(moveToStage || resumeOn || markLost || stopFollowUp || runAnalysis || runBanks.length || (sendSimulation && sendSimulation.length) || sendApproval || simulate || chooseBank || caixaPedido || caixaRota);
        await avisaSilencioDaIa(accountId, leadId, textToAnswer, semAcao).catch((e) => console.error('[IA] aviso de silêncio falhou:', e?.message));
      }
      return;
    }

    // A própria IA fez a pergunta das 3 opções: vai com os botões também.
    const withOptionButtons = reply.includes(INTEREST_OPTIONS_MARK) || /nova simula[cç][aã]o[^?]*aprova[cç][aã]o[^?]*\?/i.test(reply);
    // Resposta comprida vai em várias mensagens curtas (Fabio 19/10); com botões, eles ficam só na última.
    const partes = splitAiReply(reply);
    let enviadas = 0;
    for (let i = 0; i < partes.length; i++) {
      const ehUltima = i === partes.length - 1;
      if (i > 0) await new Promise((r) => setTimeout(r, 1500));
      const comBotoes = withOptionButtons && ehUltima;
      // Responder EM CIMA (Fabio 18/11): a 1ª parte sai citando a mensagem que a IA escolheu (só texto; a com botões vai sem citação).
      const citaAqui = i === 0 && !comBotoes ? genResult.citar || null : null;
      const result = comBotoes
        ? await sendWhatsAppButtonsMessage(phone, partes[i], INTEREST_OPTION_BUTTONS, accountId, departmentId)
        : await sendWhatsAppMessage(phone, partes[i], accountId, departmentId, citaAqui?.externalId);
      if (!result.success) {
        console.error('[WhatsApp] Resposta de IA falhou ao enviar:', result.error);
        // Nada chegou ao cliente e a falha passa sozinha (rede, instabilidade/limite da Meta): o card fica marcado e a resposta sai na retomada (retomarRespostasSemApi,
        // a cada 2 min, por até 30 min — depois nota + push). Antes a resposta pronta se perdia (Fabio 13/11, Cleci: ECONNRESET às 14h51, ninguém soube).
        if (!enviadas && result.transitorio) {
          const { marcarFalhaApi } = require('./ai-auto-reply.service') as typeof import('./ai-auto-reply.service');
          await marcarFalhaApi(leadId, 0, 'whatsapp');
          console.log(`[IA] ${leadId}: envio pelo WhatsApp falhou — marcado pra tentar de novo em 3 min`);
        }
        break;
      }
      enviadas++;
      const savedReply = comBotoes ? `${partes[i]}\n\n${INTEREST_OPTION_BUTTONS.map((b) => `[${b}]`).join('  ')}` : partes[i];
      const citou = citaAqui && !(result as { semCitacao?: boolean }).semCitacao ? citaAqui : null;
      const sent = await prisma.message.create({
        data: { content: savedReply, direction: 'OUTBOUND', channel: 'WHATSAPP', leadId, read: true, externalId: result.externalId, status: 'SENT', ...(citou ? { replyToExternalId: citou.externalId, replyToContent: citou.content, replyToSender: citou.sender } : {}) },
      });
      if (io) io.to(`lead:${leadId}`).emit('new_message', sent);
    }
    if (!enviadas) return;
    await prisma.note.create({ data: { leadId, content: `Resposta automática da IA: "${reply}"`, type: 'COMMENT' } }).catch(() => {});
    logActivity({ accountId, userId: null, userName: 'Assistente IA', action: 'ai_replied', leadId, summary: 'a IA respondeu o cliente', channel: 'WHATSAPP' });
    // Documento da pasta que o cliente pediu (Fabio 19/11, Deborah: "Vc pode me passar o ônus do imóvel" — estava na pasta): sai logo depois da resposta.
    if (genResult.sendDocs?.length) {
      await (require('./ai-send-docs.service') as typeof import('./ai-send-docs.service')).encaminharDocumentosDaIa(accountId, leadId, genResult.sendDocs, io as any)
        .catch((e: any) => console.error('[IA] encaminhar documento falhou:', e?.message));
    }
    // A IA prometeu voltar num horário ("te chamo às 16h"): o CRM agenda e cumpre (Fabio 04/11, qualquer etapa). Venda Futura/Sem Retorno com data, Perdido e ligação têm fluxo próprio.
    (require('./ai-promise.service') as typeof import('./ai-promise.service')).registrarPromessaDaIa(leadId, reply, { pular: !!(resumeOn || markLost || genResult.callRequest || /venda futura|sem retorno/i.test(String(moveToStage || ''))) }).catch((e: any) => console.error('[Retorno combinado]', e?.message));
    console.log(`[WhatsApp] Resposta de IA enviada automaticamente para lead ${leadId}`);

    // A IA disse "vou rodar a análise de novo" sem pedir nada (Fabio 06/11, Déborah: trocou de imóvel, a IA anotou os valores e prometeu — nada rodou): com valor/prazo
    // novo na mesma resposta vira a NOVA PROPOSTA de verdade; sem isso, a equipe é avisada (nota + push) pra rodar à mão ou corrigir com o cliente.
    let simulateFinal = simulate;
    const { prometeuNovaAnaliseNoTexto } = require('./credit-analysis.service') as typeof import('./credit-analysis.service');
    if (!simulate && !runAnalysis && !runBanks.length && prometeuNovaAnaliseNoTexto(reply)) {
      const num = (v: unknown) => Number(String(v ?? '').replace(/[^\d.,]/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.')) || 0;
      const valor = Math.round(num(extractedFields?.valor_credito));
      const prazo = Math.round(num(String(extractedFields?.prazo_financ ?? '').match(/\d+/)?.[0]));
      if (valor > 0 || prazo > 0) simulateFinal = { ...(valor > 0 ? { valor } : {}), ...(prazo > 0 ? { prazo } : {}) };
      else {
        await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `⚠️ A IA disse ao cliente que vai rodar a análise de novo, mas não pediu nenhuma análise: "${reply.slice(0, 200)}". Rode à mão ou corrija com o cliente.` } }).catch(() => {});
        const quem = (await prisma.lead.findUnique({ where: { id: leadId }, select: { name: true } }))?.name || 'Cliente';
        (require('./push.service') as typeof import('./push.service')).sendPushToAccount(accountId, { title: `⚠️ ${quem}: IA prometeu rodar de novo`, body: 'O CRM não pediu a análise. Rode à mão ou corrija com o cliente.', leadId }).catch(() => {});
      }
    }

    // Mover etapa / marcar Perdido / preencher dados do card — independente
    // do handoff (pode marcar Perdido no mesmo turno em que encerra, por ex.).
    // chooseBank/caixaPedido/caixaRota sozinhos também aplicam (Fabio 01/11: a rota da CAIXA não chegava aqui).
    if (moveToStage || resumeOn || markLost || stopFollowUp || runAnalysis || runBanks.length || (sendSimulation && sendSimulation.length) || sendApproval || simulateFinal || chooseBank || caixaPedido || caixaRota || certidaoPorEndereco || imovelSemRegistro || (extractedFields && Object.keys(extractedFields).length)) {
      await applyAiExtractedActions(accountId, leadId, { moveToStage, moveReason, resumeOn, markLost, stopFollowUp, extractedFields, runAnalysis, runBanks, sendSimulation, sendApproval, simulate: simulateFinal, chooseBank, caixaPedido, caixaRota, caixaConcorrente, certidaoPorEndereco, imovelSemRegistro, aiReply: reply }, io);
    }

    // Cliente quer ligação num horário: abre o popup pra equipe confirmar se
    // a Andreia consegue (Fabio 28/09). O pedido de permissão de ligação só
    // sai depois da confirmação (confirmCallRequest).
    if (genResult.callRequest) {
      const { createCallRequest } = require('./ai-team-question.service') as typeof import('./ai-team-question.service');
      const at = genResult.callRequest.isoDateTime ? new Date(genResult.callRequest.isoDateTime) : null;
      await createCallRequest({ accountId, leadId, when: genResult.callRequest.when, callAt: at, clientMessage: textToAnswer, io })
        .catch((e: any) => console.error('[Ligação] pedido não criado:', e?.message));
    }

    if (handoff) await handleAiHandoffCloudApi(leadId, io, genResult.handoffReason);
    else if (genResult.askTeam) {
      // A IA disse ao cliente que vai verificar — a dúvida vai pro balão
      // "Dúvidas da IA" e a resposta da equipe volta pro cliente por lá.
      const { createAiTeamQuestion } = require('./ai-team-question.service') as typeof import('./ai-team-question.service');
      await createAiTeamQuestion({ accountId, leadId, question: genResult.askTeam, clientMessage: textToAnswer, io });
    }
  } catch (err) {
    console.error('[WhatsApp] Erro na resposta automática de IA:', err);
  }
}

/** Cliente pediu atendimento humano, saiu do escopo do setor ou ficou numa
 *  dúvida que precisa de gente (ex.: situação do imóvel em Home Equity) —
 *  avisa a equipe (som + toast + push). A IA NÃO desliga aqui (Fabio 08/10):
 *  só quando alguém da equipe responde direto. Sem responsável no card, o
 *  aviso vai pra conta toda, senão ninguém via. */
async function handleAiHandoffCloudApi(leadId: string, io: any, reason?: string | null) {
  try {
    const lead = await prisma.lead.findUniqueOrThrow({
      where: { id: leadId },
      select: { id: true, name: true, userId: true, accountId: true },
    });
    const motivo = reason || 'cliente pediu atendimento humano (ou pergunta fora do escopo deste chat)';
    await prisma.note.create({ data: { leadId, content: `A IA pediu ajuda da equipe — ${motivo}. Ela continua ligada até alguém responder o cliente.`, type: 'COMMENT' } }).catch(() => {});
    logActivity({ accountId: lead.accountId, userId: null, userName: 'Assistente IA', action: 'ai_handoff', leadId, leadName: lead.name, summary: `repassou pra equipe — ${motivo}` });
    const { sendPushToAccount } = require('./push.service') as typeof import('./push.service');
    sendPushToAccount(lead.accountId, { title: `${lead.name}: precisa da equipe`, body: reason ? `A IA repassou: ${reason}` : 'A IA repassou a conversa pra equipe', leadId }).catch(() => {});
    if (io) {
      io.to(lead.userId ? `user_${lead.userId}` : `account_${lead.accountId}`).emit('ai_handoff', { leadId, leadName: lead.name, reason: reason || null });
    }
  } catch (err) {
    console.error('[WhatsApp] Erro ao processar handoff da IA:', err);
  }
}
