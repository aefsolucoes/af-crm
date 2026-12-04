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
    else linhas.push(`${k}: ${curto(v)}`);
  }
  return { f, url: `${caminho}${qs.toString() ? `?${qs}` : ''}`, corpo: f.m === 'GET' ? undefined : corpo, linhas };
}
const ROTULO: Record<string, string> = { leadId: 'Cliente', toLeadId: 'Para o card', sourceId: 'Card que será unido', leadIds: 'Clientes', userId: 'Pessoa', pipelineId: 'Funil', stageId: 'Etapa', stageIds: 'Etapas', departmentId: 'Setor', id: 'Item', msgId: 'E-mail', accountEmailId: 'Caixa', messageId: 'Mensagem', attachmentId: 'Arquivo', contactId: 'Contato' };

/** Texto do cartão Confirmar: o que a rota faz + em quem + com quais valores (montado no servidor, não pelo modelo). */
export const descreverPedido = (x: Pedido) => `${x.f.desc.charAt(0).toUpperCase()}${x.f.desc.slice(1)}.${x.linhas.length ? `\n${x.linhas.join('\n')}` : ''}${x.f.aviso ? `\nATENÇÃO: ${x.f.aviso}` : ''}`;

const SEGREDO = /token|secret|passwo?rd|senha|api_?key|base64|p256dh|^auth$|credential/i;
/** Resposta da rota enxuta pro modelo: sem segredos nem binários, listas e textos cortados. */
export function enxugar(v: unknown, nivel = 0): unknown {
  if (v === null || typeof v !== 'object') return typeof v === 'string' && v.length > 700 ? `${v.slice(0, 700)}…` : v;
  if (nivel > 5) return '…';
  if (Array.isArray(v)) return v.length > 40 ? [...v.slice(0, 40).map((x) => enxugar(x, nivel + 1)), `(+${v.length - 40} itens — filtre a consulta)`] : v.map((x) => enxugar(x, nivel + 1));
  if (typeof (v as any).type === 'string' && (v as any).type === 'Buffer') return '(arquivo)';
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (!SEGREDO.test(k)) out[k] = enxugar(x, nivel + 1);
  return out;
}
export function resposta(v: unknown): unknown {
  const t = JSON.stringify(enxugar(v) ?? null);
  return t.length > 16000 ? { parcial: true, dados: `${t.slice(0, 16000)}…`, aviso: 'resposta grande, cortada — filtre por cliente/período' } : JSON.parse(t);
}
