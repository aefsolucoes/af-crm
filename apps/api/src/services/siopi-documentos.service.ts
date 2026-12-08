import { prisma } from '../lib/prisma';

/* ── DOCUMENTOS da proposta no SIOPI (Fabio 08/12: "precisamos finalizar a extensão"). O CRM monta o PLANO pela pasta do Drive (qual arquivo vai pra qual pessoa, em que
 * categoria/tipo da CAIXA), a IA lê a data de emissão (obrigatória na tela) e a extensão "SIOPI (A&F)" anexa um por um. Primeiro sempre SÓ CONFERE (preenche e sai sem gravar);
 * gravar usa exatamente o plano conferido e precisa da AUTENTICIDADE que a equipe escolher ("Conferido com o original" ou "Cliente se responsabiliza — MO30595"): é uma
 * declaração pra CAIXA, o CRM nunca escolhe. Um documento por tipo e por pessoa: dois contracheques viram um PDF só. Limite da tela: 4 MB por arquivo. */

type Cf = Record<string, any>;
const MODELO = 'claude-sonnet-5';
export const MAX_KB = 4096;
const norm = (s: unknown) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9 >.-]+/g, ' ').replace(/\s+/g, ' ').trim();
const DATA = /^\d{2}\/\d{2}\/\d{4}$/;

export type Pessoa = { nome: string; cpf: string; papel: 'COMPRADOR' | 'VENDEDOR'; emissaoId?: string | null; casado?: boolean };
export type ArqPlano = { id: string; name: string; mimeType: string; size: number; path: string; createdTime: string };
export type ItemPlano = { chave: string; cpf: string; pessoa: string; papel: string; categoria: string; tipo: string; noTipo: string; grupo: string; arquivos: { id: string; name: string; mimeType: string; size: number }[]; emissao: string | null; alertas: string[]; resultado?: string | null; erro?: string | null };

// Tipos do SIOPI (Novo Documento, 08/12). Proposta Nato Digital: dossiê do comprador (7609) e do vendedor (7611); estado civil do comprador e endereço não têm tipo no dossiê.
type Regra = { grupo: string; re: RegExp; categoria: string; tipo: string; noTipo: string; casal?: boolean; pasta?: RegExp; soUltimo?: boolean };
const ID_RE = /^(CNH|RG|CIN|IDENTIDADE|CARTEIRA (DE IDENTIDADE|NACIONAL|FUNCIONAL)|PASSAPORTE)\b/;
const COMPRADOR: Regra[] = [
  { grupo: 'identidade', re: ID_RE, categoria: '7609', tipo: '10702', noTipo: 'Documento de identificacao proponente' },
  { grupo: 'ficha', re: /^FICHA CADASTRAL CAIXA/, pasta: /FORMULARIOS ASSINADOS$/, categoria: '7609', tipo: '10703', noTipo: 'Ficha Cadastro', soUltimo: true },
  { grupo: 'renda', re: /^(CONTRACHEQUE|HOLERITE|NOTA FISCAL|EXTRATO|PRO ?LABORE|DECORE|COMPROVANTE DE RENDA|EXTRATO DE BENEFICIO)/, categoria: '7609', tipo: '10699', noTipo: 'Comprovante de renda' },
  { grupo: 'ir', re: /^(RECIBO )?(DO |DE )?(IMPOSTO DE RENDA|IRPF|DECLARACAO DE IMPOSTO)/, categoria: '7609', tipo: '10701', noTipo: 'Declaracao de Imposto de Renda PF' },
  { grupo: 'estado civil', re: /^CERTIDAO DE CASAMENTO/, categoria: '16', tipo: '58', noTipo: 'Cópia da certidão de casamento', casal: true },
  { grupo: 'estado civil', re: /^CERTIDAO DE NASCIMENTO/, categoria: '16', tipo: '57', noTipo: 'Cópia da certidão de nascimento' },
  { grupo: 'residência', re: /^COMPROVANTE DE (RESIDENCIA|ENDERECO)/, categoria: '249', tipo: '275', noTipo: 'Comprovante de Endereço' },
];
const VENDEDOR: Regra[] = [
  { grupo: 'identidade', re: ID_RE, categoria: '7611', tipo: '10718', noTipo: 'Documento identificacao vendedor PF' },
  { grupo: 'estado civil', re: /^CERTIDAO DE (CASAMENTO|NASCIMENTO)/, categoria: '7611', tipo: '10715', noTipo: 'Comprovante de estado civil e regime de bens', casal: true },
  { grupo: 'pacto', re: /^(PACTO|ESCRITURA DE PACTO)/, categoria: '7611', tipo: '10719', noTipo: 'Pacto Antenupcial dos Vendedores', casal: true },
];

