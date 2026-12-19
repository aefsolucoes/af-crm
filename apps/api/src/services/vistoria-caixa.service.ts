import { prisma } from '../lib/prisma';
import { sendPushToAccount } from './push.service';
import { pedirContatoVistoria } from './vistoria-creditas.service';
import { arquivosDoImovel, moverParaVistoria } from './vistoria-inter.service';
import { agendarLaudoCaixa, proximoHorarioLaudo, quandoBr, ESPERA_LAUDO_MS } from './laudo-caixa.service';

/**
 * VISTORIA DA CAIXA PELO SIOPI (Fabio 06/11: "uma extensão para solicitar a vistoria de um imóvel na CAIXA"; "todo o processo do SIOPI será nessa extensão").
 * Botão "Solicitar vistoria CAIXA" no bloco CAIXA do card → o CRM:
 *  1. lê a certidão de matrícula/ônus (pasta IMOVEL do Drive) + o IPTU e monta a ficha do imóvel (`_vistoriaCaixa.ficha`);
 *  2. confere o contato da vistoria: campo "Contato vistoria" do card → senão lê a conversa (já foi pedido/respondido?) → senão pergunta ao cliente (mesmo fluxo da Creditas);
 *  3. põe na fila da extensão "SIOPI (A&F)" (GET /api/vistoria-caixa/fila): ela CADASTRA o imóvel (Serviços → Cadastro de Imóveis → Individual) e monta a OS de engenharia
 *     até a última tela — e PARA ali (`OS_PRONTA`). A OS só é criada no clique "Enviar OS" (status ENVIAR) — no começo, com a conferência do Fabio.
 * Regras do Fabio (06/11): só os campos obrigatórios; DF não tem número → "0"; área comum 0 quando o documento não traz; descrição IGUAL à certidão + matrícula e cartório;
 * cartório pela pesquisa do SIOPI (UF + cidade); OS: FH = finalidade 1 (Avaliação Financiamento Habitacional), HE = 4 (Avaliação Garantia Empréstimos); Laudo Simplificado;
 * valor = "Valor do crédito" do card; atribuição A413-F30-P171 (220); deslocamento Terrestre; motivo "FINANCIAMENTO HABITACIONAL".
 */

type Io = { to: (room: string) => { emit: (event: string, payload: unknown) => void } } | null | undefined;
type Estado = 'LENDO' | 'AGUARDANDO_CONTATO' | 'IMOVEL' | 'CADASTRANDO' | 'FILA' | 'RODANDO' | 'OS_PRONTA' | 'ENVIAR' | 'ENVIANDO' | 'DOCUMENTOS' | 'ANEXANDO' | 'TAXA_PRONTA' | 'TAXA' | 'EMITINDO' | 'BOLETO' | 'BAIXANDO_BOLETO' | 'ENVIADA' | 'PAGO' | 'ABRINDO_OS' | 'OS_ABERTA' | 'ABRIR_OS_ERRO' | 'JA_TEM_OS' | 'OUTRO_CCA' | 'ERRO';

const MODELO = 'claude-sonnet-5';
const LEASE_MS = 20 * 60_000;
const MAX_PDF = 20_000_000;

const SYSTEM_IMOVEL = `Você lê a CERTIDÃO DE MATRÍCULA / CERTIDÃO DE ÔNUS de um imóvel (às vezes junto vem um documento do IPTU do mesmo imóvel) para cadastrar o imóvel no SIOPI da CAIXA.
Extraia SÓ o que está escrito — nunca invente. Campo que os documentos não mostram = null. Responda APENAS um JSON:
{
 "matricula": "só os dígitos do número da matrícula (14.421 → 14421)",
 "livro": "número do livro (\\"Livro 2 - Registro Geral\\" → \\"2\\")",
 "cartorio": { "nome": "nome do cartório EXATAMENTE como no cabeçalho", "ordinal": número do ofício/serviço (\\"4º Ofício\\" → 4; sem número → null), "cidade": "cidade/comarca do cartório", "uf": "UF" },
 "descricao": "o parágrafo que DESCREVE o imóvel, palavra por palavra como está na certidão (o texto depois de \\"IMÓVEL:\\" até antes de \\"Proprietário\\"/\\"Proprietária\\"/\\"Registro anterior\\"); mantenha maiúsculas/minúsculas, aspas e pontuação",
 "tipo": "APARTAMENTO" | "CASA" | "TERRENO" | "SALA" | "LOJA" | "GALPAO" | "OUTRO" (o estado ATUAL: averbação de construção de casa num terreno → CASA),
 "areaPrivativa": número em m² (apartamento/sala: área privativa ou útil da unidade; casa: área construída averbada; terreno: área do terreno),
 "areaComum": número em m² ou null, "areaTerreno": número em m² ou null, "fracaoIdeal": "texto" ou null,
 "endereco": { "logradouro": "como nos Correios, sem o bloco/unidade (\\"QI 10\\", \\"Rua das Flores\\", \\"Avenida Brasil\\")", "numero": "número da porta ou null", "bloco": "letra/número do bloco ou null", "unidade": "apartamento/sala/lote ou null", "bairro": "bairro/setor", "cidade": "cidade", "uf": "UF", "cep": "só se escrito" },
 "inscricaoMunicipal": "inscrição do IPTU, se algum documento trouxer",
 "condominio": true se é unidade em condomínio/prédio (apartamento, sala, loja em prédio), senão false,
 "problemas": ["o que impede o cadastro: ilegível, mais de um imóvel, matrícula encerrada etc."]
}`;

const SYSTEM_CONTATO = `Você lê a conversa de WhatsApp entre a equipe de uma correspondente bancária e o cliente. Responda APENAS um JSON:
{ "perguntado": true se a equipe/IA já perguntou quem acompanha (ou o contato para) a vistoria do imóvel,
  "contato": { "nome": "...", "telefone": "só dígitos com DDD" } se o cliente (ou a equipe) já disse quem acompanha a vistoria — "pode ser eu" = o próprio cliente; senão null }
Use só o que está na conversa. Telefone que não aparece = null.`;

async function chamarIA(system: string, content: any[], maxTokens: number, modelo = MODELO): Promise<any | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return null;
  for (let tentativa = 0; tentativa < 2; tentativa++) {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: modelo, max_tokens: maxTokens, system, messages: [{ role: 'user', content }] }),
    }).catch(() => null);
    if (!res || !res.ok) { console.error('[Vistoria CAIXA] Anthropic', res?.status, res ? (await res.text()).slice(0, 200) : ''); continue; }
    const data = (await res.json()) as { content: { type: string; text?: string }[] };
    const raw = data.content?.find((b) => b.type === 'text')?.text || '';
    try { return JSON.parse(raw.match(/\{[\s\S]*\}/)?.[0] || ''); } catch { /* JSON cortado: tenta de novo */ }
  }
  return null;
}

const semAcento = (s: unknown) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '');
// O card guarda número com PONTO decimal ("292998.84"); documento/IA pode mandar no formato BR ("1.234,56"). Só com vírgula o ponto é milhar.
const num = (v: unknown) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  let t = String(v ?? '').replace(/[^\d.,-]/g, '');
  if (!t) return null;
  if (t.includes(',')) t = t.replace(/\./g, '').replace(',', '.');
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
};
const brlSemSimbolo = (v: unknown) => { const n = num(v); return n && n > 0 ? n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : ''; };
const area4 = (v: unknown) => { const n = num(v); return (n && n > 0 ? n : 0).toLocaleString('pt-BR', { minimumFractionDigits: 4, maximumFractionDigits: 4, useGrouping: false }); };
const fmtMatricula = (m: string) => Number(m).toLocaleString('pt-BR');

async function gravar(leadId: string, patch: Record<string, any>): Promise<Record<string, any>> {
  const fresh = ((await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true } }))?.customFields || {}) as Record<string, any>;
  const atual = { ...(fresh._vistoriaCaixa || {}), ...patch, atualizadoEm: new Date().toISOString() };
  await prisma.lead.update({ where: { id: leadId }, data: { customFields: { ...fresh, _vistoriaCaixa: atual } } });
  return atual;
}
async function nota(leadId: string, content: string, userId?: string | null) {
  await prisma.note.create({ data: { leadId, type: 'COMMENT', content, ...(userId ? { userId } : {}) } }).catch(() => {});
}
async function push(accountId: string, leadId: string, title: string, body: string) {
  await sendPushToAccount(accountId, { title, body, leadId }).catch(() => {});
}

/** Certidão de matrícula/ônus (+ IPTU) da pasta IMOVEL → ficha do imóvel. */
async function lerFichaImovel(accountId: string, cf: Record<string, any>): Promise<{ ficha: any } | { erro: string }> {
  const arquivos = await arquivosDoImovel(accountId, cf);
  const nomeTipo = (n: string) => semAcento(n).toUpperCase();
  const certidao = arquivos.find((f) => /CERTIDAO DE ONUS|MATRICULA|INTEIRO TEOR/.test(nomeTipo(f.name)) && !/ 2\.PDF$/.test(nomeTipo(f.name)));
  if (!certidao) return { erro: 'Não achei a certidão de matrícula/ônus na pasta IMOVEL do Drive do cliente.' };
  const iptu = arquivos.find((f) => /IPTU|CADASTRO IMOBILIARIO/.test(nomeTipo(f.name)));
  const google = await import('./google.service');
  const content: any[] = [];
  for (const f of [certidao, iptu].filter(Boolean) as typeof arquivos) {
    try {
      if (f.mimeType === 'application/pdf' && (f.size || 0) <= MAX_PDF) {
        const buf = await google.downloadDriveFile(accountId, f.id, f.mimeType);
        content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: buf.toString('base64') } });
      } else {
        const texto = await google.ocrDriveFileToText(accountId, f.id);
        if (texto.trim()) content.push({ type: 'text', text: texto.slice(0, 120_000) });
      }
      content.push({ type: 'text', text: `Arquivo acima: ${f.path} > ${f.name}` });
    } catch (e: any) { console.error('[Vistoria CAIXA] download', f.name, e?.message); }
  }
  if (!content.length) return { erro: 'Não consegui abrir a certidão do imóvel no Drive.' };
  const ficha = await chamarIA(SYSTEM_IMOVEL, content, 6000);
  if (!ficha?.matricula || !ficha?.descricao) return { erro: 'Não consegui ler a matrícula e a descrição do imóvel na certidão.' };
  ficha.arquivo = certidao.name;
  ficha.arquivoId = certidao.id; // a extensão anexa esse arquivo na OS ("Incluir Documentos" → Certidão da Matrícula)
  ficha.arquivoMime = certidao.mimeType;
  return { ficha };
}

