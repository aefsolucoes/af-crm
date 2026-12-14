/** Jarvis × funções do CRM (Fabio 04/12): consulta e prepara ações pelas rotas listadas em assistant-crm-catalogo. Quem executa é a própria rota, com o login da pessoa. */
import { prisma } from '../lib/prisma';
import { FUNCOES, Funcao } from './assistant-crm-catalogo';

const direta = (f: Funcao) => f.m === 'GET' || !!f.le;
const params = (f: Funcao) => (f.path.match(/:\w+/g) || []).map((x) => x.slice(1));
const linha = (f: Funcao) => {
  const partes = [params(f).length ? params(f).join(',') : '', f.corpo ? `corpo: ${f.corpo.join(',')}` : '', f.query ? `query: ${f.query.join(',')}` : ''].filter(Boolean).join('; ');
  return `${f.id}${partes ? `(${partes})` : ''} ${f.desc}${f.admin ? ' [admin]' : ''}`;
};
const lista = (diretas: boolean) => FUNCOES.filter((f) => direta(f) === diretas).map(linha).join(' | ');

const esquema = {
  type: 'object',
  properties: {
    funcao: { type: 'string', description: 'o nome da função na lista' },
    params: { type: 'object', description: 'os ids do caminho (entre parênteses antes de "corpo"/"query"), ex.: {"leadId":"…"}' },
    query: { type: 'object' },
    corpo: { type: 'object' },
  },
  required: ['funcao'],
};
export const CRM_TOOLS = [
  { name: 'consultar_crm', description: `CONSULTA qualquer área do CRM (só lê, responde na hora), pelas mesmas rotas das telas. Use quando não houver ferramenta específica. Ids vêm de buscar_clientes (leadId) e das próprias consultas (funis, usuarios, analise_card, email_lista…). Funções: ${lista(true)}`, input_schema: esquema },
  { name: 'acao_crm', description: `PREPARA (confirmação antes) qualquer outra ação do CRM, pelo mesmo botão/rota da tela, com as permissões de quem pede. Só quando não houver ferramenta específica (criar card, mensagem, mover card, ganho/perdido, rodar crédito, anexar, certidão, vistoria Inter, e-mail, formulário têm a própria). Consulte antes o que precisar (ids). Funções: ${lista(false)}`, input_schema: esquema },
];

type Pedido = { f: Funcao; url: string; corpo?: Record<string, unknown>; linhas: string[] };

const curto = (v: unknown, n = 600) => { const s = typeof v === 'string' ? v : JSON.stringify(v); return s.length > n ? `${s.slice(0, n)}…` : s; };

/** Nome do que o id aponta, sempre dentro da conta (o cartão mostra "quem/o quê", não o código). null = não é desta conta. */
async function nomeDe(accountId: string, chave: string, id: string, f: Funcao): Promise<string | null | undefined> {
  const db = prisma as any;
  const um = async (modelo: string, campo: string, extra: Record<string, unknown> = { accountId }) => {
    const r = await db[modelo].findFirst({ where: { id, ...extra }, select: { [campo]: true } });
    return r ? String(r[campo] ?? '').slice(0, 160) || '(sem texto)' : null;
  };
  switch (chave) {
    case 'leadId': case 'toLeadId': case 'sourceId': case 'leadIds': return um('lead', 'name');
    case 'userId': return um('user', 'name');
    case 'pipelineId': return um('pipeline', 'name');
    case 'departmentId': return um('department', 'name');
    case 'stageId': case 'stageIds': return um('stage', 'name', { pipeline: { accountId } });
    case 'messageId': return um('message', 'content', { lead: { accountId } });
    case 'msgId': return um('emailMessage', 'subject', {});
    case 'accountEmailId': return um('emailAccount', 'address');
    case 'contactId': return um('contact', 'name');
    case 'attachmentId': return um('messageAttachment', 'fileName', {});
    case 'id': {
      const alvo: Record<string, [string, string, Record<string, unknown>?]> = {
        task: ['task', 'title', { lead: { accountId } }], note: ['note', 'content', { lead: { accountId } }], analise: ['creditAnalysis', 'bank'], certidao: ['certidaoRequest', 'status'],
        message: ['message', 'content', { lead: { accountId } }], tx: ['transaction', 'description'], provisao: ['commissionProvision', 'amount'], knowledge: ['knowledgeEntry', 'title'],
        automation: ['automationRule', 'name'], template: ['messageTemplate', 'name'], dashnote: ['dashboardNote', 'content'], duvida: ['aiTeamQuestion', 'question'],
      };
      const a = f.alvo ? alvo[f.alvo] : undefined;
      return a ? um(a[0], a[1], a[2]).catch(() => undefined) : undefined;
    }
    default: return undefined;
  }
}