/** De quem é o arquivo, pelo nome ("CNH JOAO PEDRO.pdf"): os dois primeiros nomes; só o primeiro quando ninguém mais do grupo o tem. Pura. */
export function donoDoArquivo(nomeArquivo: string, pessoas: Pessoa[]): Pessoa | null {
  const n = ` ${norm(nomeArquivo).replace(/\.(PDF|JPE?G|PNG)$/, '').replace(/[.>-]/g, ' ').replace(/\s+/g, ' ')} `;
  const partes = (p: Pessoa) => norm(p.nome).split(' ');
  const dois = pessoas.filter((p) => partes(p).length > 1 && n.includes(` ${partes(p).slice(0, 2).join(' ')} `));
  if (dois.length) return dois.length === 1 ? dois[0] : null;
  const um = pessoas.filter((p) => n.includes(` ${partes(p)[0]} `));
  return um.length === 1 && pessoas.filter((p) => partes(p)[0] === partes(um[0])[0]).length === 1 ? um[0] : null;
}

/** Plano dos documentos pela lista da pasta do Drive. Pura. */
export function planoDeDocumentos(arquivos: ArqPlano[], pessoas: Pessoa[]): { itens: ItemPlano[]; faltando: string[]; fora: string[] } {
  const itens: ItemPlano[] = []; const usados = new Set<string>();
  const validos = arquivos.filter((a) => /^(application\/pdf|image\/(jpeg|png))$/i.test(a.mimeType) && !/ANTIGO/.test(norm(a.path)) && !/^ANTIGO\b/.test(norm(a.name))).sort((a, b) => a.createdTime.localeCompare(b.createdTime));
  for (const papel of ['COMPRADOR', 'VENDEDOR'] as const) {
    const grupo = pessoas.filter((p) => p.papel === papel);
    const pasta = papel === 'COMPRADOR' ? /^COMPRADOR/ : /^VENDEDOR/;
    for (const r of papel === 'COMPRADOR' ? COMPRADOR : VENDEDOR) {
      for (const a of validos.filter((x) => (r.pasta || pasta).test(norm(x.path)) && r.re.test(norm(x.name)))) {
        const dono = donoDoArquivo(a.name, grupo) || (r.casal && grupo.length === 2 ? grupo[0] : grupo.length === 1 ? grupo[0] : null);
        if (!dono) continue;
        usados.add(a.id);
        // Certidão de casamento vale pros dois do casal.
        for (const p of r.casal && /CASAMENTO|PACTO/.test(norm(a.name)) && grupo.length === 2 ? grupo : [dono]) {
          const chave = `${p.cpf.slice(0, 3)}${p.cpf.slice(9)}-${r.tipo}`;
          const f = { id: a.id, name: a.name, mimeType: a.mimeType, size: a.size };
          const ja = itens.find((x) => x.chave === chave);
          if (ja) { if (r.soUltimo) ja.arquivos = [f]; else ja.arquivos.push(f); } else itens.push({ chave, cpf: p.cpf, pessoa: p.nome, papel, categoria: r.categoria, tipo: r.tipo, noTipo: r.noTipo, grupo: r.grupo, arquivos: [f], emissao: null, alertas: [] });
        }
      }
    }
  }
  const faltando: string[] = [];
  for (const p of pessoas) for (const g of p.papel === 'COMPRADOR' ? ['identidade', 'ficha', 'estado civil'] : ['identidade', 'estado civil']) {
    if (!itens.some((i) => i.cpf === p.cpf && i.grupo === g)) faltando.push(`${g === 'ficha' ? 'ficha cadastral assinada' : g} de ${p.nome}`);
  }
  if (!itens.some((i) => i.papel === 'COMPRADOR' && (i.grupo === 'renda' || i.grupo === 'ir'))) faltando.push('comprovante de renda dos compradores');
  if (!itens.some((i) => i.grupo === 'residência')) faltando.push('comprovante de residência dos compradores');
  for (const i of itens) { const kb = Math.round(i.arquivos.reduce((s, f) => s + f.size, 0) / 1024); if (kb > MAX_KB) i.alertas.push(`${kb} KB: passa do limite de ${MAX_KB} KB do SIOPI`); }
  const fora = validos.filter((a) => !usados.has(a.id) && /^(COMPRADOR|VENDEDOR|FORMULARIOS > FORMULARIOS ASSINADOS)/.test(norm(a.path))).map((a) => a.name);
  return { itens, faltando, fora };
}