/** CEP pelo endereço (ViaCEP): a QI do DF tem um CEP por bloco/conjunto — escolhe o do bloco. */
async function cepDoImovel(ficha: any, cf: Record<string, any>): Promise<string | null> {
  const doc = String(ficha?.endereco?.cep || cf.imovel_cep || '').replace(/\D/g, '');
  if (doc.length === 8) return doc;
  const e = ficha?.endereco || {};
  const uf = String(e.uf || ficha?.cartorio?.uf || '').toUpperCase();
  const cidade = uf === 'DF' ? 'Brasilia' : semAcento(e.cidade || '');
  const logr = String(e.logradouro || '').trim();
  if (!uf || !cidade || logr.length < 3) return null;
  try {
    // ViaCEP às vezes não responde do servidor (06/11, 2ª leitura da Fernanda): tenta 3x; sem CEP a extensão procura pelo navegador.
    let lista: { cep: string; logradouro: string; complemento: string; bairro: string }[] = [];
    for (let i = 0; i < 3 && !lista.length; i++) {
      try {
        const r = await fetch(`https://viacep.com.br/ws/${encodeURIComponent(uf)}/${encodeURIComponent(cidade)}/${encodeURIComponent(logr.replace(/([A-Za-z])-(\d)/g, '$1 $2'))}/json/`, { signal: AbortSignal.timeout(12000) });
        const j = await r.json();
        if (Array.isArray(j)) lista = j;
      } catch { await new Promise((ok) => setTimeout(ok, 1500)); }
    }
    if (!Array.isArray(lista) || !lista.length) return null;
    const norm = (s: string) => semAcento(s).toUpperCase().replace(/\s+/g, ' ').trim();
    const bairro = norm(String(e.bairro || '').split(/[\/,-]/).pop() || '');
    const doBairro = lista.filter((x) => !bairro || norm(x.bairro).includes(bairro) || bairro.includes(norm(x.bairro)));
    const base = doBairro.length ? doBairro : lista;
    const bloco = String(e.bloco || '').trim();
    const comBloco = bloco ? base.find((x) => new RegExp(`\\b(BLOCO|CONJUNTO|CONJ\\.?)\\s+${bloco.toUpperCase()}\\b`).test(norm(`${x.logradouro} ${x.complemento}`))) : null;
    const exato = base.find((x) => norm(x.logradouro) === norm(logr) || norm(x.logradouro).endsWith(` ${norm(logr)}`));
    return String((comBloco || exato || (base.length === 1 ? base[0] : null))?.cep || '').replace(/\D/g, '') || null;
  } catch { return null; }
}

/** CPF do tomador: card (cpf_1) → 1º participante da ficha de cadastro (12/11, Windson: o CPF só estava na ficha e a OS parou em "não achou o cliente pelo CPF"). */
function cpfTomador(cf: Record<string, any>): string {
  const doCard = String(cf.cpf_1 || '').replace(/\D/g, '');
  if (doCard.length === 11) return doCard;
  const ps: any[] = Array.isArray(cf._fichaCadastral?.participantes) ? cf._fichaCadastral.participantes : [];
  const p1 = ps.find((x, i) => (Number(x?.ordem) || i + 1) === 1) || {};
  return String(p1.cpf || '').replace(/\D/g, '');
}

/** "Contato vistoria" do card → { nome, telefone }. Sem telefone = incompleto. Mesma leitura de todos os bancos (vistoria-contato.partirContato: "o próprio cliente" usa o
 *  nome e o telefone do card) — aqui o nome vai sem parênteses e com até 44 letras (campo do SIOPI). */
function partirContato(texto: string, cf?: Record<string, any> | null, cliente?: { nome?: string | null; telefone?: string | null } | null): { nome: string; telefone: string } | null {
  const vc = require('./vistoria-contato.service') as typeof import('./vistoria-contato.service');
  const c = vc.partirContato(texto, cf ? vc.clienteDoCard(cf, cliente) : cliente);
  if (!c) return null;
  const limpa = (s: string) => s.replace(/[\-–—:|,;/()]+/g, ' ').replace(/\s+/g, ' ').trim();
  const nome = limpa(c.nome.replace(/\([^)]*\)/g, ' ')) || limpa(c.nome); // "Lorena (o próprio cliente)" → "Lorena"; "(vendedor)" some
  return nome ? { nome: nome.slice(0, 44), telefone: c.telefone } : null;
}

/** Lê a conversa antes de perguntar (Fabio 06/11: "o CRM também lê a conversa antes para verificar se já não foi pedido isso"). */
async function contatoDaConversa(leadId: string, cf: Record<string, any>, nomeCliente: string, foneCliente: string): Promise<{ perguntado: boolean; contato: { nome: string; telefone: string } | null }> {
  const msgs = await prisma.message.findMany({ where: { leadId, channel: 'WHATSAPP', callWaCallId: null }, orderBy: { createdAt: 'desc' }, take: 80, select: { direction: true, content: true, createdAt: true } });
  if (!msgs.length) return { perguntado: false, contato: null };
  const texto = msgs.reverse().map((m) => `[${m.createdAt.toISOString().slice(0, 16).replace('T', ' ')}] ${m.direction === 'INBOUND' ? 'CLIENTE' : 'EQUIPE'}: ${String(m.content || '').slice(0, 500)}`).join('\n');
  const r = await chamarIA(SYSTEM_CONTATO, [{ type: 'text', text: `Cliente: ${nomeCliente} (telefone ${foneCliente || 'não informado'})\n\n${texto}` }], 600);
  const c = r?.contato;
  const tel = String(c?.telefone || '').replace(/\D/g, '') || (c?.nome && semAcento(c.nome).toUpperCase().includes(semAcento(nomeCliente).toUpperCase().split(' ')[0]) ? foneCliente : '');
  return { perguntado: !!r?.perguntado, contato: c?.nome && tel.length >= 10 ? { nome: String(c.nome).slice(0, 44), telefone: tel } : null };
}

const ehHE = (dep: string) => /home|garantia/i.test(dep || '');

/** Ficha do imóvel + card → o que a extensão preenche no SIOPI (só os obrigatórios). */
function montarDadosSiopi(ficha: any, cf: Record<string, any>, cep: string | null, he: boolean) {
  const e = ficha.endereco || {};
  const tipo = String(ficha.tipo || '').toUpperCase();
  const construcao = { APARTAMENTO: 1, CASA: 2, TERRENO: 7, SALA: 9, LOJA: 10 }[tipo as 'CASA'] || (ficha.condominio ? 6 : 4);
  const tipoImovel = tipo === 'TERRENO' ? 3 : /SALA|LOJA|GALPAO/.test(tipo) ? 2 : 1;
  const uf = String(e.uf || ficha.cartorio?.uf || '').toUpperCase();
  const cidadeCartorio = String(ficha.cartorio?.cidade || e.cidade || '');
  const descricao = `${String(ficha.descricao).trim().replace(/\s+/g, ' ')}${/[.]$/.test(String(ficha.descricao).trim()) ? '' : '.'} Matrícula nº ${fmtMatricula(ficha.matricula)} do ${String(ficha.cartorio?.nome || 'cartório de registro de imóveis').trim()}, Livro ${ficha.livro || '2'}.`;
  return {
    imovel: {
      matricula: String(ficha.matricula).replace(/\D/g, ''),
      livro: String(ficha.livro || '2').replace(/\D/g, '') || '2',
      cartorio: { uf: String(ficha.cartorio?.uf || uf).toUpperCase(), cidade: uf === 'DF' ? 'BRASILIA' : semAcento(cidadeCartorio).toUpperCase(), ordinal: ficha.cartorio?.ordinal ?? null, nome: ficha.cartorio?.nome || '' },
      cep,
      logradouro: e.logradouro || '',
      bloco: e.bloco || '',
      bairro: e.bairro || '',
      uf,
      municipio: uf === 'DF' ? 'BRASILIA' : semAcento(e.cidade || '').toUpperCase(),
      numero: String(e.numero || '').replace(/\D/g, '').slice(0, 5) || '0', // DF não tem número → 0 (Fabio 06/11)
      areaPrivativa: area4(ficha.areaPrivativa),
      areaComum: area4(ficha.areaComum), // sem área comum no documento → 0 (Fabio 06/11)
      descricao,
      tipoImovel,
      categoria: 2, // Usado
      construcao,
      valorCompraVenda: brlSemSimbolo(cf.valor_imovel),
      implantacao: ficha.condominio ? 1 : 2,
      testada: '0,00',
      conservacaoCondominio: 1,
      uniao: 'N',
    },
    os: {
      finalidade: he ? 4 : 1, // HE = Avaliação Garantia Empréstimos; FH = Avaliação Financiamento Habitacional (Fabio 06/11)
      peca: 1, // Laudo Simplificado
      valor: brlSemSimbolo(cf.valor_credito),
      atribuicao: 220, // A413 - F30 - P171 - Avaliação Finan. Habitacional
      laudoLinha: 42, // 042 - Valor de Mercado (obrigatório; a confirmar com o Fabio)
      deslocamento: 1, // Terrestre
      motivo: 'FINANCIAMENTO HABITACIONAL',
    },
  };
}

/** Botão "Solicitar vistoria CAIXA". Responde na hora; a leitura da certidão segue em segundo plano. */
/** Cliente TROCOU DE IMÓVEL depois da vistoria pedida (Fabio 10/11, Fernanda: não pagou o boleto e achou outro imóvel): a vistoria anterior (OS, código do
 *  imóvel, boleto, ficha) vai pro histórico `anteriores` e a nova começa do zero — sem o CEP do imóvel antigo (`imovel_cep`). A certidão do imóvel novo
 *  tem que estar na pasta IMOVEL (a do antigo vai pra DESNECESSARIO). Pura (testável): devolve o `_vistoriaCaixa` novo. */
export function vistoriaDoImovelNovo(vc: Record<string, any>, agora: string): Record<string, any> {
  const anterior = {
    status: vc.status || null, os: vc.os || null, codigoImovel: vc.codigoImovel || null, pedidoEm: vc.pedidoEm || null,
    boleto: vc.boleto ? { titulo: vc.boleto.titulo || null, enviadoEm: vc.boleto.enviadoEm || null } : null,
    imovel: vc.ficha ? { matricula: vc.ficha.matricula || null, descricao: String(vc.ficha.descricao || '').slice(0, 300) } : null,
    contato: vc.contato || null, trocadoEm: agora, motivo: 'cliente trocou de imóvel',
  };
  return { anteriores: [...(Array.isArray(vc.anteriores) ? vc.anteriores : []), anterior].slice(-5) };
}

