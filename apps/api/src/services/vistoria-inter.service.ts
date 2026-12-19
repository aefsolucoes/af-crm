import { prisma } from '../lib/prisma';
import { cleanSubject, interEmailTexto } from './inter-email.service';

/**
 * Botão "Solicitar vistoria" do card (Fabio 19/10). A vistoria do Inter segue pelo e-mail: depois do "[Inter] Engajamento Automático" o consultor designado responde e pede/agenda
 * a vistoria (engenheiro em até 2 dias úteis, laudo em até 6). Este serviço monta o e-mail (revisável na tela) e responde NA MESMA CONVERSA do Inter, pela caixa comercial,
 * com os dados do cliente e a certidão de ônus da pasta do Drive em anexo. Nada sai sem alguém clicar em "Enviar ao Inter".
 * Matrícula errada ou imóvel em outro nome NÃO travam (regra do Fabio, 19/10) — só viram aviso na tela.
 */

type Io = { to: (room: string) => { emit: (event: string, payload: unknown) => void } };

const INTER_FROM = /@([a-z0-9-]+\.)*(inter\.co|bancointer\.com\.br)$/i;
const NO_REPLY = /^(no-?reply|nao-?responda|do-?not-?reply)/i;

const firstName = (full: string | null | undefined) => {
  const w = String(full || '').trim().split(/\s+/)[0] || '';
  return w ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : '';
};
/** Nome de arquivo sem acento: a equipe sobe "Certidão de ônus …" direto na pasta (Adriano 16/11) e as regras procuram CERTIDAO/ONUS. */
const semAcento = (s: string) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const titleCase = (s: string) => s.toLowerCase().replace(/(^|\s)(\S)/g, (_m, a, b) => a + b.toUpperCase()).replace(/\b(Da|De|Do|Das|Dos|E)\b/g, (m) => m.toLowerCase());

export interface VistoriaPreview {
  to: string;
  cc: string;
  subject: string;
  body: string;
  replyToId: string | null;
  attachment: { name: string; certidaoId: string } | null;
  anexos: { id: string; name: string; path: string; size: number; checked: boolean }[];
  engajamentoRecebido: boolean;
  consultor: string | null;
  jaSolicitadaEm: string | null;
  avisos: string[];
}


/** Arquivos do imóvel na pasta do cliente no Drive (subpasta IMOVEL): PDF ou imagem de até 8 MB. */
export async function arquivosDoImovel(accountId: string, cf: Record<string, any>): Promise<{ id: string; name: string; path: string; size: number; mimeType: string }[]> {
  const link = String(cf.link_pasta_drive || '').trim();
  if (!link) return [];
  try {
    const { extractFolderId, listAllFilesInFolderTree } = await import('./google.service');
    const files = await listAllFilesInFolderTree(accountId, extractFolderId(link), 3);
    return files.filter((f) => /^IMOVEL/i.test(f.path) && /^(application\/pdf|image\/)/.test(f.mimeType) && (f.size || 0) <= 8 * 1024 * 1024);
  } catch { return []; }
}

/** Bloco CONTATO do e-mail ao Inter: quem recebe o engenheiro (confirmado com o cliente) + o e-mail do cliente. Também troca o bloco do pedido armado (vistoria-contato). */
export function linhasContatoInter(c: { nome: string; telefone: string }, cf: Record<string, any>, contact?: { phone?: string | null; email?: string | null } | null): string[] {
  const { linhasDoContato } = require('./vistoria-contato.service') as typeof import('./vistoria-contato.service');
  const mail = String(cf.email_1 || contact?.email || '').trim();
  const foneCliente = String(cf.telefone_1 || contact?.phone || '').replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
  const ehCliente = /pr[oó]prio cliente/i.test(String(cf.contato_vistoria || '')) || (!!foneCliente && foneCliente === c.telefone);
  return [...linhasDoContato(c), ...(mail ? [`• ${ehCliente ? 'E-mail' : 'E-mail do cliente'}: ${mail}`] : [])];
}