/** Valida o pedido do modelo contra o catálogo e monta URL, corpo e as linhas do cartão. Erro = texto pro modelo corrigir. */
export async function montarPedido(p: { accountId: string; userId: string; input: any; direta: boolean }): Promise<Pedido | { erro: string }> {
  const f = FUNCOES.find((x) => x.id === String(p.input?.funcao || ''));
  if (!f) return { erro: `função "${p.input?.funcao}" não existe na lista` };
  if (direta(f) !== p.direta) return { erro: `"${f.id}" é pela ferramenta ${direta(f) ? 'consultar_crm' : 'acao_crm'}` };
  if (f.admin) {
    const u = await prisma.user.findUnique({ where: { id: p.userId }, select: { role: true } });
    if (u?.role !== 'ADMIN') return { erro: 'só administrador faz isso — diga à pessoa' };
  }
  const ps = (p.input?.params || {}) as Record<string, unknown>;
  const query = (p.input?.query || {}) as Record<string, unknown>;
  const corpoIn = (p.input?.corpo || {}) as Record<string, unknown>;
  const aceitos = new Set(f.corpo || []);
  // leadId no corpo/query pode ter vindo em params (e vice-versa): aproveita.
  const corpo: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(corpoIn)) { if (!aceitos.has(k)) return { erro: `"${f.id}" não aceita "${k}" (aceita: ${(f.corpo || []).join(', ') || 'nada'})` }; corpo[k] = v; }
  for (const k of f.corpo || []) if (corpo[k] === undefined && ps[k] !== undefined && !params(f).includes(k)) corpo[k] = ps[k];
  let caminho = f.path;
  const linhas: string[] = [];
  const nomear = async (chave: string, valor: unknown, rotulo = chave): Promise<string | null> => {
    const ids = (Array.isArray(valor) ? valor : [valor]).map(String);
    const nomes: string[] = [];
    for (const id of ids.slice(0, 30)) {
      const n = await nomeDe(p.accountId, chave, id, f);
      if (n === null) return `${rotulo} "${id}" não existe nesta conta — busque o id certo`;
      nomes.push(n === undefined ? id : n);
    }
    linhas.push(`${ROTULO[chave] || rotulo}: ${nomes.join(', ')}${ids.length > 30 ? ` (+${ids.length - 30})` : ''}`);
    return null;
  };
  for (const nome of params(f)) {
    const v = String(ps[nome] ?? (query as any)[nome] ?? corpoIn[nome] ?? '').trim();
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(v)) return { erro: `falta o id "${nome}" (params)` };
    const erro = await nomear(nome, v);
    if (erro) return { erro };
    caminho = caminho.replace(`:${nome}`, encodeURIComponent(v));
  }
  const qs = new URLSearchParams();
  for (const k of f.query || []) {
    const v = query[k] ?? ps[k];
    if (v === undefined || v === null || v === '') continue;
    if (k === 'leadId') { const erro = await nomear(k, v); if (erro) return { erro }; }
    qs.set(k, String(v));
  }
  for (const [k, v] of Object.entries(corpo)) {
    if (['leadId', 'toLeadId', 'sourceId', 'leadIds', 'userId', 'pipelineId', 'departmentId', 'stageId', 'stageIds'].includes(k) && v) { const erro = await nomear(k, v); if (erro) return { erro }; }
    else linhas.push(`${ROTULO[k] || k}: ${typeof v === 'boolean' ? (v ? 'sim' : 'não') : curto(v)}`);
  }
  return { f, url: `${caminho}${qs.toString() ? `?${qs}` : ''}`, corpo: f.m === 'GET' ? undefined : corpo, linhas };
}
const ROTULO: Record<string, string> = { leadId: 'Cliente', toLeadId: 'Para o card', sourceId: 'Card que será unido', leadIds: 'Clientes', userId: 'Pessoa', pipelineId: 'Funil', stageId: 'Etapa', stageIds: 'Etapas', departmentId: 'Setor', id: 'Item', msgId: 'E-mail', accountEmailId: 'Caixa', messageId: 'Mensagem', attachmentId: 'Arquivo', contactId: 'Contato',
  active: 'Ligar', paused: 'Pausar', archived: 'Arquivar', starred: 'Favoritar', pinned: 'Fixar', done: 'Concluída', content: 'Texto', title: 'Título', dueAt: 'Quando', name: 'Nome', value: 'Valor', amount: 'Valor', status: 'Status', date: 'Data', description: 'Descrição', phone: 'Telefone', email: 'E-mail', bank: 'Banco', banco: 'Banco', answer: 'Resposta', previewText: 'Mensagem' };