/** Compradores e vendedores da proposta, com a emissão da identidade que a ficha já tem. */
export function pessoasDosDocumentos(cf: Cf): Pessoa[] {
  const cc = require('./caixa-cadastro.service') as typeof import('./caixa-cadastro.service');
  const { vendedoresDaFicha } = require('./caixa-vendedores.service') as typeof import('./caixa-vendedores.service');
  const mk = (papel: Pessoa['papel']) => (p: any): Pessoa => ({ nome: String(p.nome || '').trim(), cpf: String(p.cpf || '').replace(/\D/g, ''), papel, emissaoId: DATA.test(String(p.identidade?.emissao || '')) ? p.identidade.emissao : null });
  return [...cc.participantesDa(cf).map(mk('COMPRADOR')), ...vendedoresDaFicha(cf).map(mk('VENDEDOR'))].filter((p) => p.cpf.length === 11 && p.nome).filter((p, i, a) => a.findIndex((q) => q.cpf === p.cpf) === i);
}

const SYSTEM = `Você lê UM documento de um processo de financiamento imobiliário e devolve só um JSON: {"dataEmissao":"dd/mm/aaaa" ou null,"titulares":["NOME COMPLETO"],"legivel":true|false}.
dataEmissao = a data em que ESTE documento foi emitido: CNH/RG/CIN = data de emissão/expedição (nunca nascimento, validade ou 1ª habilitação); certidão de casamento/nascimento = a data em que a certidão foi expedida pelo cartório (no fim, perto da assinatura), nunca a do casamento; contracheque = data de pagamento/emissão impressa ou, sem ela, o último dia do mês de referência; nota fiscal = data de emissão; imposto de renda = data da entrega/transmissão do recibo; conta de consumo = data de emissão; formulário assinado = data da assinatura. Não achou escrita no documento = null: nunca deduza nem invente.
titulares = de quem é o documento (certidão de casamento: os dois cônjuges). legivel = false quando não dá pra ler.`;

async function lerDocumento(accountId: string, f: { id: string; mimeType: string }): Promise<{ dataEmissao: string | null; titulares: string[]; legivel: boolean } | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return null;
  const google = await import('./google.service');
  const buf = await google.downloadDriveFile(accountId, f.id, f.mimeType);
  const data = buf.toString('base64');
  const bloco = f.mimeType === 'application/pdf' ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } } : { type: 'image', source: { type: 'base64', media_type: f.mimeType, data } };
  for (let t = 0; t < 2; t++) {
    const res = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }, body: JSON.stringify({ model: MODELO, max_tokens: 1500, system: SYSTEM, messages: [{ role: 'user', content: [bloco, { type: 'text', text: 'Leia o documento e devolva o JSON.' }] }] }) }).catch(() => null);
    if (!res || !res.ok) { console.error('[SIOPI documentos] Anthropic', res?.status); continue; }
    const j = (await res.json()) as { content: { type: string; text?: string }[] };
    try {
      const o = JSON.parse((j.content?.find((b) => b.type === 'text')?.text || '').match(/\{[\s\S]*\}/)?.[0] || '');
      return { dataEmissao: DATA.test(String(o.dataEmissao || '')) ? o.dataEmissao : null, titulares: Array.isArray(o.titulares) ? o.titulares.map(String).slice(0, 4) : [], legivel: o.legivel !== false };
    } catch { /* JSON cortado: tenta de novo */ }
  }
  return null;
}