export async function vistoriaPreview(accountId: string, leadId: string): Promise<VistoriaPreview> {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { name: true, customFields: true, contact: { select: { phone: true, email: true } } } });
  if (!lead) throw new Error('Card não encontrado');
  const cf = (lead.customFields || {}) as Record<string, any>;
  const nome = titleCase(String(cf.participante_1 || lead.name || '').trim()) || 'Cliente';
  // nº da proposta no e-mail: a do card, menos quando ela é a do Credimorar (FH) — aí a do Inter rodada no nosso portal, que é a que o consultor enxerga (Adriano 16/11)
  const proposta = (await propostaParaSeguir(leadId, cf)).numero || String(cf.num_proposta || '').trim();

  // e-mails do Inter já ligados a este card (o vigia liga pelo nº da proposta/nome)
  const emails = await prisma.emailMessage.findMany({
    where: { leadId, folder: 'INBOX', OR: [{ fromAddress: { endsWith: 'inter.co', mode: 'insensitive' } }, { fromAddress: { endsWith: 'bancointer.com.br', mode: 'insensitive' } }] },
    orderBy: { date: 'desc' }, take: 12, select: { id: true, fromAddress: true, fromName: true, subject: true, textBody: true, htmlBody: true, date: true },
  });
  // Texto do e-mail: o "[Inter] Engajamento Automático - Correspondente Bancário" vem com o texto puro sem preencher ("%%nome do closer%%") e o consultor/e-mail só no HTML
  // (Nalia 14/11: o "Para" do pedido de vistoria saía vazio) — interEmailTexto usa o HTML nesse caso, como o vigia que liga o e-mail ao card.
  const texto = (e: { textBody: string | null; htmlBody: string | null }) => interEmailTexto(e.textBody, e.htmlBody);
  // o engajamento pode vir no assunto ou só citado no texto de quem respondeu (ex.: assunto "Home Equity - PEDRO" com "[Inter] Engajamento Automático" embaixo)
  const engaj = emails.find((e) => /engajamento/i.test(e.subject || '') || /Engajamento Autom[aá]tico|PR[OÓ]XIMO PASSO:\s*VISTORIA/i.test(texto(e)));
  const pessoa = emails.find((e) => e.fromAddress && INTER_FROM.test(e.fromAddress) && !NO_REPLY.test(e.fromAddress));
  // consultor: quem já respondeu na conversa; senão o e-mail/nome citados no corpo do engajamento ("ANDRE … será o(a) consultor(a) … entre em contato através do email …")
  const corpoEngaj = engaj ? texto(engaj) : '';
  const doCorpo = (/[\w.+-]+@inter\.co\b/i.exec(corpoEngaj) || [])[0]?.toLowerCase();
  const nomeDoCorpo = (/([A-ZÀ-Ú][A-Za-zÀ-ú]+(?: [A-Za-zÀ-ú]+){0,6}) ser[aá] o\(a\) consultor/.exec(corpoEngaj) || [])[1];
  const to = pessoa?.fromAddress?.toLowerCase() || doCorpo || '';
  const consultor = pessoa?.fromName ? firstName(pessoa.fromName) : (doCorpo && nomeDoCorpo ? firstName(nomeDoCorpo) : null);
  const pai = pessoa || engaj || emails[0] || null;

  const cert = await prisma.certidaoRequest.findFirst({ where: { accountId, leadId, status: 'ISSUED', driveFileId: { not: null } }, orderBy: { finishedAt: 'desc' }, select: { id: true, matricula: true, pdfName: true } });
  const matricula = cert?.matricula || String(cf.numero_matricula || '').trim();
  const cartorio = String(cf.cartorio_registro || '').trim();
  // Contato da vistoria SÓ confirmado com o cliente (Fabio 14/11, Deborah: no Financiamento saiu a própria compradora porque o campo estava vazio) — vistoria-contato.service.
  const { contatoConfirmado } = require('./vistoria-contato.service') as typeof import('./vistoria-contato.service');
  const contato = contatoConfirmado(cf);
  const endImovel = String(cf.endereco_imovel || cf.imovel_endereco || '').trim();

  const doImovel = await arquivosDoImovel(accountId, cf);
  const idCert = cert ? (await prisma.certidaoRequest.findUnique({ where: { id: cert.id }, select: { driveFileId: true } }))?.driveFileId : null;
  // Marcados por padrão: a certidão de ônus da matrícula atual e o cadastro imobiliário (IPTU) do imóvel. NÃO marca "GUIA IPTU" etc.: já veio guia de OUTRO imóvel (Pedro, 19/10) — só vai se alguém conferir e marcar.
  // Sem certidão emitida pelo ONR, vale a matrícula/certidão de ônus que o CLIENTE mandou (nome "MATRICULA DO IMOVEL"/"CERTIDAO DE ONUS" na pasta IMOVEL — Luiz, 21/10).
  const anexos = doImovel.map((f) => ({ id: f.id, name: f.name, path: f.path, size: f.size, checked: f.id === idCert || (!idCert && /^(MATRICULA DO IMOVEL|CERTIDAO DE ONUS)/i.test(semAcento(f.name)) && !/ \d\.pdf$/i.test(f.name)) || (/CADASTRO IMOBILIARIO/i.test(semAcento(f.name)) && !/ 2\.pdf$/i.test(f.name)) }));
  const temMat = anexos.some((a) => a.checked && (a.id === idCert || /MATRICULA|ONUS/i.test(semAcento(a.name))));
  const temCad = anexos.some((a) => a.checked && /CADASTRO IMOBILIARIO/i.test(semAcento(a.name)));
  const listaAnexos = [temMat ? 'a matrícula atualizada do imóvel (certidão de ônus)' : '', temCad ? 'o cadastro imobiliário do imóvel (IPTU)' : ''].filter(Boolean);
  const linhas = [
    `Olá${consultor ? `, ${consultor}` : ''}, tudo bem?`,
    '',
    `Seguem os dados para o agendamento da vistoria do imóvel do cliente ${nome}${proposta ? ` (proposta ${proposta})` : ''}.`,
    '',
    'CONTATO',
    ...(contato ? linhasContatoInter(contato, cf, lead.contact) : ['• Responsável para receber o engenheiro: (aguardando o cliente confirmar quem acompanha a vistoria)']),
    '',
    `IMÓVEL: ${matricula ? `matrícula nº ${matricula}` : 'conforme a matrícula'}${cartorio ? ` — ${cartorio}` : ''}${endImovel ? `\nEndereço: ${endImovel}` : ''}`,
    ...(listaAnexos.length ? [`Seguem em anexo ${listaAnexos.join(' e ')}.`] : []),
    ...(temCad ? ['A guia do IPTU atual enviamos assim que o cliente nos mandar.'] : []),
    '',
    'Qualquer dúvida, estou à disposição.',
    'Obrigado!',
  ];

  const avisos: string[] = [];
  if (!engaj) avisos.push('O e-mail de engajamento do Inter ainda não chegou para este cliente. Se você enviar agora, será um e-mail novo, e não uma resposta na conversa do Inter.');
  if (!to) avisos.push('Não achei o e-mail do consultor do Inter. Preencha o campo "Para".');
  if (!anexos.some((a) => a.checked)) avisos.push('Nenhum documento do imóvel foi marcado para anexar. O Inter pede sempre com anexo: marque a matrícula e o IPTU.');
  if (!contato) avisos.push(`⚠️ O contato da vistoria ainda não foi confirmado com o cliente (campo "Contato vistoria" vazio ou sem nome e telefone). Ao enviar, o CRM pergunta a ele quem acompanha o engenheiro${cf._vistoriaContatoAsk?.at ? ' (já perguntado — esperando a resposta)' : ''} e o pedido sai sozinho, com esse contato, quando ele responder. Se você já confirmou, preencha o campo antes de enviar.`);
  avisos.push('O Inter também pede, pelo PORTAL (aba Documentos da proposta), a matrícula do imóvel e a guia do IPTU atual. Este botão só responde o e-mail; o upload no portal é separado.');

  const sentAt = cf._vistoriaRequestedAt ? String(cf._vistoriaRequestedAt) : null;
  return {
    to, cc: '',
    subject: pai?.subject ? `Re: ${cleanSubject(pai.subject)}` : `Vistoria${proposta ? ` - proposta ${proposta}` : ''} - ${nome.toUpperCase()}`,
    body: linhas.join('\n'),
    replyToId: pai?.id || null,
    attachment: cert ? { name: `CERTIDAO DE ONUS - MATRICULA ${cert.matricula}.pdf`, certidaoId: cert.id } : null,
    anexos,
    engajamentoRecebido: !!engaj, consultor, jaSolicitadaEm: sentAt, avisos,
  };
}

/** Card vai pra etapa de VISTORIA do funil dele quando uma vistoria é SOLICITADA — e-mail ao banco ou extensão acionada (Fabio 03/11: "sempre que qualquer extensão for acionada e seja
 *  de solicitar vistoria, o card deve mudar de etapa"). Não volta card que já está adiante da vistoria (Análise Jurídica, contrato…). Devolve se moveu. */
/** Vistoria solicitada = o card vai pra "Vistoria do Imóvel" (Fabio 21/10 e 07/11: "sempre que solicitar a vistoria, a etapa do cliente deve ir para Vistoria do Imóvel").
 *  Único caminho de todas as solicitações (Inter, Santander HE/FH, Creditas, CAIXA/SIOPI, e-mail de vistoria escrito pela equipe). Só anda pra frente (card já em Análise
 *  Jurídica ou adiante fica onde está) e só card aberto. Card ainda no funil de Vendas (Aguardando Documentação, Fechado…) passa antes pro funil "Em contratação" do setor
 *  (moveLeadToContracting, que passa pelo Fechado como a tela) — antes o card de Vendas não tinha etapa "Vistoria" e ficava parado sem aviso. */