export async function solicitarVistoriaCaixa(accountId: string, leadId: string, user: { id: string; nome: string }, io?: Io, opts: { novoImovel?: boolean; semPerguntarContato?: boolean } = {}): Promise<{ erro: string } | { mensagem: string }> {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { customFields: true } });
  if (!lead) return { erro: 'Card não encontrado' };
  const cf = (lead.customFields || {}) as Record<string, any>;
  const vc = cf._vistoriaCaixa || {};
  if (['LENDO', 'IMOVEL', 'CADASTRANDO', 'FILA', 'RODANDO', 'ENVIAR', 'ENVIANDO', 'DOCUMENTOS', 'ANEXANDO', 'TAXA', 'EMITINDO', 'BOLETO', 'BAIXANDO_BOLETO'].includes(vc.status)) return { erro: 'A vistoria da CAIXA deste cliente já está em andamento.' };
  if (!opts.novoImovel && (vc.status === 'ENVIADA' || vc.status === 'TAXA_PRONTA')) return { erro: `A vistoria da CAIXA já foi solicitada${vc.os?.numero ? ` (OS ${vc.os.numero})` : ''}. Se o cliente trocou de imóvel, use "Imóvel trocado: nova vistoria".` };
  // Parou DEPOIS de criar a OS (Marcos 19/11): pedir de novo retoma do anexo da certidão + taxa — não relê nem abre outra OS.
  if (!opts.novoImovel && vc.status === 'ERRO' && vc.os?.numero && vc.codigoImovel) {
    await gravar(leadId, { status: 'DOCUMENTOS', erro: null, leaseAt: null, tentativasAnexo: 0 });
    await nota(leadId, `🏠 Vistoria CAIXA retomada por ${user.nome}: a OS ${vc.os.numero} já existe — a extensão anexa a certidão, emite a taxa e manda o boleto ao cliente.`, user.id);
    return { mensagem: `A OS ${vc.os.numero} já existe: a extensão retoma do anexo da certidão e da taxa.` };
  }
  if (!String(cf.link_pasta_drive || '').trim()) return { erro: 'O card não tem a pasta do Drive (a certidão do imóvel fica na pasta IMOVEL).' };
  if (!brlSemSimbolo(cf.valor_credito)) return { erro: 'Preencha o "Valor do crédito" do card (vai como valor proposto a financiar).' };
  if (!brlSemSimbolo(cf.valor_imovel)) return { erro: 'Preencha o "Valor do imóvel" do card (vai como valor de compra e venda).' };
  if (opts.novoImovel && vc.status) {
    const agora = new Date().toISOString();
    const fresh = ((await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true } }))?.customFields || {}) as Record<string, any>;
    const { imovel_cep: _cepAntigo, ...resto } = fresh;
    await prisma.lead.update({ where: { id: leadId }, data: { customFields: { ...resto, _vistoriaCaixa: vistoriaDoImovelNovo(fresh._vistoriaCaixa || vc, agora) } } });
    await nota(leadId, `🏠 Imóvel trocado (${user.nome}): a vistoria CAIXA anterior${vc.os?.numero ? ` (OS ${vc.os.numero}${vc.codigoImovel ? `, imóvel ${vc.codigoImovel}` : ''})` : ''} foi pro histórico do card; a nova sai da certidão que está na pasta IMOVEL.`, user.id);
  }
  // semPerguntarContato (Fabio 19/11, Marcos: "vou checar quem irá acompanhar a vistoria, enquanto isso cadastra o imóvel"): a equipe preenche o "Contato vistoria"; o CRM não pergunta ao cliente.
  await gravar(leadId, { status: 'LENDO', pedidoEm: new Date().toISOString(), por: user.nome, porId: user.id, erro: null, tentativas: 0, semPerguntarContato: opts.semPerguntarContato === true });
  await nota(leadId, `🏠 Vistoria CAIXA pedida por ${user.nome} — lendo a certidão do imóvel pra cadastrar no SIOPI.`, user.id);
  // Imóvel trocado: antes de ler a certidão, os documentos do imóvel que chegaram antes da vistoria anterior saem da pasta IMOVEL (senão o organizador
  // devolvia a matrícula antiga como "MATRICULA DO IMOVEL" e a leitura pegava o imóvel errado — Fernanda, 10/11).
  const antesDe = opts.novoImovel && vc.pedidoEm ? String(vc.pedidoEm) : null;
  const tirarAntigos = antesDe
    ? (require('./received-docs.service') as typeof import('./received-docs.service')).marcarDocsImovelAntigo(accountId, leadId, antesDe)
      .then((nomes) => (nomes.length ? nota(leadId, `📁 Imóvel trocado: ${nomes.join(', ')} (do imóvel antigo) foram pra DESNECESSARIO com "ANTIGO -" no nome e não voltam pra IMOVEL.`) : undefined))
      .catch((e) => console.error('[Vistoria CAIXA] docs do imóvel antigo:', e?.message))
    : Promise.resolve();
  tirarAntigos.then(() => prepararVistoria(accountId, leadId, user, io)).catch(async (e) => {
    console.error('[Vistoria CAIXA]', leadId, e?.message);
    await gravar(leadId, { status: 'ERRO', erro: e?.message || 'erro ao preparar' });
  });
  return { mensagem: 'Lendo a certidão do imóvel. Em seguida a extensão do SIOPI cadastra o imóvel e prepara a OS da vistoria.' };
}

async function prepararVistoria(accountId: string, leadId: string, user: { id: string; nome: string }, io?: Io): Promise<void> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { name: true, customFields: true, contact: { select: { phone: true } }, pipeline: { select: { department: { select: { name: true } } } } } });
  if (!lead) return;
  const cf = (lead.customFields || {}) as Record<string, any>;
  const lida = await lerFichaImovel(accountId, cf);
  if ('erro' in lida) {
    await gravar(leadId, { status: 'ERRO', erro: lida.erro });
    await nota(leadId, `⚠️ Vistoria CAIXA: ${lida.erro}`);
    await push(accountId, leadId, `🏠 ${lead.name}: vistoria CAIXA parada`, lida.erro);
    return;
  }
  const ficha = lida.ficha;
  const cep = await cepDoImovel(ficha, cf);
  const dados = montarDadosSiopi(ficha, cf, cep, ehHE(lead.pipeline?.department?.name || ''));
  // CEP achado fica no card ("CEP do imóvel"): a próxima leitura usa ele e não depende do ViaCEP.
  if (cep && !String(cf.imovel_cep || '').replace(/\D/g, '')) {
    const fresh = ((await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true } }))?.customFields || {}) as Record<string, any>;
    await prisma.lead.update({ where: { id: leadId }, data: { customFields: { ...fresh, imovel_cep: cep.replace(/^(\d{5})(\d{3})$/, '$1-$2') } } });
  }
  const faltas = [!dados.imovel.logradouro && 'logradouro', !dados.imovel.bairro && 'bairro', !(num(ficha.areaPrivativa) || 0) && 'área do imóvel', ...(Array.isArray(ficha.problemas) ? ficha.problemas : [])].filter(Boolean) as string[];
  await gravar(leadId, { ficha, dados, faltas });
  await nota(leadId, [
    `🏠 Vistoria CAIXA — dados do imóvel lidos da certidão (${ficha.arquivo}):`,
    `Matrícula ${fmtMatricula(ficha.matricula)} • ${ficha.cartorio?.nome || 'cartório?'} • Livro ${dados.imovel.livro}`,
    `Endereço: ${dados.imovel.logradouro}${dados.imovel.bloco ? ` Bloco ${dados.imovel.bloco}` : ''}, ${dados.imovel.bairro} — ${dados.imovel.municipio}/${dados.imovel.uf} • CEP ${cep || '— (a extensão procura pelo endereço, se precisar cadastrar)'}`,
    `Área privativa ${dados.imovel.areaPrivativa} m² • ${String(ficha.tipo || '').toLowerCase()}${ficha.condominio ? ' em condomínio' : ''} • compra e venda R$ ${dados.imovel.valorCompraVenda} • a financiar R$ ${dados.os.valor}`,
    `Descrição: ${dados.imovel.descricao}`,
    faltas.length ? `⚠️ Falta/conferir: ${faltas.join('; ')}` : '',
  ].filter(Boolean).join('\n'));
  if (!dados.imovel.logradouro) {
    await gravar(leadId, { status: 'ERRO', erro: `Falta ${faltas.join(', ')}` });
    await push(accountId, leadId, `🏠 ${lead.name}: vistoria CAIXA parada`, `Falta ${faltas.join(', ')} — preencha "CEP do imóvel" no card e clique de novo.`);
    return;
  }
  await conferirContato(accountId, leadId, user, io);
}

/** Contato da vistoria: card → conversa → pergunta ao cliente. Com contato completo → fila da extensão. */
async function conferirContato(accountId: string, leadId: string, user: { id: string; nome: string } | null, io?: Io): Promise<void> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { name: true, customFields: true, contact: { select: { phone: true } } } });
  if (!lead) return;
  const cf = (lead.customFields || {}) as Record<string, any>;
  let contato = partirContato(cf.contato_vistoria, cf, { nome: lead.name, telefone: lead.contact?.phone });
  if (!contato) {
    const nomeCliente = String(cf.participante_1 || lead.name || '').trim();
    const fone = String(cf.telefone_1 || lead.contact?.phone || '').replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
    const conversa = await contatoDaConversa(leadId, cf, nomeCliente, fone);
    if (conversa.contato) {
      contato = conversa.contato;
      const texto = `${contato.nome} - ${contato.telefone.replace(/^(\d{2})(\d{4,5})(\d{4})$/, '($1) $2-$3')}`;
      const fresh = ((await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true } }))?.customFields || {}) as Record<string, any>;
      if (!String(fresh.contato_vistoria || '').trim()) await prisma.lead.update({ where: { id: leadId }, data: { customFields: { ...fresh, contato_vistoria: texto } } });
      await nota(leadId, `🏠 Contato da vistoria achado na conversa: ${texto} (gravado no campo "Contato vistoria").`);
    } else {
      // Sem contato: o imóvel já é cadastrado no SIOPI enquanto isso (Fabio 19/11: "enquanto isso, cadastra o imóvel") — só a OS espera o contato.
      const vc = cf._vistoriaCaixa || {};
      const espera: Estado = vc.codigoImovel ? 'AGUARDANDO_CONTATO' : 'IMOVEL';
      const imovelTxt = vc.codigoImovel ? '' : ' Enquanto isso a extensão do SIOPI já cadastra o imóvel (ou acha o cadastro dele).';
      if (conversa.perguntado) {
        await gravar(leadId, { status: espera, leaseAt: null });
        await nota(leadId, `🏠 Vistoria CAIXA esperando o contato: o cliente já foi perguntado na conversa e ainda não respondeu quem acompanha a vistoria. Quando o campo "Contato vistoria" for preenchido, a OS sai sozinha.${imovelTxt}`);
        return;
      }
      if (vc.semPerguntarContato) {
        await gravar(leadId, { status: espera, leaseAt: null });
        await nota(leadId, `🏠 Vistoria CAIXA esperando o contato: a equipe vai preencher o campo "Contato vistoria" (nome e telefone) — o CRM não perguntou ao cliente. Com o campo preenchido, a OS sai sozinha.${imovelTxt}`);
        return;
      }
      const r = await pedirContatoVistoria(accountId, leadId, user?.id || '', io as any).catch((e: any) => { console.error('[Vistoria CAIXA] contato', e?.message); return 'erro' as const; });
      await gravar(leadId, { status: espera, leaseAt: null });
      if (r === 'erro') {
        await nota(leadId, `⚠️ Vistoria CAIXA: não consegui perguntar ao cliente quem acompanha a vistoria. Preencha o campo "Contato vistoria" (nome e telefone) — a OS sai sozinha.${imovelTxt}`);
        await push(accountId, leadId, `🏠 ${lead.name}: falta o contato da vistoria`, 'Preencha "Contato vistoria" no card (nome e telefone).');
      }
      return;
    }
  }
  await gravar(leadId, { status: 'FILA', contato, erro: null, leaseAt: null });
}