const ord = (d: string) => d.split('/').reverse().join('');
/** Monta o plano lendo a pasta e os documentos. `emissoes` = datas que a equipe informou (por chave), mandam em tudo. */
export async function montarPlano(accountId: string, cf: Cf, emissoes: Record<string, string> = {}): Promise<{ itens: ItemPlano[]; faltando: string[]; fora: string[] }> {
  const { extractFolderId } = await import('./google.service');
  const { listar } = await import('./drive-de-fora.service');
  const pessoas = pessoasDosDocumentos(cf);
  // Formulário assinado vale pelo id guardado na conferência da assinatura: o organizador de documentos pode ter tirado da pasta e trocado o nome (Fernanda 26/11: a ficha
  // assinada virou "AUTORIZACAO SCR BACEN …" em COMPRADOR).
  const assinados = new Map(Object.values((cf._caixaAssinaturas?.assinados || {}) as Record<string, any>).filter((a) => a?.arquivoId && a?.nome).map((a) => [String(a.arquivoId), String(a.nome)]));
  const lista = (await listar(accountId, extractFolderId(String(cf.link_pasta_drive || '')))).map((a) => (assinados.has(a.id) ? { ...a, name: assinados.get(a.id)!, path: 'FORMULARIOS > FORMULARIOS ASSINADOS' } : a));
  const plano = planoDeDocumentos(lista, pessoas);
  const hoje = ord(new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }));
  const arqs = [...new Map(plano.itens.flatMap((i) => i.arquivos).map((f) => [f.id, f])).values()];
  const lidos = new Map<string, Awaited<ReturnType<typeof lerDocumento>>>();
  for (let i = 0; i < arqs.length; i += 4) await Promise.all(arqs.slice(i, i + 4).map(async (f) => { lidos.set(f.id, await lerDocumento(accountId, f).catch((e) => { console.error('[SIOPI documentos]', f.name, e?.message); return null; })); }));
  for (const it of plano.itens) {
    const ls = it.arquivos.map((f) => ({ f, l: lidos.get(f.id) || null }));
    const p = pessoas.find((x) => x.cpf === it.cpf);
    const datas = ls.map((x) => x.l?.dataEmissao).filter((d): d is string => !!d && ord(d) <= hoje).sort((a, b) => ord(b).localeCompare(ord(a)));
    const daFicha = it.grupo === 'identidade' ? p?.emissaoId || null : null;
    it.emissao = DATA.test(String(emissoes[it.chave] || '')) ? emissoes[it.chave] : datas[0] || daFicha;
    if (!emissoes[it.chave] && daFicha && datas[0] && daFicha !== datas[0]) it.alertas.push(`emissão: li ${datas[0]} no documento e a ficha diz ${daFicha}`);
    if (!it.emissao) it.alertas.push('sem a data de emissão (informe a data)');
    for (const { f, l } of ls) {
      if (!l) it.alertas.push(`não consegui ler ${f.name}`);
      else if (!l.legivel) it.alertas.push(`${f.name} está difícil de ler`);
      else if (p && l.titulares.length && !l.titulares.some((t) => norm(t).split(' ')[0] === norm(p.nome).split(' ')[0])) it.alertas.push(`${f.name} parece ser de ${l.titulares.join(' e ')}`);
    }
  }
  return plano;
}

/** Arquivo do item do plano pra extensão anexar (vários do mesmo tipo = um PDF só). Só arquivos que estão no plano do card. */
export async function arquivoDoPlano(accountId: string, leadId: string, chave: string): Promise<{ nome: string; mimeType: string; base64: string } | null> {
  const l = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { customFields: true } });
  const it = ((((l?.customFields || {}) as Cf)._siopiProposta?.documentos?.plano || []) as ItemPlano[]).find((x) => x.chave === chave);
  if (!it?.arquivos?.length) return null;
  const google = await import('./google.service');
  const nome = norm(`${it.noTipo.slice(0, 40)} ${it.pessoa.split(' ').slice(0, 2).join(' ')}`).replace(/[>.]/g, ' ');
  const bufs: { b: Buffer; m: string }[] = [];
  for (const f of it.arquivos) bufs.push({ b: await google.downloadDriveFile(accountId, f.id, f.mimeType), m: f.mimeType });
  if (bufs.length === 1) return { nome: `${nome}.${bufs[0].m === 'application/pdf' ? 'pdf' : bufs[0].m === 'image/png' ? 'png' : 'jpg'}`, mimeType: bufs[0].m, base64: bufs[0].b.toString('base64') }; // assinado pelo gov.br vai como está
  const { PDFDocument } = await import('pdf-lib');
  const out = await PDFDocument.create();
  for (const { b, m } of bufs) {
    if (m === 'application/pdf') { const src = await PDFDocument.load(b, { ignoreEncryption: true }); (await out.copyPages(src, src.getPageIndices())).forEach((p) => out.addPage(p)); } else {
      const img = m === 'image/png' ? await out.embedPng(b) : await out.embedJpg(b); const k = Math.min(1, 800 / img.height, 560 / img.width);
      const pg = out.addPage([595, 842]); pg.drawImage(img, { x: (595 - img.width * k) / 2, y: (842 - img.height * k) / 2, width: img.width * k, height: img.height * k });
    }
  }
  return { nome: `${nome}.pdf`, mimeType: 'application/pdf', base64: Buffer.from(await out.save()).toString('base64') };
}