export async function moverParaVistoria(accountId: string, leadId: string, motivo: string, io?: Io): Promise<boolean> {
  try {
    const sel = { status: true, pipelineId: true, stageId: true, stage: { select: { name: true, order: true } }, pipeline: { select: { name: true } } } as const;
    let card = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: sel });
    if (!card || card.status !== 'OPEN') return false;
    const vistoriaDe = (pipelineId: string) => prisma.stage.findFirst({ where: { pipelineId, name: { contains: 'Vistoria', mode: 'insensitive' } }, select: { id: true, name: true, order: true } });
    let vist = await vistoriaDe(card.pipelineId);
    if (!vist && /vendas/i.test(card.pipeline?.name || '')) {
      const { moveLeadToContracting } = require('./contracting.service') as typeof import('./contracting.service');
      if (!(await moveLeadToContracting(accountId, leadId, (io || null) as any, motivo))) return false;
      card = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: sel });
      if (!card) return false;
      vist = await vistoriaDe(card.pipelineId);
    }
    if (!vist || vist.id === card.stageId || (card.stage && card.stage.order > vist.order)) return false;
    const { updateLeadStage } = require('./lead.service') as typeof import('./lead.service');
    await updateLeadStage(leadId, accountId, vist.id);
    await prisma.note.create({ data: { leadId, type: 'STAGE_CHANGE', content: `Estágio: "${card.stage?.name || '—'}" → "${vist.name}" — ${motivo}` } }).catch(() => {});
    io?.to?.(`account_${accountId}`)?.emit?.('new_conversation', { leadId });
    return true;
  } catch (e: any) { console.warn('[Vistoria] não consegui mover o card:', e?.message); return false; }
}

/** Algum dos anexos marcados é a certidão de ônus/matrícula do CARTÓRIO (a emitida pelo ONR ou o arquivo da pasta IMOVEL com esse nome)? (Fabio 16/11) */
export async function temCertidaoNosAnexos(accountId: string, leadId: string, cf: Record<string, any>, ids: string[]): Promise<boolean> {
  if (!ids.length) return false;
  const emitidas = new Set((await prisma.certidaoRequest.findMany({ where: { accountId, leadId, status: 'ISSUED', driveFileId: { not: null } }, select: { driveFileId: true } })).map((c) => c.driveFileId as string));
  if (ids.some((id) => emitidas.has(id))) return true;
  const arquivos = await arquivosDoImovel(accountId, cf);
  return arquivos.some((f) => ids.includes(f.id) && /MATRICULA|ONUS/i.test(f.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '')) && !/CADASTRO IMOBILIARIO/i.test(f.name));
}

export async function solicitarVistoria(p: { accountId: string; userId: string; leadId: string; to: string; cc?: string; subject: string; body: string; replyToId?: string | null; attachDriveFileIds?: string[]; io?: Io }) {
  const lead = await prisma.lead.findFirst({ where: { id: p.leadId, accountId: p.accountId }, select: { name: true, customFields: true, pipelineId: true, stageId: true, stage: { select: { name: true } } } });
  if (!lead) throw new Error('Card não encontrado');
  const to = String(p.to || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) throw new Error('Informe o e-mail do consultor do Inter no campo "Para".');
  if (!INTER_FROM.test(to) && !String(process.env.VISTORIA_ALLOW_ANY_RECIPIENT || '')) throw new Error('O destinatário precisa ser um e-mail do Inter (@inter.co).');
  if (!(p.attachDriveFileIds || []).length) throw new Error('O pedido de vistoria vai sempre com anexo: marque ao menos a matrícula do imóvel.');
  // A vistoria só se pede com a CERTIDÃO DE ÔNUS/MATRÍCULA do cartório (Fabio 16/11, Nalia: o Inter não aceitou o contrato de compra e venda — "precisamos da matrícula
  // para conseguir solicitar a vistoria"). Pode ser antiga ou de consulta: a atualizada a gente pede na contratação. Escritura/contrato não servem.
  if (!(await temCertidaoNosAnexos(p.accountId, p.leadId, (lead.customFields || {}) as Record<string, any>, p.attachDriveFileIds || []))) {
    throw new Error('A vistoria só pode ser pedida com a certidão de ônus/matrícula do imóvel (pode ser antiga). Escritura ou contrato de compra e venda não servem: peça a certidão pelo ONR e marque-a nos anexos.');
  }
  // Sem o contato da vistoria confirmado com o cliente o pedido NÃO sai (Fabio 14/11): o CRM pergunta a ele e o pedido fica armado — sai sozinho, com o contato, quando ele responder.
  {
    const vc = require('./vistoria-contato.service') as typeof import('./vistoria-contato.service');
    const g = await vc.garantirContatoVistoria(p.accountId, p.leadId, { banco: 'Inter', userId: p.userId, io: p.io });
    if (!g.ok) {
      if (g.estado !== 'erro') await vc.armarVistoria(p.leadId, { banco: 'INTER', userId: p.userId, to, cc: p.cc || '', subject: p.subject, body: p.body, replyToId: p.replyToId || null, attachDriveFileIds: p.attachDriveFileIds || [] });
      throw new Error(vc.textoEsperandoContato(g, 'Inter', g.estado !== 'erro'));
    }
  }

  const acc = await prisma.emailAccount.findFirst({ where: { accountId: p.accountId, userId: null }, orderBy: { createdAt: 'asc' } });
  if (!acc) throw new Error('A caixa de e-mail comercial não está configurada.');

  const attachments: { filename: string; contentType: string; content: Buffer }[] = [];
  const ids = Array.from(new Set(p.attachDriveFileIds || []));
  if (!ids.length) throw new Error('O pedido de vistoria vai sempre com anexo: marque ao menos a matrícula do imóvel.');
  const lead2 = await prisma.lead.findUnique({ where: { id: p.leadId }, select: { customFields: true } });
  const permitidos = await arquivosDoImovel(p.accountId, (lead2?.customFields || {}) as Record<string, any>); // só arquivos da pasta IMOVEL deste cliente
  const { downloadDriveFile } = await import('./google.service');
  for (const id of ids) {
    const f = permitidos.find((x) => x.id === id);
    if (!f) throw new Error('Um dos anexos não está na pasta IMOVEL do cliente.');
    attachments.push({ filename: f.name, contentType: f.mimeType, content: await downloadDriveFile(p.accountId, f.id, f.mimeType) });
  }
  const cc = String(p.cc || '').split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean);

  const { sendEmailFrom } = require('./email-inbox.service') as typeof import('./email-inbox.service');
  const enviar = (conta: typeof acc, copias: string[]) => sendEmailFrom({
    acc: conta, userId: p.userId, to: [to], cc: [...new Set([...cc, ...copias])].filter((a) => a.toLowerCase() !== conta.address.toLowerCase()),
    subject: p.subject, body: p.body, replyToId: p.replyToId || null, leadId: p.leadId, io: (p.io || ({ to: () => ({ emit: () => {} }) })) as any, attachments,
  });
  let via = acc.address;
  let copias: string[] = [];
  try {
    await enviar(acc, []);
  } catch (e: any) {
    const msg = String(e?.message || e);
    // CAIXA RESERVA (Fabio 12/11, a mesma do questionário do Inter: "do Fabio… isso é temporário enquanto o e-mail comercial não volta"): o comercial@ está suspenso no Titan (535) →
    // o pedido sai pela caixa pessoal do 1º admin, no mesmo fio (responder pelo fabio@ o que chegou no comercial@ é permitido desde 09/11), com cópia pros nossos endereços que
    // estavam no e-mail do Inter. Só entra no erro de login: volta sozinho pro comercial@ quando ele voltar a enviar (Nalia 14/11: o pedido não saía).
    if (!/\b535\b|invalid login|authentication failed|EAUTH/i.test(msg)) throw e;
    const dono = await prisma.user.findFirst({ where: { accountId: p.accountId, role: 'ADMIN' }, orderBy: { createdAt: 'asc' }, select: { id: true } });
    const reserva = dono ? await prisma.emailAccount.findFirst({ where: { accountId: p.accountId, userId: dono.id, NOT: { id: acc.id } }, orderBy: { createdAt: 'asc' } }) : null;
    if (!reserva) throw new Error(`${msg} — a caixa ${acc.address} está com erro de login e não há caixa reserva`);
    const pai = p.replyToId ? await prisma.emailMessage.findUnique({ where: { id: p.replyToId }, select: { toList: true, ccList: true } }) : null;
    const dominio = acc.address.split('@')[1]?.toLowerCase() || '';
    copias = [...new Set([...(Array.isArray(pai?.toList) ? (pai!.toList as any[]) : []), ...(Array.isArray(pai?.ccList) ? (pai!.ccList as any[]) : [])]
      .map((a: any) => String(a?.address || '').toLowerCase())
      .filter((a) => a && dominio && a.endsWith(`@${dominio}`) && a !== acc.address.toLowerCase() && a !== reserva.address.toLowerCase()))];
    try { await enviar(reserva, copias); via = reserva.address; } catch (e2: any) { throw new Error(`${msg} — e pela caixa reserva ${reserva.address}: ${e2?.message || e2}`); }
  }

  const fresh = await prisma.lead.findUnique({ where: { id: p.leadId }, select: { customFields: true } });
  const agoraIso = new Date().toISOString();
  const cfFresh = (fresh?.customFields || {}) as Record<string, any>;
  // _vistoriaAi como ENVIADA também (o poller da vistoria e a IA leem esse estado; pelo botão ficava "AGUARDA_EQUIPE" com a vistoria já pedida — Nalia 14/11).
  await prisma.lead.update({ where: { id: p.leadId }, data: { customFields: { ...cfFresh, _vistoriaRequestedAt: agoraIso, _vistoriaAi: { ...((cfFresh._vistoriaAi || {}) as Record<string, any>), banco: 'INTER', status: 'ENVIADA', at: agoraIso, por: 'equipe' } } } });
  const reservaTxt = via !== acc.address ? ` Saiu pelo ${via} (o ${acc.address} está com erro de login no envio)${copias.length ? `, com cópia pra ${copias.join(', ')}` : ''}.` : '';
  await prisma.note.create({ data: { leadId: p.leadId, type: 'COMMENT', userId: p.userId, content: `📨 Vistoria solicitada ao Inter (e-mail para ${to}${attachments.length ? `, com ${attachments.length} anexo(s): ${attachments.map((a) => a.filename).join('; ')}` : ''}).${reservaTxt} Aguardando o engenheiro entrar em contato (até 2 dias úteis).` } }).catch(() => {});
  try { (require('./push.service') as typeof import('./push.service')).sendPushToAccount(p.accountId, { title: '📨 Vistoria solicitada ao Inter', body: lead.name, leadId: p.leadId }).catch(() => {}); } catch { /* aviso */ }
  // Vistoria solicitada = o card vai pra "Vistoria do Imóvel" (Fabio 21/10: "sempre que conseguir solicitar a vistoria, mover o card pra Vistoria").
  await moverParaVistoria(p.accountId, p.leadId, 'vistoria solicitada ao Inter', p.io);
  return { ok: true, to, anexou: attachments.length > 0 };
}