/** A cada 2 min: quem esperava o contato e já tem → fila; extensão que sumiu no meio (lease vencido) → volta pra fila (até 3x). */
export async function processVistoriaCaixa(io?: Io): Promise<void> {
  const rows = await prisma.$queryRaw<{ id: string; accountId: string; status: string; leaseAt: string | null; tentativas: number | null }[]>`
    SELECT id, "accountId", "customFields"->'_vistoriaCaixa'->>'status' AS status, "customFields"->'_vistoriaCaixa'->>'leaseAt' AS "leaseAt",
           ("customFields"->'_vistoriaCaixa'->>'tentativas')::int AS tentativas
      FROM "Lead" WHERE "customFields"->'_vistoriaCaixa'->>'status' IN ('AGUARDANDO_CONTATO','CADASTRANDO','RODANDO','ENVIANDO','ANEXANDO','EMITINDO','BAIXANDO_BOLETO','ABRINDO_OS')`;
  for (const r of rows) {
    try {
      if (r.status === 'AGUARDANDO_CONTATO') {
        const cf = ((await prisma.lead.findUnique({ where: { id: r.id }, select: { customFields: true } }))?.customFields || {}) as Record<string, any>;
        const contato = partirContato(cf.contato_vistoria, cf);
        if (contato) { await gravar(r.id, { status: 'FILA', contato }); await nota(r.id, `🏠 Contato da vistoria preenchido (${cf.contato_vistoria}) — a vistoria CAIXA entrou na fila da extensão do SIOPI.`); }
        continue;
      }
      if (r.leaseAt && Date.now() - new Date(r.leaseAt).getTime() > LEASE_MS) {
        const tent = (r.tentativas || 0) + 1;
        if (tent >= 3 && r.status === 'ABRINDO_OS') {
          await falhaAbrirOs(r.accountId, r.id, 'a extensão do SIOPI começou 3 vezes e não terminou');
        } else if (tent >= 3) {
          await gravar(r.id, { status: 'ERRO', erro: 'A extensão do SIOPI começou 3 vezes e não terminou.' });
          await nota(r.id, '⚠️ Vistoria CAIXA: a extensão do SIOPI começou 3 vezes e não terminou. Confira o SIOPI aberto no Chrome (login) e clique de novo em "Solicitar vistoria CAIXA".');
          await push(r.accountId, r.id, '🏠 Vistoria CAIXA travou', 'A extensão do SIOPI não terminou — confira o Chrome.');
        } else await gravar(r.id, { status: r.status === 'ENVIANDO' ? 'ENVIAR' : r.status === 'ANEXANDO' ? 'DOCUMENTOS' : r.status === 'EMITINDO' ? 'TAXA' : r.status === 'BAIXANDO_BOLETO' ? 'BOLETO' : r.status === 'CADASTRANDO' ? 'IMOVEL' : r.status === 'ABRINDO_OS' ? 'PAGO' : 'FILA', leaseAt: null, tentativas: tent });
      }
    } catch (e: any) { console.error('[Vistoria CAIXA] poll', r.id, e?.message); }
  }
  await lembrarComprovante(io).catch((e: any) => console.error('[Vistoria CAIXA] lembrete do comprovante', e?.message));
  await laudoDosAntigos().catch((e: any) => console.error('[Vistoria CAIXA] laudo dos antigos', e?.message));
}

/** Boleto mandado ANTES do fluxo do comprovante (18/12) ou OS aberta à mão sem passar pelo CRM: 4 dias depois do boleto a conferência do laudo começa (9h/18h). */
async function laudoDosAntigos(): Promise<void> {
  const limite = new Date(Date.now() - ESPERA_LAUDO_MS).toISOString();
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM "Lead" WHERE status = 'OPEN' AND archived = false
      AND "customFields"->'_vistoriaCaixa'->>'status' IN ('ENVIADA','PAGO','ABRIR_OS_ERRO','OS_ABERTA')
      AND "customFields"->'_laudoCaixa' IS NULL
      AND COALESCE("customFields"->'_vistoriaCaixa'->>'codigoImovel', '') <> ''
      AND COALESCE("customFields"->'_vistoriaCaixa'->'boleto'->>'baixadoEm', "customFields"->'_vistoriaCaixa'->>'atualizadoEm', '') <= ${limite}
    LIMIT 20`;
  for (const { id } of rows) await agendarLaudoCaixa(id, new Date());
}

const TEXTO_LEMBRETE_COMPROVANTE = 'Oi! Conseguiu pagar o boleto da vistoria do imóvel? Se já pagou, me manda o comprovante por aqui, por favor, que a gente libera a vistoria.';
/** Fabio 18/12: "o CRM precisa verificar isso com o cliente com o comprovante de pagamento". Boleto enviado há 2 dias e o comprovante não veio → pergunta UMA vez
 *  (09h–19h, conversa aberta); conversa fechada → avisa a equipe pra perguntar. */
async function lembrarComprovante(io?: Io): Promise<void> {
  const h = new Date(Date.now() - 3 * 3600_000).getUTCHours();
  if (h < 9 || h >= 19) return;
  const doisDias = new Date(Date.now() - 2 * 24 * 3600_000).toISOString();
  const dezDias = new Date(Date.now() - 10 * 24 * 3600_000).toISOString();
  const rows = await prisma.$queryRaw<{ id: string; accountId: string; name: string }[]>`
    SELECT id, "accountId", name FROM "Lead" WHERE status = 'OPEN' AND archived = false
      AND "customFields"->'_vistoriaCaixa'->>'status' = 'ENVIADA'
      AND "customFields"->'_vistoriaCaixa'->'lembreteComprovanteEm' IS NULL
      AND "customFields"->'_laudoCaixa' IS NULL
      AND COALESCE("customFields"->'_vistoriaCaixa'->'boleto'->>'enviadoEm', '') BETWEEN ${dezDias} AND ${doisDias}
    LIMIT 5`;
  for (const r of rows) {
    await gravar(r.id, { lembreteComprovanteEm: new Date().toISOString() });
    const { whatsappWindowOpen } = require('./approval-notice.service') as typeof import('./approval-notice.service');
    if (await whatsappWindowOpen(r.id)) {
      const { sendOutboundWhatsApp } = require('./message.service') as typeof import('./message.service');
      const out = await sendOutboundWhatsApp({ accountId: r.accountId, leadId: r.id, content: TEXTO_LEMBRETE_COMPROVANTE, io: io as any }).catch((e: any) => ({ success: false, error: e?.message }));
      if ((out as any)?.success) { await nota(r.id, '🧾 Boleto da vistoria CAIXA enviado há 2 dias e o comprovante não chegou — perguntei ao cliente se pagou e pedi o comprovante.'); continue; }
    }
    await nota(r.id, '🧾 Boleto da vistoria CAIXA enviado há 2 dias e o comprovante não chegou. A conversa está fechada: pergunte ao cliente se pagou e peça o comprovante (ou clique em "Pagamento confirmado" no bloco CAIXA).');
    await push(r.accountId, r.id, `🧾 ${r.name}: comprovante da vistoria`, 'Boleto enviado há 2 dias e o comprovante não veio — pergunte ao cliente.');
  }
}

/** Fila da extensão: o próximo card em FILA/ENVIAR — cadastra o imóvel, CRIA a OS, anexa a certidão, emite a taxa e manda o boleto ao cliente.
 *  Fabio 12/11: "sempre que a extensão é acionada ela vai até o final e encaminha o boleto ao cliente" (antes FILA parava na OS pronta, sem enviar). */
export async function proximaVistoriaCaixa(accountId: string): Promise<any | null> {
  const agora = new Date().toISOString();
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM "Lead" WHERE "accountId" = ${accountId} AND status <> 'LOST' AND ( -- card em Perdidos: a extensão não faz nada dele (Fabio 19/12)
        "customFields"->'_vistoriaCaixa'->>'status' IN ('FILA','ENVIAR','DOCUMENTOS','TAXA','BOLETO','IMOVEL')
        OR ("customFields"->'_vistoriaCaixa'->>'status' = 'PAGO' AND COALESCE("customFields"->'_vistoriaCaixa'->>'proximaEm', '') <= ${agora}))
     ORDER BY ("customFields"->'_vistoriaCaixa'->>'status' <> 'FILA') DESC, "updatedAt" ASC LIMIT 1`;
  if (!rows.length) return null;
  const lead = await prisma.lead.findUnique({ where: { id: rows[0].id }, select: { id: true, name: true, customFields: true } });
  if (!lead) return null;
  const cf = (lead.customFields || {}) as Record<string, any>;
  const vc = cf._vistoriaCaixa || {};
  // Boleto PAGO (Fabio 18/12): a extensão abre a OS no SIOPI — imóvel → Novo → "Continuar OS" → Taxa EXISTENTE (a do boleto pago) → Concluir.
  if (vc.status === 'PAGO') {
    await gravar(lead.id, { status: 'ABRINDO_OS', leaseAt: new Date().toISOString() });
    return { leadId: lead.id, leadName: lead.name, modo: 'ABRIR_OS', codigoImovel: vc.codigoImovel || null, tituloBoleto: vc.boleto?.titulo || null, valorTaxa: vc.boleto?.valor || null, os: { registro: vc.os?.numero || '', sqncl: vc.os?.sqncl || '' } };
  }
  // IMOVEL (Fabio 19/11): só cadastrar/achar o imóvel no SIOPI — o contato da vistoria ainda não chegou, a OS espera.
  const soImovel = vc.status === 'IMOVEL';
  const enviar = vc.status === 'ENVIAR' || vc.status === 'FILA';
  const modo = soImovel ? 'IMOVEL' : vc.status === 'BOLETO' ? 'BOLETO' : vc.status === 'DOCUMENTOS' ? 'DOCUMENTOS' : vc.status === 'TAXA' ? 'TAXA' : enviar ? 'ENVIAR' : 'PREPARAR';
  await gravar(lead.id, { status: soImovel ? 'CADASTRANDO' : modo === 'BOLETO' ? 'BAIXANDO_BOLETO' : modo === 'DOCUMENTOS' ? 'ANEXANDO' : modo === 'TAXA' ? 'EMITINDO' : enviar ? 'ENVIANDO' : 'RODANDO', leaseAt: new Date().toISOString() });
  return {
    leadId: lead.id,
    leadName: lead.name,
    modo,
    enviar,
    tituloBoleto: vc.boleto?.titulo || null,
    valorTaxa: vc.boleto?.valor || null,
    codigoImovel: vc.codigoImovel || null,
    imovel: vc.dados?.imovel,
    os: { ...(vc.dados?.os || {}), contatoNome: vc.contato?.nome || '', contatoTelefone: vc.contato?.telefone || '', cpf: cpfTomador(cf) },
  };
}