/** Texto do cartão Confirmar: o que a rota faz + em quem + com quais valores (montado no servidor, não pelo modelo). */
export const descreverPedido = (x: Pedido) => `${x.f.desc.charAt(0).toUpperCase()}${x.f.desc.slice(1)}.${x.linhas.length ? `\n${x.linhas.join('\n')}` : ''}${x.f.aviso ? `\nATENÇÃO: ${x.f.aviso}` : ''}`;

const SEGREDO = /token|secret|passwo?rd|senha|api_?key|apikey|base64|p256dh|^auth$|credential|private_?key|app_?secret|verify_?token|access_?token|refresh_?token|lead_?intake/i;
/** Valor que parece token/chave (longo, sem espaço, com letras e números) ou prefixo conhecido: nunca vai pro modelo. */
const PARECE_TOKEN = /^(?:sk-|eyJ|ghp_|xox[bap]-|EAA[A-Za-z0-9]{10,}|AIza)|^[A-Za-z0-9_\-+/=.]{48,}$/;
/** Texto (erro de rota, resposta) sem pedaço que pareça token ou chave. */
export function limparSegredos(t: string): string {
  return String(t ?? '').replace(/(?:sk-|eyJ|ghp_|xox[bap]-|AIza)[A-Za-z0-9_\-.]{8,}|\b[A-Za-z0-9_\-+/=]{48,}\b/g, '[segredo omitido]');
}
/** Resposta da rota enxuta pro modelo: sem segredos nem binários, listas e textos cortados. */
export function enxugar(v: unknown, nivel = 0, maxItens = 150): unknown {
  if (typeof v === 'string' && PARECE_TOKEN.test(v) && /[A-Za-z]/.test(v) && /\d/.test(v) && !/^\d{4}-\d{2}-\d{2}/.test(v)) return '[segredo omitido]';
  if (v === null || typeof v !== 'object') return typeof v === 'string' && v.length > (maxItens > 40 ? 300 : 120) ? `${v.slice(0, maxItens > 40 ? 300 : 120)}…` : v;
  if (nivel > 5) return '…';
  if (Array.isArray(v)) {
    const itens = v.slice(0, maxItens).map((x) => enxugar(x, nivel + 1, maxItens));
    return v.length > maxItens ? [...itens, `(+${v.length - maxItens} itens não mostrados)`] : itens;
  }
  if ((v as any).type === 'Buffer') return '(arquivo)';
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (!SEGREDO.test(k)) out[k] = enxugar(x, nivel + 1, maxItens);
  return out;
}

/** Contas feitas sobre a lista INTEIRA (antes de cortar), pro modelo não somar no olho: quantidade, somas e somas por status. */
export function totais(v: unknown): Record<string, unknown> | null {
  const listas: [string, unknown[]][] = Array.isArray(v) ? [['lista', v]] : v && typeof v === 'object' ? Object.entries(v as Record<string, unknown>).filter((e): e is [string, unknown[]] => Array.isArray(e[1])) : [];
  const out: Record<string, unknown> = {};
  for (const [nome, l] of listas) {
    if (l.length < 6) continue;
    const soma: Record<string, number> = {};
    const porStatus: Record<string, Record<string, number>> = {};
    for (const it of l as any[]) {
      if (!it || typeof it !== 'object') continue;
      const st = typeof it.status === 'string' ? it.status : typeof it.type === 'string' ? it.type : '';
      const g = st ? (porStatus[st] ||= { itens: 0 }) : null;
      if (g) g.itens++;
      for (const [k, x] of Object.entries(it)) {
        if (!/amount|value|valor|total|cents/i.test(k) || typeof x !== 'number' || !Number.isFinite(x)) continue;
        soma[k] = Math.round(((soma[k] || 0) + x) * 100) / 100;
        if (g) g[k] = Math.round(((g[k] || 0) + x) * 100) / 100;
      }
    }
    out[nome] = { itens: l.length, ...(Object.keys(soma).length ? { soma } : {}), ...(Object.keys(porStatus).length ? { porStatus } : {}) };
  }
  return Object.keys(out).length ? out : null;
}

const LIMITE = 28000;
export function resposta(v: unknown): unknown {
  const tot = totais(v);
  let t = JSON.stringify(enxugar(v) ?? null);
  if (t.length > LIMITE) t = JSON.stringify(enxugar(v, 0, 40));
  const dados = t.length > LIMITE ? `${t.slice(0, LIMITE)}…` : JSON.parse(t);
  if (!tot && t.length <= LIMITE) return dados;
  return { ...(tot ? { totais: tot } : {}), dados, ...(t.length > LIMITE ? { aviso: 'resposta grande, cortada: os totais valem pra lista inteira; pra detalhe, filtre por cliente/período' } : {}) };
}