// ─── Laudo digital do Inter (apartamento): a extensão "Vistoria Inter" preenche o formulário avaliacaoimovel.bancointer.com.br/<proposta> ───────────────────────────
// Fabio 20/10 (caso Pedro): a IA junta os dados do imóvel no card, a extensão preenche as 6 etapas e PARA na tela "Confira os dados preenchidos" — quem marca "me responsabilizo" e envia é a equipe.
// Respostas FIXAS decididas pelo Fabio ("sempre"): condição do imóvel = "Não apresenta nenhuma dessas condições"; conservação do apto = Bom; padrão de acabamento = Normal; conservação do condomínio = Bom.

export type LaudoJob = {
  leadId: string; leadName: string; proposta: string; link: string; cep: string; numero: string; complemento: string;
  area: number; quartos: number; banheiros: number; suites: number; vagas: number; ano: string;
  fixos: { condicao: string; conservacao: string; padrao: string; condominio: string };
  /** Laudo já enviado que a equipe pediu de novo (Fabio 25/11, Deborah: "endereço divergente"): a extensão clica em "Quero preencher novamente" e refaz. */
  refazer?: boolean;
};

const LAUDO_FIXOS = { condicao: 'Não apresenta nenhuma dessas condições', conservacao: 'BOM', padrao: 'NORMAL', condominio: 'BOM' };
const inteiro = (v: unknown): number => { const m = String(v ?? '').match(/\d+/); return m ? parseInt(m[0], 10) : NaN; };