/** Resultado da extensão → card (anotação/push/estado). */
export async function gravarVistoriaCaixa(accountId: string, leadId: string, body: { etapa: string; codigoImovel?: string; os?: { numero?: string; situacao?: string }; texto?: string; erro?: string; campos?: { rotulo: string; valor: string }[] }, io?: Io): Promise<void> {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { name: true } });
  if (!lead) throw new Error('Card não encontrado');
  const etapa = String(body.etapa || '').toUpperCase();
  const campos = (body.campos || []).filter((c) => c?.rotulo).map((c) => `• ${c.rotulo} ${String(c.valor ?? '').slice(0, 160)}`).join('\n');
  // Abertura da OS depois do boleto pago (Fabio 18/12) — resultado próprio (a OS já existe; nada de "pedir a vistoria de novo").
  const vcAtual = ((((await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true } }))?.customFields || {}) as any)._vistoriaCaixa) || {};
  if (etapa === 'OS_ABERTA' || etapa === 'TAXA_NAO_PAGA' || vcAtual.status === 'ABRINDO_OS') { await resultadoAbrirOs(accountId, leadId, lead.name, etapa, body as any, vcAtual); return; }
  if (etapa === 'CADASTRADO' || etapa === 'IMOVEL_JA_EXISTIA') {
    const antes = await gravar(leadId, { codigoImovel: body.codigoImovel || null });
    // Rodada só do imóvel (status IMOVEL → CADASTRANDO): o contato chegou nesse meio-tempo → fila da OS; senão volta a esperar o contato.
    let depois = '';
    if (antes.status === 'CADASTRANDO') {
      const cf = ((await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true } }))?.customFields || {}) as Record<string, any>;
      const contato = partirContato(cf.contato_vistoria, cf);
      await gravar(leadId, contato ? { status: 'FILA', contato, leaseAt: null, tentativas: 0 } : { status: 'AGUARDANDO_CONTATO', leaseAt: null, tentativas: 0 });
      depois = contato ? ' O contato da vistoria já está no card — a OS entra na fila.' : ' A OS da vistoria espera o campo "Contato vistoria" (nome e telefone).';
    }
    await nota(leadId, `🏠 SIOPI: imóvel ${etapa === 'CADASTRADO' ? 'cadastrado' : 'já estava cadastrado'} — código do imóvel ${body.codigoImovel || '?'}.${depois}`);
    return;
  }
  // Imóvel cadastrado por OUTRO correspondente (Fabio 06/11): não dá pra abrir a OS — a equipe manda e-mail à agência pedindo a alteração. Por enquanto: nota + push.
  if (etapa === 'OUTRO_CCA') {
    await gravar(leadId, { status: 'OUTRO_CCA', leaseAt: null, codigoImovel: body.codigoImovel || null, outroCca: body.texto || null });
    await nota(leadId, `⚠️ Vistoria CAIXA parada: o imóvel${body.codigoImovel ? ` (código ${body.codigoImovel})` : ''} foi cadastrado no SIOPI por OUTRO correspondente${body.texto ? ` — ${body.texto}` : ''}. Precisa mandar e-mail à agência pedindo a alteração do imóvel pro nosso CCA (77001). Depois, clique de novo em "Solicitar vistoria CAIXA".`);
    await push(accountId, leadId, `🏠 ${lead.name}: imóvel de outro correspondente`, 'Imóvel cadastrado por outro CCA no SIOPI — mande e-mail à agência pedindo a alteração.');
    return;
  }
  if (etapa === 'OS_PRONTA') {
    // Trava (19/11): OS sem contato da vistoria nunca é criada — extensão antiga que seguiu da rodada "só imóvel" pra OS cai aqui e volta a esperar o contato.
    const vcAgora = ((((await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true } }))?.customFields || {}) as Record<string, any>)._vistoriaCaixa || {}) as Record<string, any>;
    if (!String(vcAgora.contato?.telefone || '').replace(/\D/g, '')) {
      await gravar(leadId, { status: 'AGUARDANDO_CONTATO', leaseAt: null });
      await nota(leadId, '🏠 Vistoria CAIXA: a OS não foi criada porque falta o contato da vistoria. Preencha o campo "Contato vistoria" (nome e telefone) — a OS sai sozinha.');
      return;
    }
    // Vai até o final (Fabio 12/11): OS preenchida sem criar (rodada antiga/sem "enviar") → volta pra fila já pra CRIAR, anexar, emitir a taxa e mandar o boleto.
    await gravar(leadId, { status: 'ENVIAR', leaseAt: null, erro: null, tentativas: 0, osPronta: { em: new Date().toISOString(), campos: body.campos || [] }, enviarPor: 'automático', enviarEm: new Date().toISOString() });
    await nota(leadId, `🏠 Vistoria CAIXA: OS de engenharia preenchida no SIOPI — a extensão cria a OS, anexa a certidão, emite a taxa e manda o boleto ao cliente:\n${campos}`);
    return;
  }
  if (etapa === 'JA_TEM_OS') {
    await gravar(leadId, { status: 'JA_TEM_OS', leaseAt: null, os: body.os || null });
    await nota(leadId, `🏠 Vistoria CAIXA: esse imóvel já tem OS de engenharia no SIOPI${body.os?.numero ? ` (${body.os.numero}, ${body.os.situacao || '—'})` : ''} — não abri outra.${body.texto ? `\n${body.texto.slice(0, 600)}` : ''}`);
    await push(accountId, leadId, `🏠 ${lead.name}: já tem OS na CAIXA`, 'O imóvel já tem ordem de serviço de engenharia — não abri outra.');
    await moverParaVistoria(accountId, leadId, 'o imóvel já tem OS de vistoria no SIOPI (CAIXA)', io as any); // vistoria já pedida = mesma etapa (Fabio 07/11)
    return;
  }
  // OS criada (Fabio 06/11: depois do Próximo vem "Incluir Documentos" — "precisa anexar a certidão de ônus do imóvel") → a extensão anexa a certidão e segue até a taxa.
  if (etapa === 'OS_CRIADA' || etapa === 'OS_ENVIADA') {
    await gravar(leadId, { status: 'DOCUMENTOS', leaseAt: null, erro: null, os: body.os || null, enviadaEm: new Date().toISOString(), tentativas: 0 });
    await nota(leadId, `🏠 OS da vistoria CAIXA CRIADA no SIOPI${body.os?.numero ? ` — registro ${body.os.numero}` : ''}. Próximo passo: anexar a certidão de ônus e emitir a taxa.`);
    await moverParaVistoria(accountId, leadId, 'OS da vistoria criada no SIOPI (CAIXA)', io as any);
    return;
  }
  if (etapa === 'DOC_ANEXADO') {
    await nota(leadId, `📎 SIOPI: certidão de ônus anexada na OS da vistoria${body.texto ? ` (${body.texto.slice(0, 120)})` : ''}.`);
    return;
  }
  // Fabio 11/11: "fazer o serviço completo, emitir taxa e encaminhar ao cliente" — a extensão segue sozinha pra emissão (EMITINDO); sem push aqui.
  if (etapa === 'TAXA_PRONTA') {
    await gravar(leadId, { status: 'EMITINDO', leaseAt: new Date().toISOString(), erro: null, taxa: { em: new Date().toISOString(), texto: (body.texto || '').slice(0, 2000), campos: body.campos || [] } });
    await nota(leadId, `🏠 Vistoria CAIXA: OS criada e certidão anexada — a extensão está emitindo a taxa (boleto) no SIOPI.${campos ? `\n${campos}` : ''}`);
    return;
  }
  // A taxa não saiu: volta pra TAXA_PRONTA (botão "Emitir taxa e mandar boleto" no card) e avisa. A extensão nunca emite duas (confere a tela "Taxa" da OS antes).
  if (etapa === 'TAXA_ERRO') {
    await gravar(leadId, { status: 'TAXA_PRONTA', leaseAt: null, erro: body.erro || 'a taxa não saiu' });
    await nota(leadId, `⚠️ Vistoria CAIXA: a taxa (boleto) NÃO saiu no SIOPI — ${body.erro || 'sem detalhe'}. Confira o SIOPI e clique em "Emitir taxa e mandar boleto" no bloco CAIXA do card.`);
    await push(accountId, leadId, `🏠 ${lead.name}: taxa da vistoria não saiu`, String(body.erro || 'Confira o SIOPI').slice(0, 140));
    return;
  }
  // A OS já tinha taxa e a tela não mostrou o número do boleto: a equipe abre o boleto no SIOPI (Detalhar OS → Taxa) — a extensão vê a aba, liga ao card e manda ao cliente.
  if (etapa === 'JA_TEM_TAXA') {
    await gravar(leadId, { status: 'TAXA_PRONTA', leaseAt: null, erro: 'a OS já tem taxa no SIOPI — abra o boleto lá (Detalhar OS → Taxa)' });
    await nota(leadId, `🏠 Vistoria CAIXA: a OS já tem taxa no SIOPI — NÃO emiti outra. Abra o boleto no SIOPI (Ordens de Serviço de Engenharia → Detalhes → Taxa): a extensão pega a aba do boleto e o CRM manda ao cliente.${body.texto ? `\n${body.texto.slice(0, 500)}` : ''}`);
    await push(accountId, leadId, `🏠 ${lead.name}: a OS já tem taxa`, 'Abra o boleto no SIOPI (Detalhar OS → Taxa) — o CRM manda ao cliente.');
    return;
  }
  // ERRO / AGUARDANDO_LOGIN / tela desconhecida: para e avisa (a pessoa confere o SIOPI e clica de novo).
  const vc = ((((await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true } }))?.customFields || {}) as any)._vistoriaCaixa) || {};
  // Erro na taxa ou no boleto (a OS já existe): volta pra TAXA_PRONTA — o botão "Emitir taxa e mandar boleto" refaz sem emitir outra (Fabio 11/11).
  const naTaxa = vc.status === 'EMITINDO' || vc.status === 'BAIXANDO_BOLETO';
  // OS JÁ CRIADA e o erro veio no anexo (Marcos 19/11: OS 11583210 criada, o anexo quebrou na troca de tela): volta pra DOCUMENTOS e a extensão tenta de novo
  // (até 2 vezes) — nunca "pedir a vistoria de novo", que daria "já tem OS" e pararia sem anexar nem emitir a taxa.
  const osCriada = !!vc.os?.numero && !naTaxa;
  const tentAnexo = Number(vc.tentativasAnexo || 0);
  const refazAnexo = etapa !== 'AGUARDANDO_LOGIN' && osCriada && tentAnexo < 2;
  const voltaPara: Estado = etapa === 'AGUARDANDO_LOGIN' ? (vc.status === 'ENVIANDO' ? 'ENVIAR' : vc.status === 'ANEXANDO' ? 'DOCUMENTOS' : vc.status === 'EMITINDO' ? 'TAXA' : vc.status === 'BAIXANDO_BOLETO' ? 'BOLETO' : 'FILA') : naTaxa ? 'TAXA_PRONTA' : refazAnexo ? 'DOCUMENTOS' : 'ERRO';
  await gravar(leadId, { status: voltaPara, leaseAt: null, erro: body.erro || etapa, ...(refazAnexo ? { tentativasAnexo: tentAnexo + 1 } : {}) });
  if (etapa === 'AGUARDANDO_LOGIN') {
    if (!vc.avisoLoginEm || Date.now() - new Date(vc.avisoLoginEm).getTime() > 2 * 3600_000) {
      await gravar(leadId, { avisoLoginEm: new Date().toISOString() });
      await push(accountId, leadId, '🏠 SIOPI pedindo login', 'Entre no SIOPI no Chrome (ou salve a senha na extensão) — a vistoria CAIXA continua sozinha.');
    }
    return;
  }
  // Antes da OS nada foi enviado; criando/anexando a OS pode já existir no SIOPI (Fernanda 11/11: a OS saiu e a nota dizia "nada foi enviado").
  const depois = naTaxa ? 'A OS já existe no SIOPI. Confira e clique em "Emitir taxa e mandar boleto" no card (não emite outra taxa).'
    : refazAnexo ? `A OS ${vc.os.numero} já existe no SIOPI — a extensão tenta de novo anexar a certidão e emitir a taxa (tentativa ${tentAnexo + 1} de 2).`
      : osCriada ? `A OS ${vc.os.numero} já existe no SIOPI — NÃO peça a vistoria de novo. Anexe a certidão na OS pelo SIOPI e clique em "Emitir taxa e mandar boleto" no card.`
        : ['ENVIANDO', 'ANEXANDO'].includes(vc.status) ? 'A OS pode já ter sido criada: confira no SIOPI (Ordens de Serviço de Engenharia) antes de pedir de novo.'
          : 'Nada foi enviado. Confira e clique de novo em "Solicitar vistoria CAIXA".';
  await nota(leadId, `⚠️ Vistoria CAIXA parou no SIOPI: ${String(body.erro || 'tela desconhecida').slice(0, 400)}${body.texto ? `\n${body.texto.slice(0, 600)}` : ''}\n${depois}`);
  if (!refazAnexo) await push(accountId, leadId, `🏠 ${lead.name}: vistoria CAIXA parou`, String(body.erro || 'Confira o SIOPI').slice(0, 120));
}

/** "Emitir taxa e mandar boleto" (Fabio 11/11): OS criada e certidão anexada → a extensão emite a taxa (nunca duas) e o boleto vai ao cliente. Se o título do boleto
 *  desta vistoria já é conhecido, só baixa e manda de novo (BOLETO). */