/** Monta o job do laudo a partir do card; devolve também o que falta. Pura nos dados (testável). */
export function buildLaudoJob(leadId: string, leadName: string, cf: Record<string, any>): { job: LaudoJob | null; faltando: string[] } {
  const faltando: string[] = [];
  const proposta = String(cf.num_proposta || '').trim();
  if (!proposta) faltando.push('número da proposta do Inter');
  if (!/inter/i.test(String(cf.instituicao || '')) && !proposta) faltando.push('proposta do Inter');
  if (!/apart/i.test(String(cf.imovel_tipo || ''))) faltando.push('tipo do imóvel = Apartamento (casa tem visita de engenheiro, não laudo digital)');
  const link = String(cf.link_laudo_inter || '').trim();
  if (!/^https:\/\/[^\s]*bancointer\.com\.br\//i.test(link)) faltando.push('link do laudo digital (vem no e-mail do Inter/BPO — campo "Link do laudo Inter")');
  const cep = String(cf.imovel_cep || '').replace(/\D/g, '');
  if (cep.length !== 8) faltando.push('CEP do imóvel');
  const numero = String(cf.imovel_numero || '').trim();
  if (!numero) faltando.push('número do imóvel');
  const areaNum = parseFloat(String(cf.imovel_area_util || '').replace(/\./g, '').replace(',', '.'));
  if (!Number.isFinite(areaNum) || areaNum <= 0) faltando.push('área útil (m²)');
  const ano = String(cf.imovel_ano_construcao || '').match(/\d{4}/)?.[0] || '';
  if (!ano) faltando.push('ano de construção');
  const q = inteiro(cf.imovel_dormitorios), b = inteiro(cf.imovel_banheiros), su = inteiro(cf.imovel_suites);
  if (!Number.isFinite(q)) faltando.push('dormitórios');
  if (!Number.isFinite(b)) faltando.push('banheiros');
  if (!Number.isFinite(su)) faltando.push('suítes');
  const vTxt = String(cf.imovel_vagas_exclusivas ?? '').trim();
  const v = /^(nenhum|n[aã]o|sem)/i.test(vTxt) ? 0 : inteiro(vTxt);
  if (!vTxt) faltando.push('vagas de garagem');
  if (faltando.length) return { job: null, faltando };
  // O formulário só aceita área INTEIRA: arredonda PRA BAIXO (70,748 → 70), nunca declara mais do que a matrícula (Fabio 25/11).
  return {
    faltando: [],
    job: { leadId, leadName, proposta, link, cep, numero, complemento: String(cf.imovel_complemento || '').trim(), area: Math.floor(areaNum), quartos: q, banheiros: b, suites: su, vagas: Number.isFinite(v) ? v : 0, ano, fixos: LAUDO_FIXOS, refazer: cf._laudoRefazer === true },
  };
}

const laudoLink = (cf: Record<string, any>) => String(cf.link_laudo_inter || '').trim();

export async function laudoPreview(accountId: string, leadId: string) {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { name: true, customFields: true } });
  if (!lead) throw new Error('Card não encontrado');
  const cf = (lead.customFields || {}) as Record<string, any>;
  const r = buildLaudoJob(leadId, lead.name, cf);
  return { ...r, status: String(cf._laudoStatus || ''), requestedAt: cf._laudoRequestedAt || null, filledAt: cf._laudoFilledAt || null, link: laudoLink(cf) || null };
}

export async function requestLaudo(accountId: string, leadId: string, userId: string, opts: { refazer?: boolean } = {}) {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { name: true, customFields: true } });
  if (!lead) throw new Error('Card não encontrado');
  const cf = (lead.customFields || {}) as Record<string, any>;
  const { job, faltando } = buildLaudoJob(leadId, lead.name, cf);
  if (!job) throw new Error(`Faltam dados no card: ${faltando.join(', ')}.`);
  if (cf._laudoStatus === 'REQUESTED' || cf._laudoStatus === 'RUNNING') throw new Error('O laudo já está na fila da extensão.');
  const refazer = opts.refazer === true;
  await prisma.lead.update({ where: { id: leadId }, data: { customFields: { ...cf, _laudoStatus: 'REQUESTED', _laudoRequestedAt: new Date().toISOString(), _laudoFilledAt: null, _laudoRefazer: refazer } } });
  const endTxt = [job.cep && `CEP ${job.cep}`, job.numero && `nº ${job.numero}`, job.complemento].filter(Boolean).join(', ');
  await prisma.note.create({ data: { leadId, type: 'COMMENT', userId, content: refazer
    ? `📝 Laudo digital do Inter REFEITO na fila: o formulário já tinha sido enviado — a extensão "Vistoria Inter" clica em "Quero preencher novamente", preenche de novo com os dados atuais do card (${endTxt}) e envia (Fabio 25/11).`
    : '📝 Laudo digital do Inter na fila: a extensão "Vistoria Inter" vai preencher o formulário, marcar "me responsabilizo" e enviar ao Inter (Fabio 03/11).' } }).catch(() => {});
  await moverParaVistoria(accountId, leadId, 'extensão do laudo digital do Inter acionada');
  return { ok: true };
}

const horaBrasilia = () => new Date(Date.now() - 3 * 3600_000).getUTCHours();

/** A extensão pergunta "tem laudo pra preencher?" (a cada minuto, 07h–22h). Um por vez; RUNNING há mais de 20 min é dado como falha. */
export async function claimLaudo(accountId: string): Promise<LaudoJob | null> {
  const h = horaBrasilia();
  if (h < 7 || h >= 22) return null;
  const rows = await prisma.$queryRaw<{ id: string; name: string; customFields: any }[]>`SELECT id, name, "customFields" FROM "Lead" WHERE "accountId" = ${accountId} AND archived = false AND status <> 'LOST' AND "customFields"->>'_laudoStatus' IN ('REQUESTED', 'RUNNING') ORDER BY ("customFields"->>'_laudoRequestedAt') ASC LIMIT 5`;
  for (const r of rows) {
    const cf = (r.customFields || {}) as Record<string, any>;
    if (cf._laudoStatus === 'RUNNING') {
      if (Date.now() - new Date(String(cf._laudoClaimedAt || 0)).getTime() > 20 * 60_000) {
        await prisma.lead.update({ where: { id: r.id }, data: { customFields: { ...cf, _laudoStatus: 'FAILED' } } });
        await prisma.note.create({ data: { leadId: r.id, type: 'COMMENT', content: '⚠️ O preenchimento do laudo do Inter não terminou em 20 min (a janela da extensão fechou ou travou). Peça de novo no botão do card.' } }).catch(() => {});
      }
      continue;
    }
    const { job } = buildLaudoJob(r.id, r.name, cf);
    if (!job) { await prisma.lead.update({ where: { id: r.id }, data: { customFields: { ...cf, _laudoStatus: 'FAILED' } } }); continue; }
    await prisma.lead.update({ where: { id: r.id }, data: { customFields: { ...cf, _laudoStatus: 'RUNNING', _laudoClaimedAt: new Date().toISOString() } } });
    return job;
  }
  return null;
}

export async function reportLaudo(accountId: string, leadId: string, d: { event: string; detail?: string; reason?: string }) {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { name: true, customFields: true } });
  if (!lead) throw new Error('Card não encontrado');
  const cf = (lead.customFields || {}) as Record<string, any>;
  const push = (title: string, body: string) => { try { (require('./push.service') as typeof import('./push.service')).sendPushToAccount(accountId, { title, body, leadId }).catch(() => {}); } catch { /* aviso */ } };
  if (d.event === 'filled') {
    await prisma.lead.update({ where: { id: leadId }, data: { customFields: { ...cf, _laudoStatus: 'FILLED', _laudoFilledAt: new Date().toISOString() } } });
    await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `📝 Laudo digital do Inter PREENCHIDO pela extensão — agora ela marca "me responsabilizo" e envia: ${laudoLink(cf)}${d.detail ? `\n${String(d.detail).slice(0, 500)}` : ''}` } }).catch(() => {});
    // Laudo preenchido = o card vai pra "Vistoria do Imóvel" (Fabio 21/10: "após o preenchimento, encaminhar o card para Vistoria").
    try {
      const card = await prisma.lead.findUnique({ where: { id: leadId }, select: { pipelineId: true, stageId: true, stage: { select: { name: true } } } });
      const vist = card ? await prisma.stage.findFirst({ where: { pipelineId: card.pipelineId, name: { contains: 'Vistoria', mode: 'insensitive' } }, select: { id: true, name: true } }) : null;
      if (card && vist && vist.id !== card.stageId && /documenta[cç][aã]o recebida|cr[eé]dito/i.test(card.stage?.name || '')) {
        const { updateLeadStage } = require('./lead.service') as typeof import('./lead.service');
        await updateLeadStage(leadId, accountId, vist.id);
        await prisma.note.create({ data: { leadId, type: 'STAGE_CHANGE', content: `Estágio: "${card.stage?.name || '—'}" → "${vist.name}" — laudo digital do Inter preenchido` } }).catch(() => {});
      }
    } catch (e: any) { console.warn('[Laudo] não consegui mover o card:', e?.message); }
  } else if (d.event === 'sent') {
    // A extensão marca "me responsabilizo" e clica em Enviar (Fabio 03/11: "precisa marcar o campo e clicar em enviar" — revoga o "a equipe envia" de 20/10).
    const refeito = cf._laudoRefazer === true;
    await prisma.lead.update({ where: { id: leadId }, data: { customFields: { ...cf, _laudoStatus: 'SENT', _laudoSentAt: new Date().toISOString(), _laudoRefazer: false } } });
    await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `✅ Laudo digital do Inter ${refeito ? 'REFEITO e ' : ''}ENVIADO pela extensão (marcou "me responsabilizo" e clicou em Enviar).${d.detail ? `\n${String(d.detail).slice(0, 400)}` : ''}` } }).catch(() => {});
    push(`✅ Laudo do Inter ${refeito ? 'refeito' : 'enviado'}`, `${lead.name}: laudo digital ${refeito ? 'refeito e ' : ''}enviado ao Inter`);
    // Refazer é correção interna: o cliente não recebe de novo o aviso de laudo enviado.
    if (!refeito) await avisarClienteLaudoEnviado(accountId, leadId).catch((e: any) => console.warn('[Laudo] aviso ao cliente:', e?.message));
  } else if (d.event === 'already') {
    // O Inter abriu "Você já preencheu este formulário anteriormente" (/preencher-novamente): o laudo já foi enviado por alguém (cliente ou equipe). Não preenche de novo,
    // não avisa o cliente e não dá alerta — só registra (Fabio 19/11: "caso apareça essa tela, não precisa preencher novamente").
    await prisma.lead.update({ where: { id: leadId }, data: { customFields: { ...cf, _laudoStatus: 'SENT', _laudoSentAt: cf._laudoSentAt || new Date().toISOString(), _laudoJaPreenchido: true, _laudoRefazer: false } } });
    await prisma.note.create({ data: { leadId, type: 'COMMENT', content: cf._laudoRefazer === true
      ? '⚠️ Laudo digital do Inter NÃO foi refeito: a extensão parou em "Você já preencheu este formulário" sem clicar em "Quero preencher novamente" (versão antiga da extensão "Vistoria Inter"?). Recarregue a extensão e clique de novo em "Preencher de novo".'
      : '✅ Laudo digital do Inter: o formulário já tinha sido enviado antes ("Você já preencheu este formulário"). A extensão não preencheu de novo e fechou a janela.' } }).catch(() => {});
  } else if (d.event === 'failed') {
    await prisma.lead.update({ where: { id: leadId }, data: { customFields: { ...cf, _laudoStatus: 'FAILED' } } });
    await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `⚠️ A extensão NÃO conseguiu preencher o laudo digital do Inter: ${String(d.reason || 'erro').slice(0, 400)}. Link: ${laudoLink(cf)}` } }).catch(() => {});
    push('⚠️ Laudo do Inter não foi preenchido', `${lead.name}: ${String(d.reason || '').slice(0, 90)}`);
  } else if (d.event === 'step') {
    await prisma.lead.update({ where: { id: leadId }, data: { customFields: { ...cf, _laudoClaimedAt: new Date().toISOString() } } }); // sinal de vida (evita o "RUNNING há 20 min")
  }
  return { ok: true };
}

// ─── "Seguir com proposta" no portal do Inter (Fabio 22/10, caso Luiz Fernando) ──────────────────────────────────────────────────────────────────────
// "Quando clico em solicitar vistoria, ele deveria abrir a proposta do cliente no Inter, ir em Detalhes e prosseguir com a proposta — no Luiz ele abre um e-mail." O e-mail de engajamento (que libera a vistoria) só
// chega DEPOIS do "Seguir com proposta" no portal. A extensão "Vistoria Inter" abre a proposta (portalparceiros…/propostas#/proposta/<nº>/geral), acha o botão "Seguir com proposta", clica e PARA no modal de
// confirmação ("Aprovar" — o aceite do cliente, que não dá pra desfazer): quem dá o último clique é a equipe. Estado em customFields._seguirStatus: REQUESTED | RUNNING | READY | FAILED.
export type SeguirJob = { leadId: string; leadName: string; proposta: string; /** true = a extensão também confirma o aceite ("Aprovar") — só quando a equipe pediu no botão do card, com a janela de confirmação */ confirmar: boolean };

const soDigitos = (s: unknown) => String(s || '').replace(/\D/g, '');

/** Nº da proposta do Inter pro "Seguir com proposta" no NOSSO portal (e pro e-mail da vistoria). Vale a do card (num_proposta, a da ⭐) — menos quando ela veio pelo CREDIMORAR:
 *  a simulação FH do Credimorar manda pro Inter e devolve um nº que aparece no nosso portal SEM "Seguir com proposta" (abre com valor R$ 0,00 e só "Excluir"/"Detalhes" — Adriano 16/11:
 *  6 tentativas na 005724484 enquanto a 005772924, rodada no nosso portal, tinha o botão). Aí vale a do Inter rodada no nosso portal (INTER/INTER_FH aprovada): a do valor do card,
 *  senão a maior. Sem nenhuma do nosso portal, devolve a do Credimorar em `soCredimorar` pra quem chama avisar (o aceite dela não sai pelo nosso portal). */