export async function emitirTaxaVistoriaCaixa(accountId: string, leadId: string, user: { id: string; nome: string }): Promise<{ erro: string } | { mensagem: string }> {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { customFields: true } });
  if (!lead) return { erro: 'Card não encontrado' };
  const vc = ((lead.customFields || {}) as any)._vistoriaCaixa || {};
  if (vc.status !== 'TAXA_PRONTA') return { erro: 'A taxa só sai depois da OS criada e da certidão anexada.' };
  if (!vc.codigoImovel) return { erro: 'Falta o código do imóvel no SIOPI.' };
  const soBaixar = !!vc.boleto?.titulo;
  await gravar(leadId, { status: soBaixar ? 'BOLETO' : 'TAXA', leaseAt: null, erro: null, tentativas: 0, taxaPor: user.nome, taxaPedidaEm: new Date().toISOString() });
  await nota(leadId, soBaixar
    ? `🏠 ${user.nome} pediu o boleto da vistoria CAIXA de novo — a extensão baixa o boleto ${vc.boleto.titulo} (sem emitir outra taxa) e o CRM manda ao cliente.`
    : `🏠 ${user.nome} mandou emitir a taxa da vistoria CAIXA — a extensão emite no SIOPI e o CRM manda o boleto ao cliente.`, user.id);
  return { mensagem: soBaixar ? 'Pedido enviado: a extensão baixa o boleto de novo e o CRM manda ao cliente.' : 'Pedido enviado: a extensão emite a taxa no próximo minuto e o boleto vai ao cliente.' };
}

/** "Enviar OS": só depois da OS pronta (conferida). O clique é a ordem de criar a OS de engenharia no SIOPI. */
export async function enviarOsVistoriaCaixa(accountId: string, leadId: string, user: { id: string; nome: string }): Promise<{ erro: string } | { mensagem: string }> {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { customFields: true } });
  if (!lead) return { erro: 'Card não encontrado' };
  const vc = ((lead.customFields || {}) as any)._vistoriaCaixa || {};
  if (vc.status !== 'OS_PRONTA') return { erro: 'A OS ainda não está pronta pra enviar.' };
  await gravar(leadId, { status: 'ENVIAR', enviarPor: user.nome, enviarEm: new Date().toISOString(), tentativas: 0 });
  await nota(leadId, `🏠 ${user.nome} mandou enviar a OS da vistoria CAIXA — a extensão do SIOPI cria a ordem de serviço.`, user.id);
  return { mensagem: 'Pedido enviado: a extensão do SIOPI cria a OS da vistoria no próximo minuto.' };
}

/** Estado pro bloco CAIXA do card. */
export async function estadoVistoriaCaixa(accountId: string, leadId: string) {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { customFields: true } });
  if (!lead) return null;
  const cf = (lead.customFields || {}) as Record<string, any>;
  const vc = cf._vistoriaCaixa || {};
  return {
    status: (vc.status || null) as Estado | null,
    pedidoEm: vc.pedidoEm || null, por: vc.por || null,
    codigoImovel: vc.codigoImovel || null,
    os: vc.os || null, enviadaEm: vc.enviadaEm || null,
    erro: vc.erro || null, faltas: vc.faltas || [],
    contato: String(cf.contato_vistoria || '').trim() || null,
    campos: vc.osPronta?.campos || [],
    pagamento: vc.pagamento || null, osAberta: vc.osAberta || null, proximaEm: vc.proximaEm || null,
    laudo: cf._laudoCaixa ? { status: cf._laudoCaixa.status || null, proximaEm: cf._laudoCaixa.proximaEm || null } : null,
  };
}

/** Contato da vistoria completo = nome + telefone com DDD (Fabio 06/11: "o CRM precisa identificar nome e telefone"). */
export function contatoVistoriaCompleto(texto: unknown): boolean {
  return !!partirContato(String(texto ?? ''));
}

/**
 * O cliente disse só QUEM acompanha a vistoria ("o corretor") → o CRM pede o nome e o telefone dessa pessoa (Fabio 06/11: "e também solicitar isso").
 * IA do card ligada: ela mesma pergunta na resposta (regra no campo contato_vistoria). Não repete em 12 h. Conversa fechada → template "Olá, tudo bem?" e a pergunta
 * sai quando o cliente responder.
 */
export async function pedirNomeTelefoneContato(accountId: string, leadId: string, quem: string, io?: Io): Promise<void> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true, aiAutoReplyActive: true } });
  if (!lead) return;
  const cf = (lead.customFields || {}) as Record<string, any>;
  const antes = cf._contatoVistoriaParcial?.at ? new Date(cf._contatoVistoriaParcial.at).getTime() : 0;
  if (Date.now() - antes < 12 * 3600_000) return;
  const fresh = ((await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true } }))?.customFields || {}) as Record<string, any>;
  await prisma.lead.update({ where: { id: leadId }, data: { customFields: { ...fresh, _contatoVistoriaParcial: { quem: String(quem).slice(0, 60), at: new Date().toISOString() } } } });
  if (lead.aiAutoReplyActive && !cf._autoPaused) return;
  const pessoa = String(quem || '').trim().replace(/^(o|a|os|as)\s+/i, '').toLowerCase();
  const de = /a$/.test(pessoa.split(' ').pop() || '') && !/^(meu|seu)\b/.test(pessoa) ? 'da' : 'do';
  const texto = pessoa
    ? `Pode me passar o nome e o telefone ${de} ${pessoa}, por favor? É pra agendarmos a vistoria do imóvel.`
    : 'Pode me passar o nome e o telefone de quem vai acompanhar a vistoria do imóvel, por favor?';
  const { whatsappWindowOpen } = require('./approval-notice.service') as typeof import('./approval-notice.service');
  const { sendOutboundWhatsApp, sendOutboundWhatsAppTemplate } = require('./message.service') as typeof import('./message.service');
  if (await whatsappWindowOpen(leadId)) {
    const r = await sendOutboundWhatsApp({ accountId, leadId, content: texto, io: io as any });
    if (!r.success) throw new Error((r as any).error || 'falhou');
    await nota(leadId, `🏠 O cliente disse que a vistoria é com "${quem}" — pedi o nome e o telefone (o campo "Contato vistoria" só vale com os dois).`);
    return;
  }
  const t = await sendOutboundWhatsAppTemplate({ accountId, leadId, templateName: 'ola_tudo_bem', language: 'pt_BR', bodyParams: [], previewText: 'Olá, tudo bem?', io: io as any });
  if (!t.success) throw new Error(`template "Olá, tudo bem?" falhou: ${t.error}`);
  const { queueOnReply } = require('./reply-pending.service') as typeof import('./reply-pending.service');
  await queueOnReply(prisma, { leadId, label: 'contato da vistoria', text: texto, noteText: `🏠 O cliente disse que a vistoria é com "${quem}" e a janela de 24 h estava fechada — mandei o template "Olá, tudo bem?"; quando ele responder, sai o pedido de nome e telefone.` });
}

/** Certidão de ônus/matrícula usada na ficha → a extensão anexa na OS (base64). */
export async function certidaoDaVistoria(accountId: string, leadId: string): Promise<{ nome: string; mimeType: string; base64: string } | null> {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { customFields: true } });
  if (!lead) return null;
  const cf = (lead.customFields || {}) as Record<string, any>;
  const ficha = cf._vistoriaCaixa?.ficha || {};
  let id: string | null = ficha.arquivoId || null;
  let mime: string = ficha.arquivoMime || 'application/pdf';
  let nome: string = ficha.arquivo || 'CERTIDAO DE ONUS.pdf';
  if (!id) {
    const arq = (await arquivosDoImovel(accountId, cf)).find((f) => /CERTIDAO DE ONUS|MATRICULA|INTEIRO TEOR/.test(semAcento(f.name).toUpperCase()));
    if (!arq) return null;
    id = arq.id; mime = arq.mimeType; nome = arq.name;
  }
  const google = await import('./google.service');
  const buf = await google.downloadDriveFile(accountId, id, mime);
  return { nome: /\.pdf$/i.test(nome) || mime !== 'application/pdf' ? nome : `${nome}.pdf`, mimeType: mime, base64: buf.toString('base64') };
}

/**
 * Boleto da taxa da vistoria aberto no SIOPI (a equipe clicou em "Concluir" na tela "Emite Taxa" e o boleto abriu numa aba — Fabio 06/11: "era só clicar em concluir";
 * "já emiti, encaminhe à cliente"). A extensão manda o nº do título; o CRM liga ao card que está esperando a taxa (TAXA_PRONTA — só um; vários = push pra equipe) e põe
 * na fila pra extensão baixar o PDF dentro do SIOPI.
 */
export async function boletoAberto(accountId: string, titulo: string, leadId?: string | null, valor?: string | null): Promise<{ leadId: string } | { erro: string }> {
  const t = String(titulo || '').replace(/\D/g, '');
  if (!t) return { erro: 'título sem número' };
  let alvo = leadId || null;
  if (!alvo) {
    const ja = await prisma.$queryRaw<{ id: string }[]>`SELECT id FROM "Lead" WHERE "accountId" = ${accountId} AND "customFields"->'_vistoriaCaixa'->'boleto'->>'titulo' = ${t} LIMIT 1`;
    if (ja.length) return { leadId: ja[0].id }; // já ligado (aba aberta de novo)
    const esperando = await prisma.$queryRaw<{ id: string }[]>`SELECT id FROM "Lead" WHERE "accountId" = ${accountId} AND "customFields"->'_vistoriaCaixa'->>'status' = 'TAXA_PRONTA'`;
    if (esperando.length !== 1) {
      const quem = await prisma.user.findMany({ where: { accountId, role: 'ADMIN' }, select: { id: true } });
      await sendPushToAccount(accountId, { title: '🏠 Boleto da vistoria CAIXA aberto', body: esperando.length ? `Tem ${esperando.length} cards esperando a taxa — não sei de quem é o boleto ${t}. Mande pela Inbox.` : `Nenhum card esperando a taxa — boleto ${t} não foi ligado a ninguém.` }, quem.map((u) => u.id)).catch(() => {});
      return { erro: esperando.length ? 'mais de um card esperando a taxa' : 'nenhum card esperando a taxa' };
    }
    alvo = esperando[0].id;
  }
  await gravar(alvo, { status: 'BOLETO', leaseAt: null, erro: null, tentativas: 0, boleto: { titulo: t, abertoEm: new Date().toISOString(), valor: valor || null } });
  await nota(alvo, `🧾 Taxa da vistoria CAIXA emitida no SIOPI (título ${t}) — a extensão baixa o boleto e o CRM manda ao cliente.`);
  return { leadId: alvo };
}

// Fabio 18/12: o pagamento é conferido pelo COMPROVANTE do cliente — o boleto já pede.
const TEXTO_BOLETO = (valor?: string) => `Segue o boleto da taxa de avaliação do imóvel (vistoria)${valor ? `, no valor de ${valor}` : ''}. Assim que pagar, me manda o comprovante por aqui, por favor: com ele a gente libera a vistoria, que é agendada com o contato que você nos passou. Qualquer dúvida, estou à disposição.`;

/** Fabio 11/11: junto do boleto, o endereço, a matrícula e o cartório do imóvel — "para que o cliente tenha ciência de qual imóvel ele está pagando a vistoria"
 *  (a Fernanda trocou de imóvel no meio). Vem da ficha lida da certidão (`_vistoriaCaixa.ficha`). Pura (testável). */