export async function propostaParaSeguir(leadId: string, cf: Record<string, any>): Promise<{ numero: string; doCredimorar: string | null; soCredimorar: boolean }> {
  const direto = soDigitos(cf.num_proposta);
  const nossas = await prisma.creditAnalysis.findMany({ where: { leadId, bank: { in: ['INTER', 'INTER_FH'] }, dryRun: false, proposalNumber: { not: null } }, orderBy: { createdAt: 'desc' }, select: { proposalNumber: true, status: true, approvedValue: true, chosen: true } });
  const aprovadas = nossas.filter((n) => ['APPROVED', 'CONDITIONAL'].includes(n.status) && soDigitos(n.proposalNumber).length >= 6);
  const pedido = Number(cf.valor_credito) || 0;
  // A da ⭐ (uma por card); senão a do valor do card; senão a maior aprovada.
  const escolhida = aprovadas.find((n) => n.chosen) || aprovadas.find((n) => pedido > 0 && Math.abs((n.approvedValue || 0) - pedido) < 1) || [...aprovadas].sort((a, b) => (b.approvedValue || 0) - (a.approvedValue || 0))[0];
  // Card sem nº da proposta (Fabio 17/11, Jaime: escolheu o Inter antes de a proposta existir no nosso portal): a escolhida/aprovada, não a última linha (podia ser uma conferência que falhou).
  if (direto.length < 6) return { numero: soDigitos(escolhida?.proposalNumber || nossas[0]?.proposalNumber), doCredimorar: null, soCredimorar: false };
  const doNossoPortal = nossas.some((n) => soDigitos(n.proposalNumber) === direto);
  const credimorar = !doNossoPortal && !!(await prisma.creditAnalysis.findFirst({ where: { leadId, bank: 'CREDIMORAR_FH', detail: { contains: direto } }, select: { id: true } }));
  if (!credimorar) return { numero: direto, doCredimorar: null, soCredimorar: false };
  if (escolhida) return { numero: soDigitos(escolhida.proposalNumber), doCredimorar: direto, soCredimorar: false };
  return { numero: direto, doCredimorar: direto, soCredimorar: true };
}

const textoSoCredimorar = (n: string) => `a proposta ${n} do Inter foi feita pelo Credimorar: no portal do Inter ela não tem "Seguir com proposta" (abre sem valores). Rode o Inter pelo nosso portal ("Rodar financiamento") pra ter uma proposta que dá pra seguir`;

async function propostaDoInter(leadId: string, cf: Record<string, any>): Promise<string> {
  return (await propostaParaSeguir(leadId, cf)).numero;
}

export async function seguirPreview(accountId: string, leadId: string) {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { name: true, customFields: true } });
  if (!lead) throw new Error('Card não encontrado');
  const cf = (lead.customFields || {}) as Record<string, any>;
  return { proposta: (await propostaDoInter(leadId, cf)) || null, status: String(cf._seguirStatus || ''), requestedAt: cf._seguirRequestedAt || null, readyAt: cf._seguirReadyAt || null, erro: cf._seguirErro || null };
}

export async function requestSeguir(accountId: string, leadId: string, userId: string, confirmar = false) {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { name: true, customFields: true } });
  if (!lead) throw new Error('Card não encontrado');
  const cf = (lead.customFields || {}) as Record<string, any>;
  const alvo = await propostaParaSeguir(leadId, cf);
  const proposta = alvo.numero;
  if (!proposta) throw new Error('Este card não tem o número da proposta do Inter.');
  if (alvo.soCredimorar) throw new Error(`${textoSoCredimorar(proposta).replace(/^a/, 'A')}.`);
  if (cf._seguirStatus === 'REQUESTED' || cf._seguirStatus === 'RUNNING') throw new Error('A proposta já está na fila da extensão.');
  const quem = (await prisma.user.findUnique({ where: { id: userId }, select: { name: true } }))?.name || 'a equipe';
  await prisma.lead.update({ where: { id: leadId }, data: { customFields: { ...cf, _seguirStatus: 'REQUESTED', _seguirRequestedAt: new Date().toISOString(), _seguirConfirmar: confirmar, _seguirRequestedBy: quem, _seguirReadyAt: null, _seguirErro: null } } });
  const trocou = alvo.doCredimorar ? ` (a do card, ${alvo.doCredimorar}, veio pelo Credimorar e não tem "Seguir com proposta" no nosso portal — vai a ${proposta}, do Inter rodado no nosso portal)` : '';
  await prisma.note.create({ data: { leadId, type: 'COMMENT', userId, content: confirmar
    ? `🤝 ${quem} pediu pelo card: a extensão "Vistoria Inter" abre a proposta ${proposta}${trocou} no portal do Inter, vai em Detalhes, clica em "Seguir com proposta" e CONFIRMA o aceite ("Aprovar" — não dá pra desfazer). Se algo estiver ambíguo na tela, ela para e avisa a equipe. Depois disso o Inter manda o e-mail de engajamento e a vistoria pode ser solicitada.`
    : `🤝 Pedi à extensão "Vistoria Inter" que abra a proposta ${proposta}${trocou} no portal do Inter, vá em Detalhes e clique em "Seguir com proposta". Ela PARA no aviso de confirmação ("Aprovar"): quem confirma é a equipe.` } }).catch(() => {});
  return { ok: true, proposta };
}