export function imovelDoBoleto(vc: Record<string, any>): string {
  const f = vc?.ficha || {};
  const e = f.endereco || {};
  const im = vc?.dados?.imovel || {};
  const TIPO: Record<string, string> = { APARTAMENTO: 'Apartamento', CASA: 'Casa', SALA: 'Sala', LOJA: 'Loja', TERRENO: 'Lote', GALPAO: 'Galpão' };
  const unidade = String(e.unidade || '').trim();
  const partes = [
    unidade ? (/[a-z]{2,}/i.test(unidade) ? unidade : `${TIPO[String(f.tipo || '').toUpperCase()] || 'Unidade'} ${unidade}`) : '',
    e.bloco ? `Bloco ${String(e.bloco).trim()}` : '',
    [String(e.logradouro || im.logradouro || '').trim(), e.numero ? `nº ${String(e.numero).trim()}` : ''].filter(Boolean).join(', '),
    String(e.bairro || im.bairro || '').trim(),
  ].filter(Boolean);
  const cidade = [String(e.cidade || im.municipio || '').trim(), String(e.uf || im.uf || '').trim()].filter(Boolean).join('/');
  const cep = String(im.cep || e.cep || '').replace(/\D/g, '');
  const endereco = `${partes.join(', ')}${cidade ? ` — ${cidade}` : ''}${cep.length === 8 ? `, CEP ${cep.slice(0, 5)}-${cep.slice(5)}` : ''}`;
  const matricula = String(f.matricula || im.matricula || '').replace(/\D/g, '');
  const cartorio = String(f.cartorio?.nome || im.cartorio?.nome || '').trim();
  const linhas = [
    partes.length ? `Endereço: ${endereco}` : '',
    matricula ? `Matrícula: ${fmtMatricula(matricula)}${f.livro ? ` (Livro ${f.livro})` : ''}` : '',
    cartorio ? `Cartório: ${cartorio}` : '',
  ].filter(Boolean);
  return linhas.length ? `Imóvel desta vistoria:\n${linhas.join('\n')}` : '';
}

/** PDF do boleto (baixado pela extensão no SIOPI) → pasta IMOVEL do Drive + WhatsApp do cliente (Fabio 06/11: "emitir e encaminhar à cliente"). */
export async function gravarBoletoVistoria(accountId: string, leadId: string, body: { nome?: string; base64?: string; valor?: string; titulo?: string }, io?: Io): Promise<{ erro: string } | { ok: true; enviado: boolean }> {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { name: true, customFields: true } });
  if (!lead) return { erro: 'Card não encontrado' };
  const data = Buffer.from(String(body.base64 || ''), 'base64');
  if (data.length < 1000 || data.subarray(0, 4).toString('latin1') !== '%PDF') return { erro: 'o arquivo do boleto não é um PDF' };
  const cf = (lead.customFields || {}) as Record<string, any>;
  const nome = 'BOLETO TAXA VISTORIA CAIXA.pdf';
  let driveId: string | null = null;
  const link = String(cf.link_pasta_drive || '').trim();
  if (link) {
    try {
      const google = await import('./google.service');
      const pasta = await google.createFolder(accountId, 'IMOVEL', google.extractFolderId(link));
      for (const velho of (await google.listFolderContents(accountId, pasta.id)).filter((f: any) => f.name === nome)) await google.trashDriveItem(accountId, velho.id).catch(() => {});
      driveId = (await google.uploadFile(accountId, { name: nome, mimeType: 'application/pdf', parentId: pasta.id, data })).id;
    } catch (e: any) { console.error('[Vistoria CAIXA] boleto no Drive', e?.message); }
  }
  const { whatsappWindowOpen } = require('./approval-notice.service') as typeof import('./approval-notice.service');
  const { sendOutboundMedia } = require('./message.service') as typeof import('./message.service');
  let enviado = false;
  let erroEnvio = '';
  if (await whatsappWindowOpen(leadId)) {
    const valor = body.valor || (String((cf._vistoriaCaixa || {}).taxa?.texto || '').match(/Valor da Taxa:\s*(R\$\s*[\d.,]+)/) || [])[1] || '';
    const imovel = imovelDoBoleto(cf._vistoriaCaixa || {});
    const r = await sendOutboundMedia({ accountId, leadId, buffer: data, fileName: 'Boleto taxa vistoria.pdf', mimeType: 'application/pdf', caption: `${TEXTO_BOLETO(valor)}${imovel ? `\n\n${imovel}` : ''}`, io: io as any });
    enviado = r.success;
    if (!r.success) erroEnvio = (r as any).error || 'falhou';
  } else erroEnvio = 'a conversa está fechada (janela de 24 h)';
  await gravar(leadId, { status: 'ENVIADA', leaseAt: null, boleto: { ...((cf._vistoriaCaixa || {}).boleto || {}), titulo: body.titulo || (cf._vistoriaCaixa || {}).boleto?.titulo || null, driveId, baixadoEm: new Date().toISOString(), enviadoEm: enviado ? new Date().toISOString() : null } });
  if (enviado) {
    await nota(leadId, `✅ Boleto da taxa da vistoria CAIXA${body.valor ? ` (${body.valor})` : ''} enviado ao cliente pelo WhatsApp${driveId ? ' e salvo na pasta IMOVEL do Drive' : ''}.`);
    await push(accountId, leadId, `✅ ${lead.name}: boleto da vistoria enviado`, 'O cliente recebeu o boleto da taxa de avaliação.');
  } else {
    await nota(leadId, `⚠️ Boleto da taxa da vistoria CAIXA baixado${driveId ? ' e salvo na pasta IMOVEL do Drive' : ''}, mas NÃO foi enviado ao cliente: ${erroEnvio}. Mande pela Inbox (o arquivo está na pasta).`);
    await push(accountId, leadId, `🏠 ${lead.name}: boleto da vistoria não foi`, `Não enviei o boleto: ${erroEnvio}. Está na pasta IMOVEL.`);
  }
  return { ok: true, enviado };
}

/* ── Boleto PAGO → OS aberta → laudo (Fabio 18/12: "quando o cliente faz o pagamento do boleto, o CRM precisa verificar isso com o cliente com o comprovante de
 * pagamento; após isso ele precisa ir em avaliação novamente, como se fosse solicitar um novo, e clicar em taxa existente para abrir a OS. Após isso, a extensão fica
 * parada por 4 dias, depois ela faz duas conferências por dia para saber se o laudo já saiu, sempre às 9 e às 18 horas").
 * ENVIADA (boleto com o cliente) → comprovante conferido (ou botão "Pagamento confirmado") → PAGO → extensão: Novo → "Continuar OS" → Taxa existente → Concluir →
 * OS_ABERTA → `_laudoCaixa` agendado pra 4 dias depois, às 9h/18h. SIOPI sem o pagamento ainda (compensação) → tenta de novo às 9h/18h (até 6 vezes). Tela
 * desconhecida → ABRIR_OS_ERRO: a equipe abre à mão e clica "Já abri a OS". */

const reais = (n: number | null) => (n ? n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }) : '—');

/** Domingo de Páscoa (Meeus/Jones/Butcher) → [mês 0-11, dia]. */
function pascoa(y: number): [number, number] {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  return [Math.floor((h + l - 7 * m + 114) / 31) - 1, ((h + l - 7 * m + 114) % 31) + 1];
}
/** Dia útil BANCÁRIO (boleto compensa): sem sábado, domingo, feriado nacional, Carnaval (seg/ter), Sexta-feira Santa, Corpus Christi e 31/12. Pura (testável). */
export function diaUtilBancario(y: number, m0: number, d: number): boolean {
  const dt = new Date(Date.UTC(y, m0, d));
  if (dt.getUTCDay() === 0 || dt.getUTCDay() === 6) return false;
  const md = `${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
  if (['01-01', '04-21', '05-01', '09-07', '10-12', '11-02', '11-15', '11-20', '12-25', '12-31'].includes(md)) return false;
  const [pm, pd] = pascoa(dt.getUTCFullYear());
  const dias = Math.round((dt.getTime() - Date.UTC(dt.getUTCFullYear(), pm, pd)) / 86_400_000);
  return ![-48, -47, -2, 60].includes(dias);
}
const BRT_MS = 3 * 3600_000;
const ehDiaUtil = (x: Date) => { const l = new Date(x.getTime() - BRT_MS); return diaUtilBancario(l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate()); };
/** O próximo 9h/18h que cai em dia útil bancário. */
export function proximoHorarioUtil(apos: Date): Date {
  let p = proximoHorarioLaudo(apos);
  for (let i = 0; i < 30 && !ehDiaUtil(p); i++) p = proximoHorarioLaudo(p);
  return p;
}

/** Fabio 18/12: "o pagamento só é confirmado no dia seguinte, tirando fds e feriados" — a extensão tenta abrir a OS às 9h do 1º dia ÚTIL depois do pagamento
 *  (data do comprovante; sem data, hoje). Se esse dia já passou → agora. Pura (testável). */
export function abrirOsAPartirDe(dataPagamento?: string | null, agora = new Date()): Date {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(dataPagamento || '').trim());
  const hoje = new Date(agora.getTime() - BRT_MS);
  const [a, me, d] = m ? [Number(m[3]), Number(m[2]) - 1, Number(m[1])] : [hoje.getUTCFullYear(), hoje.getUTCMonth(), hoje.getUTCDate()];
  let n = 1;
  while (n < 15 && !diaUtilBancario(a, me, d + n)) n++;
  const alvo = new Date(Date.UTC(a, me, d + n, 9) + BRT_MS);
  return alvo.getTime() > agora.getTime() ? alvo : agora;
}

async function resultadoAbrirOs(accountId: string, leadId: string, nome: string, etapa: string, body: { os?: { numero?: string; situacao?: string } | null; texto?: string; erro?: string; jaEstava?: boolean; aviso?: string }, vc: Record<string, any>): Promise<void> {
  if (etapa === 'OS_ABERTA') {
    const agora = new Date();
    await gravar(leadId, { status: 'OS_ABERTA', leaseAt: null, erro: null, proximaEm: null, osAberta: { em: agora.toISOString(), os: body.os || null, jaEstava: !!body.jaEstava, aviso: body.aviso || null } });
    // OS que JÁ estava aberta (à mão, sem data conhecida): confere no próximo horário; aberta agora: espera os 4 dias.
    const proxima = await agendarLaudoCaixa(leadId, body.jaEstava ? agora : new Date(agora.getTime() + ESPERA_LAUDO_MS));
    const osTxt = body.os?.numero ? ` ${body.os.numero}${body.os.situacao ? ` (${body.os.situacao})` : ''}` : '';
    await nota(leadId, `🏠 OS da vistoria CAIXA${osTxt} ${body.jaEstava ? 'já estava ABERTA no SIOPI' : 'ABERTA no SIOPI com a taxa existente (boleto pago)'} — a engenharia agenda a vistoria com o contato do card.${proxima ? ` O CRM confere o laudo a partir de ${quandoBr(proxima)} e depois todo dia às 9h e às 18h.` : ''}${body.aviso ? `\n⚠️ ${body.aviso} — confira no SIOPI se não saiu taxa nova.` : ''}`);
    await push(accountId, leadId, `🏠 ${nome}: OS da vistoria aberta`, body.aviso ? `OS aberta, mas ${body.aviso} — confira o SIOPI` : 'Boleto pago e OS aberta no SIOPI — agora é com a engenharia.');
    return;
  }
  if (etapa === 'AGUARDANDO_LOGIN') {
    await gravar(leadId, { status: 'PAGO', leaseAt: null });
    if (!vc.avisoLoginEm || Date.now() - new Date(vc.avisoLoginEm).getTime() > 2 * 3600_000) {
      await gravar(leadId, { avisoLoginEm: new Date().toISOString() });
      await push(accountId, leadId, '🏠 SIOPI pedindo login', 'Entre no SIOPI no Chrome — a OS da vistoria (boleto pago) abre sozinha depois.');
    }
    return;
  }
  // O SIOPI ainda não reconhece o pagamento (a compensação do boleto leva até 3 dias úteis): tenta de novo às 9h/18h, até 6 vezes.
  if (etapa === 'TAXA_NAO_PAGA') {
    const tent = Number(vc.tentativasPagamento || 0) + 1;
    if (tent > 6) { await falhaAbrirOs(accountId, leadId, `o SIOPI não reconheceu o pagamento da taxa em 6 tentativas${body.erro ? ` (${body.erro})` : ''}`, body.texto); return; }
    const proxima = proximoHorarioUtil(new Date());
    await gravar(leadId, { status: 'PAGO', leaseAt: null, proximaEm: proxima.toISOString(), tentativasPagamento: tent, erro: body.erro || null });
    if (tent === 1) await nota(leadId, `⏳ Vistoria CAIXA: o SIOPI ainda não reconhece o pagamento do boleto${body.erro ? ` — ${String(body.erro).slice(0, 300)}` : ''}. Tento abrir a OS de novo ${quandoBr(proxima)} (às 9h e às 18h dos dias úteis).`);
    return;
  }
  await falhaAbrirOs(accountId, leadId, String(body.erro || etapa || 'erro'), body.texto);
}

/** A OS não abriu sozinha: a equipe abre à mão. A conferência do laudo fica marcada (4 dias, 9h/18h) e pega a OS aberta à mão. */
async function falhaAbrirOs(accountId: string, leadId: string, erro: string, texto?: string): Promise<void> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { name: true } });
  await gravar(leadId, { status: 'ABRIR_OS_ERRO', leaseAt: null, erro: erro.slice(0, 300) });
  const proxima = await agendarLaudoCaixa(leadId, new Date(Date.now() + ESPERA_LAUDO_MS));
  await nota(leadId, `⚠️ Vistoria CAIXA: o boleto está pago, mas a extensão NÃO conseguiu abrir a OS no SIOPI — ${erro.slice(0, 300)}.${texto ? `\n${String(texto).slice(0, 800)}` : ''}\nAbra à mão: SIOPI → imóvel → Ordens de Serviço → Novo → "Continuar OS" → Taxa existente → Concluir. Depois clique em "Já abri a OS" no bloco CAIXA.${proxima ? ` (A conferência do laudo já está marcada pra ${quandoBr(proxima)}.)` : ''}`);
  await push(accountId, leadId, `🏠 ${lead?.name || 'Cliente'}: abrir a OS à mão`, 'Boleto pago, mas a OS não abriu sozinha — Novo → Continuar OS → Taxa existente.');
}

const SYSTEM_COMPROVANTE = `Você confere um arquivo que o CLIENTE mandou depois de receber o boleto da taxa de avaliação do imóvel (vistoria da CAIXA). Responda APENAS um JSON:
{"comprovante": true se é um COMPROVANTE/RECIBO de pagamento (boleto, PIX ou transferência) — false para qualquer outro documento ou foto (inclusive o próprio boleto),
 "efetuado": true só se o pagamento foi EFETUADO — false se agendado, pendente, em processamento, com erro, ou se é só a tela antes de pagar,
 "valor": "750,00" (o valor pago) ou null,
 "beneficiario": "nome do beneficiário/favorecido/cedente como está escrito" ou null,
 "data": "dd/mm/aaaa" (a data do pagamento) ou null}
Só o que está escrito.`;

async function guardarComprovante(accountId: string, cf: Record<string, any>, data: Buffer, ext: string): Promise<string | null> {
  const link = String(cf.link_pasta_drive || '').trim();
  if (!link) return null;
  try {
    const google = await import('./google.service');
    const pasta = await google.createFolder(accountId, 'IMOVEL', google.extractFolderId(link));
    return (await google.uploadFile(accountId, { name: `COMPROVANTE TAXA VISTORIA CAIXA.${ext}`, mimeType: ext === 'pdf' ? 'application/pdf' : `image/${ext === 'jpg' ? 'jpeg' : ext}`, parentId: pasta.id, data })).id;
  } catch (e: any) { console.error('[Vistoria CAIXA] comprovante no Drive', e?.message); return null; }
}

/** O cliente mandou foto/arquivo com o boleto da vistoria em aberto (ENVIADA): se for o COMPROVANTE desse boleto (efetuado, valor da taxa, beneficiário CAIXA,
 *  pago depois do boleto) → PAGO e a extensão abre a OS. Comprovante com dúvida → não confirma e avisa a equipe. Outro documento → nada. */
export async function conferirComprovanteVistoria(accountId: string, leadId: string, att: { id: string; fileName?: string | null; mimeType: string; data?: Buffer | Uint8Array | null; driveFileId?: string | null }, io?: Io): Promise<void> {
  void io;
  const isPdf = att.mimeType === 'application/pdf';
  if (!isPdf && !/^image\//.test(att.mimeType)) return;
  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { name: true, customFields: true } });
  if (!lead) return;
  const cf = (lead.customFields || {}) as Record<string, any>;
  const vc = cf._vistoriaCaixa || {};
  if (vc.status !== 'ENVIADA' || vc.pagamento?.confirmadoEm) return;
  if (['SALVO', 'PENDENCIA', 'REPROVADO'].includes(String(cf._laudoCaixa?.status || ''))) return; // laudo já saiu: a OS foi aberta à mão
  let buffer: Buffer; let mime = att.mimeType;
  if (att.data && att.data.length) buffer = Buffer.from(att.data);
  else if (att.driveFileId) ({ buffer, mimeType: mime } = await (await import('./google.service')).downloadDriveFileForVision(accountId, att.driveFileId, att.mimeType));
  else return;
  if (!buffer.length || buffer.length > 8 * 1024 * 1024) return;
  if (!isPdf && !['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(mime)) return;
  const bloco = isPdf ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: buffer.toString('base64') } } : { type: 'image', source: { type: 'base64', media_type: mime, data: buffer.toString('base64') } };
  const j = await chamarIA(SYSTEM_COMPROVANTE, [bloco, { type: 'text', text: 'Responda o JSON.' }], 300, 'claude-haiku-4-5');
  if (!j?.comprovante) return; // outro documento: não é com a vistoria
  const esperado = num((String(vc.taxa?.texto || '').match(/Valor da Taxa:\s*R\$\s*([\d.,]+)/) || [])[1] || vc.boleto?.valor);
  const pago = num(j.valor);
  const benef = String(j.beneficiario || '').trim();
  const dataPag = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(j.data || '').trim());
  const desde = String(vc.boleto?.baixadoEm || '').slice(0, 10);
  const motivo = !j.efetuado ? 'o pagamento não aparece como EFETUADO (agendado ou pendente?)'
    : !pago ? 'não consegui ler o valor pago'
      : esperado && Math.abs(pago - esperado) > 1 ? `o valor pago (${reais(pago)}) não bate com a taxa (${reais(esperado)})`
        : benef && !/CAIXA|\bCEF\b|ECONOMICA FEDERAL/i.test(semAcento(benef)) ? `o beneficiário ("${benef}") não é a CAIXA`
          : dataPag && desde && `${dataPag[3]}-${dataPag[2]}-${dataPag[1]}` < desde ? `a data do pagamento (${j.data}) é de antes do boleto` : '';
  if (motivo) {
    await nota(leadId, `⚠️ O cliente mandou um comprovante, mas NÃO confirmei o pagamento do boleto da vistoria CAIXA: ${motivo}. Confira e, se estiver certo, clique em "Pagamento confirmado" no bloco CAIXA.`);
    await push(accountId, leadId, `🧾 ${lead.name}: confira o comprovante`, `Não confirmei o boleto da vistoria: ${motivo}`.slice(0, 140));
    return;
  }
  // Só um confirma (o cliente pode mandar 2 fotos de uma vez).
  const n = await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = jsonb_set("customFields", '{_vistoriaCaixa,status}', '"PAGO"'::jsonb) WHERE id = ${leadId} AND "customFields"->'_vistoriaCaixa'->>'status' = 'ENVIADA'`;
  if (!n) return;
  const driveId = await guardarComprovante(accountId, cf, buffer, isPdf ? 'pdf' : (mime.split('/')[1] || 'jpg').replace('jpeg', 'jpg'));
  const abrirEm = abrirOsAPartirDe(j.data);
  await gravar(leadId, { status: 'PAGO', leaseAt: null, erro: null, tentativas: 0, proximaEm: abrirEm.toISOString(), tentativasPagamento: 0, pagamento: { confirmadoEm: new Date().toISOString(), via: 'COMPROVANTE', valor: j.valor || null, data: j.data || null, beneficiario: benef || null, attachmentId: att.id, driveId } });
  await nota(leadId, `✅ Comprovante do boleto da vistoria CAIXA conferido (${reais(pago)}${j.data ? `, pago em ${j.data}` : ''})${driveId ? ' e salvo na pasta IMOVEL' : ''}. A extensão do SIOPI abre a OS (Novo → Continuar OS → Taxa existente) ${abrirEm.getTime() > Date.now() + 60_000 ? `${quandoBr(abrirEm)} — o SIOPI só reconhece o pagamento no dia útil seguinte` : 'agora'}; depois o CRM espera 4 dias e confere o laudo às 9h e às 18h.`);
  await push(accountId, leadId, `💸 ${lead.name}: boleto da vistoria pago`, 'Comprovante conferido — a extensão abre a OS no SIOPI.');
}

/** Botões do bloco CAIXA (Fabio 18/12): "Pagamento confirmado" (a equipe viu o pagamento) → a extensão abre a OS; "Já abri a OS" (aberta à mão) → laudo em 4 dias. */
export async function confirmarPagamentoVistoria(accountId: string, leadId: string, user: { id: string; nome: string }, aMao: boolean): Promise<{ erro: string } | { mensagem: string }> {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { customFields: true } });
  if (!lead) return { erro: 'Card não encontrado' };
  const vc = ((lead.customFields || {}) as any)._vistoriaCaixa || {};
  if (!['ENVIADA', 'PAGO', 'ABRIR_OS_ERRO'].includes(vc.status)) return { erro: 'Só depois do boleto da vistoria enviado ao cliente.' };
  const pagamento = vc.pagamento?.confirmadoEm ? vc.pagamento : { confirmadoEm: new Date().toISOString(), via: 'EQUIPE', por: user.nome };
  if (aMao) {
    const agora = new Date();
    await gravar(leadId, { status: 'OS_ABERTA', leaseAt: null, erro: null, pagamento, osAberta: { em: agora.toISOString(), porEquipe: user.nome } });
    const proxima = await agendarLaudoCaixa(leadId, new Date(agora.getTime() + ESPERA_LAUDO_MS));
    await nota(leadId, `🏠 ${user.nome}: OS da vistoria CAIXA aberta à mão no SIOPI.${proxima ? ` O CRM confere o laudo a partir de ${quandoBr(proxima)} e depois todo dia às 9h e às 18h.` : ''}`, user.id);
    return { mensagem: 'Anotado: OS aberta. O CRM confere o laudo em 4 dias, às 9h e às 18h.' };
  }
  // Pagamento novo: o SIOPI só reconhece no dia útil seguinte (Fabio 18/12) → 9h dele. "Tentar de novo" (já tinha falhado) → agora.
  const abrirEm = vc.status === 'ENVIADA' ? abrirOsAPartirDe(pagamento.data || null) : new Date();
  const depois = abrirEm.getTime() > Date.now() + 60_000 ? quandoBr(abrirEm) : 'agora';
  await gravar(leadId, { status: 'PAGO', leaseAt: null, erro: null, tentativas: 0, proximaEm: abrirEm.toISOString(), tentativasPagamento: 0, pagamento });
  await nota(leadId, `💸 ${user.nome}: pagamento do boleto da vistoria CAIXA confirmado. A extensão do SIOPI abre a OS (Novo → Continuar OS → Taxa existente) ${depois}.`, user.id);
  return { mensagem: `A extensão do SIOPI abre a OS (taxa existente) ${depois}.` };
}