/** A extensão pergunta "tem proposta pra seguir?" (07h–22h). Um por vez; RUNNING há mais de 10 min é dado como falha. */
export async function claimSeguir(accountId: string): Promise<SeguirJob | null> {
  const h = horaBrasilia();
  if (h < 7 || h >= 22) return null;
  const rows = await prisma.$queryRaw<{ id: string; name: string; customFields: any }[]>`SELECT id, name, "customFields" FROM "Lead" WHERE "accountId" = ${accountId} AND archived = false AND status <> 'LOST' AND "customFields"->>'_seguirStatus' IN ('REQUESTED','RUNNING') ORDER BY "updatedAt" ASC LIMIT 5`;
  for (const r of rows) {
    const cf = (r.customFields || {}) as Record<string, any>;
    if (cf._seguirStatus === 'RUNNING') {
      if (Date.now() - new Date(String(cf._seguirClaimedAt || 0)).getTime() > 10 * 60_000) {
        await prisma.lead.update({ where: { id: r.id }, data: { customFields: { ...cf, _seguirStatus: 'FAILED', _seguirErro: 'a extensão não terminou em 10 min' } } });
        await prisma.note.create({ data: { leadId: r.id, type: 'COMMENT', content: '⚠️ A extensão não terminou de abrir a proposta no Inter em 10 min (janela fechada ou travou). Clique de novo.' } }).catch(() => {});
      }
      continue;
    }
    const alvo = await propostaParaSeguir(r.id, cf);
    const proposta = alvo.numero;
    if (!proposta) { await prisma.lead.update({ where: { id: r.id }, data: { customFields: { ...cf, _seguirStatus: 'FAILED', _seguirErro: 'sem número da proposta' } } }); continue; }
    if (alvo.soCredimorar) {
      await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = COALESCE("customFields", '{}'::jsonb) || jsonb_build_object('_seguirStatus', 'FAILED', '_seguirErro', ${textoSoCredimorar(proposta)}::text) WHERE id = ${r.id}`;
      await prisma.note.create({ data: { leadId: r.id, type: 'COMMENT', content: `⚠️ Não mandei a extensão abrir a proposta: ${textoSoCredimorar(proposta)}.` } }).catch(() => {});
      continue;
    }
    // _seguirProposta = o nº que a extensão vai seguir (pode não ser o do card — proposta do Credimorar): quando ela seguir, o card passa a usar esse nº.
    await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = COALESCE("customFields", '{}'::jsonb) || jsonb_build_object('_seguirStatus', 'RUNNING', '_seguirClaimedAt', ${new Date().toISOString()}::text, '_seguirProposta', ${proposta}::text) WHERE id = ${r.id}`;
    return { leadId: r.id, leadName: r.name, proposta, confirmar: cf._seguirConfirmar === true };
  }
  return null;
}

export async function reportSeguir(accountId: string, leadId: string, d: { event: string; detail?: string; reason?: string }) {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { name: true, customFields: true } });
  if (!lead) throw new Error('Card não encontrado');
  const cf = (lead.customFields || {}) as Record<string, any>;
  const push = (title: string, body: string) => { try { (require('./push.service') as typeof import('./push.service')).sendPushToAccount(accountId, { title, body, leadId }).catch(() => {}); } catch { /* aviso */ } };
  if (d.event === 'done') {
    const quando = new Date().toISOString();
    const is = { ...((cf._interSeguir || {}) as Record<string, any>), status: 'SEGUIDA', at: quando, por: `extensão (pedido de ${cf._seguirRequestedBy || 'equipe'})` };
    await prisma.lead.update({ where: { id: leadId }, data: { customFields: { ...cf, _seguirStatus: 'DONE', _seguirDoneAt: quando, _seguirErro: null, _interSeguir: is } } });
    // Seguiu outra proposta que não a do card (a do card era do Credimorar): o card passa a usar a seguida — é ela que vai no e-mail da vistoria e que o Inter cita no engajamento.
    const seguida = soDigitos(cf._seguirProposta);
    const antes = soDigitos(cf.num_proposta);
    const troca = seguida.length >= 6 && seguida !== antes;
    if (troca) await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = COALESCE("customFields", '{}'::jsonb) || jsonb_build_object('num_proposta', ${seguida}::text) WHERE id = ${leadId}`;
    await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `✅ A extensão SEGUIU com a proposta do Inter${seguida ? ` ${seguida}` : ''} e confirmou o aceite ("Aprovar") no portal, a pedido de ${cf._seguirRequestedBy || 'equipe'}.${troca ? ` O nº da proposta no card passou de ${antes || '—'} pra ${seguida}.` : ''} O Inter manda o e-mail de engajamento em 1–2 dias (o CRM liga ao card e avisa); aí a vistoria pode ser solicitada.` } }).catch(() => {});
    push('✅ Inter: proposta seguida', `${lead.name}: aceite feito no portal — aguarde o e-mail de engajamento`);
  } else if (d.event === 'ready') {
    await prisma.lead.update({ where: { id: leadId }, data: { customFields: { ...cf, _seguirStatus: 'READY', _seguirReadyAt: new Date().toISOString(), _seguirErro: null } } });
    await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `🤝 A proposta do Inter está ABERTA no portal, em "Seguir com proposta", com o aviso de confirmação na tela. Falta o último clique ("Aprovar" — aceite do cliente, não dá pra desfazer): confira com o cliente e confirme na janela da extensão. Depois o Inter manda o e-mail de engajamento (1–2 dias) e a vistoria pode ser solicitada.` } }).catch(() => {});
    push('🤝 Inter: confirmar "Seguir com proposta"', `${lead.name}: a proposta está aberta no portal, falta o clique final`);
  } else if (d.event === 'failed') {
    await prisma.lead.update({ where: { id: leadId }, data: { customFields: { ...cf, _seguirStatus: 'FAILED', _seguirErro: String(d.reason || 'erro').slice(0, 300) } } });
    await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `⚠️ A extensão NÃO conseguiu seguir com a proposta do Inter: ${String(d.reason || 'erro').slice(0, 400)}. Abra a proposta no portal e faça à mão, ou clique de novo.` } }).catch(() => {});
    push('⚠️ Inter: proposta não aberta', `${lead.name}: ${String(d.reason || '').slice(0, 90)}`);
  } else if (d.event === 'step') {
    await prisma.lead.update({ where: { id: leadId }, data: { customFields: { ...cf, _seguirClaimedAt: new Date().toISOString() } } }); // sinal de vida
  }
  return { ok: true };
}

/** Laudo digital enviado → avisa o cliente (Fabio 14/11: "quando chegar o link ele vai preencher sozinho e avisar a cliente"). Só com a IA do card ligada; conversa fechada →
 *  template de atualização e o aviso sai quando ele responder. Uma vez por laudo. */
export function textoLaudoEnviado(nome: string): string {
  return `${nome ? `${nome}, ` : ''}${nome ? 'o' : 'O'} banco mandou o formulário de avaliação do seu apartamento e a gente já preencheu e enviou, com as informações que você passou. 😊 Agora é com a engenharia do banco: o laudo costuma sair em até 4 dias úteis, e eu te aviso por aqui assim que tiver o retorno.`;
}
async function avisarClienteLaudoEnviado(accountId: string, leadId: string): Promise<void> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { name: true, aiAutoReplyActive: true, customFields: true } });
  const cf = (lead?.customFields || {}) as Record<string, any>;
  if (!lead || !lead.aiAutoReplyActive || cf._autoPaused || cf._laudoAvisadoAt) return;
  const { callableFirstName } = require('../lib/text') as typeof import('../lib/text');
  const nome = callableFirstName(cf.falando_com, cf.nome_social_1, cf.participante_1, lead.name) || '';
  const texto = textoLaudoEnviado(nome);
  const marca = () => prisma.$executeRaw`UPDATE "Lead" SET "customFields" = jsonb_set(COALESCE("customFields", '{}'::jsonb), '{_laudoAvisadoAt}', to_jsonb(${new Date().toISOString()}::text), true) WHERE id = ${leadId}`;
  const { whatsappWindowOpen } = require('./approval-notice.service') as typeof import('./approval-notice.service');
  const msg = require('./message.service') as typeof import('./message.service');
  if (await whatsappWindowOpen(leadId)) {
    const r = await msg.sendOutboundWhatsApp({ accountId, leadId, content: texto });
    if (r.success) { await marca(); await prisma.note.create({ data: { leadId, type: 'COMMENT', content: '📨 Avisei o cliente de que o laudo digital foi preenchido e enviado ao banco.' } }).catch(() => {}); }
    return;
  }
  const { templateAtualizacaoDoLead } = require('./template-atualizacao') as typeof import('./template-atualizacao');
  const t = await msg.sendOutboundWhatsAppTemplate({ accountId, leadId, ...(await templateAtualizacaoDoLead(leadId, nome || 'cliente')) });
  if (!t.success) { await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `⚠️ Laudo enviado, mas a conversa está fechada e o template não saiu (${t.error}): avise o cliente. Texto pronto:\n“${texto}”` } }).catch(() => {}); return; }
  const { queueOnReply } = require('./reply-pending.service') as typeof import('./reply-pending.service');
  await queueOnReply(prisma as any, { leadId, label: 'laudo enviado', text: texto, noteText: '📨 Laudo enviado: a conversa estava fechada — mandei o template de atualização; o aviso sai quando o cliente responder.' });
  await marca();
}
