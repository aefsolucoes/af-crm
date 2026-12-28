import { useState } from 'react';
import { Star, Check } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from '@/components/ui/toast';
import api from '@/lib/api';
import { formatCurrency } from '@/lib/utils';

/* Pedaços compartilhados entre a aba Análise de Crédito e o bloco de análises dentro do card. */

export type Bank = 'CREDIMORAR' | 'CREDITAS' | 'INTER' | 'CASHME';
export const BANKS: { key: Bank; label: string; short: string }[] = [
  { key: 'CREDIMORAR', label: 'Santander', short: 'Santander' }, // sem "Credimorar" na tela (Fabio 17/11)
  { key: 'CREDITAS', label: 'Creditas', short: 'Creditas' },
  { key: 'INTER', label: 'Banco Inter', short: 'Inter' },
  { key: 'CASHME', label: 'CashMe', short: 'CashMe' }, // Fabio 28/12: banco novo do Home Equity (extensão própria)
];

export const STATUS: Record<string, { label: string; cls: string }> = {
  REQUESTED: { label: 'Na fila', cls: 'bg-slate-100 text-slate-600' },
  RUNNING: { label: 'Rodando', cls: 'bg-blue-50 text-blue-600' },
  SENT: { label: 'Enviada', cls: 'bg-indigo-50 text-indigo-600' },
  APPROVED: { label: 'Aprovado', cls: 'bg-emerald-50 text-emerald-600' },
  CONDITIONAL: { label: 'Aprovado condicional', cls: 'bg-teal-50 text-teal-700' },
  REJECTED: { label: 'Reprovado', cls: 'bg-red-50 text-red-500' },
  FAILED: { label: 'Falhou', cls: 'bg-orange-50 text-orange-600' },
  CHECK: { label: 'Conferir', cls: 'bg-amber-50 text-amber-600' },
  INCOMPLETE: { label: 'Incompleto', cls: 'bg-amber-50 text-amber-600' },
  TEST: { label: 'Teste', cls: 'bg-slate-100 text-slate-500' },
};
export const MANUAL_STATUS = ['SENT', 'APPROVED', 'CONDITIONAL', 'REJECTED', 'CHECK', 'FAILED'];

export interface Analysis {
  id: string; bank: Bank; status: string; kind?: string; detail: string | null; dryRun: boolean; source: string; chosen: boolean;
  /** O banco acusou "Cadastro Divergente" (nome/CPF/nascimento não batem) na última rodada e nada decisivo veio depois. */
  cadDiv?: boolean;
  holderName?: string | null; requestedValue?: number | null; proposalNumber: string | null; approvedValue: number | null; netValue?: number | null; termMonths: number | null; rate: string | null; indexer: string | null;
  firstInstallment: number | null; lastInstallment: number | null; conditions: string | null;
  /** Creditas: todas as opções aprovadas que o portal mostrou; `escolhida` = a que vale (o CRM escolhe pelo pedido; a equipe troca com "Seguir com esta"). */
  options?: OpcaoCreditas[] | null;
  requestedAt: string; finishedAt: string | null; updatedAt: string; createdAt: string;
}
export interface OverrideData {
  valorImovel?: string; valorEmprestimo?: string; renda?: string; prazo?: string; rendaParticipante?: string; inverter?: boolean;
  soTitular?: boolean; // só no nome do titular: o outro fica fora (idade — 02/11; não é cônjuge de quem aprovou — 05/11; ou escolha da equipe)
  escolhaManual?: boolean; // a equipe escolheu quem entra: as regras automáticas não mexem (05/11)
}
/** 00000000000 / 000.000.000-00 → 000.000.000-00 (outro formato fica como está; vazio = ''). */
/** Mesma pessoa? Nome no portal do banco costuma vir abreviado ("Rafaela Andrade" x "Rafaela Aparecida de Andrade"): igual se o 1º e o último nome batem (Fabio 15/10: aparecia "(2º participante)" sem existir 2º). */
export function sameWho(a?: string | null, b?: string | null): boolean {
  const t = (x?: string | null) => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/\s+/).filter((w) => w.length > 0 && !['de', 'da', 'do', 'dos', 'das', 'e'].includes(w));
  const x = t(a), y = t(b);
  if (!x.length || !y.length) return true;
  return x[0] === y[0] && x[x.length - 1] === y[y.length - 1];
}

export function fmtCpf(v?: string | null): string {
  const d = String(v || '').replace(/\D/g, '');
  return d.length === 11 ? d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4') : String(v || '').trim();
}

/** Resultado FINAL (aprovou/reprovou) de um banco pra um participante, com o crédito pedido naquela rodada. `flip` = mudou de aprovado↔reprovado em relação ao anterior. */
export interface Verdict { id: string; bank: Bank; holderName: string | null; status: string; approvedValue: number | null; netValue: number | null; requestedValue: number | null; at: string; flip: boolean }

export interface BoardLead {
  id: string; name: string; stage: string; status: string;
  requested: { creditValue: number; propertyValue: number; term: string | null };
  card: { name1: string; name2: string; cpf1?: string; cpf2?: string; income1: string; income2: string; propertyValue: string; creditValue: string; term: string };
  overrides: Partial<Record<Bank, OverrideData>>;
  inPre: boolean; autoPaused?: boolean;
  /** Card na etapa "Análise CAIXA" (aba própria na Análise de Crédito) e uma linha com o andamento da CAIXA: consulta, cadastro, análise. */
  inCaixa?: boolean; caixaEtapa?: string | null;
  /** Reprovado em todos os bancos com a IA do card desligada: a negativa não sai sozinha — mostra o botão "Avisar negativa". */
  rejectionPending?: boolean;
  /** Creditas pediu a Autorização SCR Bacen assinada: PENDING/ASKED/SENDING = consulta do Creditas TRAVADA; SENT = enviada à Creditas; NOTED = só registrado. */
  scr?: { status: 'PENDING' | 'ASKED' | 'SENDING' | 'SENT' | 'NOTED'; at: string | null; askedAt: string | null; sentAt: string | null; creditasId: string | null; holderName?: string | null; holderCpf?: string | null } | null; preAnaliseAt?: string | null; ran: boolean; lastRunAt: string | null;
  latest: Partial<Record<Bank, Analysis>>; history: Analysis[]; verdicts?: Verdict[]; chosenId: string | null;
  /** Última análise de cada banco por participante (o 2º, rodado no nome dele, não esconde o 1º). */
  latestP1?: Partial<Record<Bank, Analysis>>; latestP2?: Partial<Record<Bank, Analysis>>;
  /** Por que NÃO rodou (banco × participante sem análise): frase pronta do servidor. */
  notRun?: Partial<Record<Bank, { p1?: string; p2?: string }>>;
}

/** Resumo curto dos ajustes de um banco, pra mostrar na linha. */
export function overrideSummary(o?: OverrideData): string {
  if (!o) return '';
  return [
    o.valorImovel ? `imóvel ${o.valorImovel}` : '', o.valorEmprestimo ? `financ. ${o.valorEmprestimo}` : '', o.renda ? `renda ${o.renda}` : '',
    o.rendaParticipante ? `renda 2º ${o.rendaParticipante}` : '', o.prazo ? `prazo ${o.prazo}` : '', o.inverter ? 'participantes invertidos' : '',
    o.soTitular ? 'só no nome do titular' : '',
  ].filter(Boolean).join(' · ');
}

export interface PropostaPortal {
  numero: string; data?: string | null; nome?: string | null; cpf?: string | null; status?: string | null; produto?: string | null; aprovado?: boolean;
  valorPedido?: number | null; valorAprovado?: number | null; prazo?: number | null; taxa?: string | null; indexador?: string | null; primeira?: number | null; ultima?: number | null;
}

export interface LeadAnalyses {
  /** Proposta anotada SÓ no card (Instituição + Nº da proposta), sem análise no CRM: dá pra pedir uma conferência no portal. */
  cardProposal?: { bank: Bank; numero: string } | null;
  eligible: boolean;
  rejectionPending?: boolean;
  /** Em contratação (documentação completa), 2+ bancos aprovados e nenhuma ⭐: o botão "Mandar propostas pra escolher" (Fabio 12/11). `sentAt` = quando as propostas já foram ao cliente. */
  choicePending?: { bancos: Bank[]; sentAt: string | null; aiOn: boolean } | null;
  latest: Partial<Record<Bank, Analysis>>;
  latestP1?: Partial<Record<Bank, Analysis>>; latestP2?: Partial<Record<Bank, Analysis>>;
  history: Analysis[];
  chosenId: string | null;
  /** A proposta aprovada que o cliente vai seguir (escolhida ou única aprovada) e se a tela deve mostrar só ela (card já depois da aprovação). */
  followed?: Analysis | null; onlyFollowed?: boolean; autoPaused?: boolean;
  /** Aprovações avisadas ao cliente sem análise aprovada no CRM com o mesmo banco e valor (lançadas à mão no card). */
  avisosSemAnalise?: { inst: string; val: string; prazo: string; parcela: string; at: string }[];
  /** TODAS as aprovações do cliente, uma por proposta (Fabio 05/11: "precisa aparecer todas as aprovações"). */
  aprovacoes?: Analysis[];
  /** Propostas enviadas ao banco cujo resultado o CRM nunca leu. */
  semResultado?: { bank: Bank; proposalNumber: string; holderName: string | null; requestedValue: number | null; enviadaEm: string }[];
  /** Busca de propostas no portal do banco, pedida no card (Fabio 05/11) — por banco. */
  buscaPortal?: Record<string, { status: 'FILA' | 'RODANDO' | 'FEITO' | 'ERRO'; pedidoEm: string; por?: string; fim?: string; erro?: string | null; propostas?: PropostaPortal[] }> | null;
  overrides?: Partial<Record<Bank, OverrideData>>;
  participants?: { name1: string; name2: string; inverted: boolean };
  extensions: Record<Bank, { online: boolean; lastSeenAt: string | null; extId?: string | null; loginNeeded?: boolean }>;
}

/** Análises de crédito de UM card (compartilhado entre o bloco do card e a barra lateral). */
export function useLeadAnalyses(leadId: string) {
  return useQuery<LeadAnalyses>({
    queryKey: ['credit-lead', leadId],
    queryFn: async () => (await api.get(`/api/credit-analysis/lead/${leadId}`)).data,
    refetchInterval: 30_000,
    retry: false,
  });
}

/** Campos soltos de Financiamento que a "carta de aprovação" (análises) já mostra — somem do card quando o cliente tem análise. */
export const FIELDS_FROM_ANALYSES = ['instituicao', 'num_proposta', 'taxa_efetiva', 'indexador', 'primeira_parcela', 'ultima_parcela'];

export function ago(d: string | null | undefined): string {
  if (!d) return '';
  const min = Math.round((Date.now() - new Date(d).getTime()) / 60000);
  if (min < 1) return 'agora';
  if (min < 60) return `há ${min} min`;
  if (min < 60 * 24) return `há ${Math.round(min / 60)} h`;
  return new Date(d).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
}

/** "11/11 13:52" (com o ano quando não é o ano corrente). */
export function dataHora(d: string | null | undefined): string {
  if (!d) return '';
  const dt = new Date(d);
  const mesmoAno = dt.getFullYear() === new Date().getFullYear();
  return dt.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', ...(mesmoAno ? {} : { year: '2-digit' }), hour: '2-digit', minute: '2-digit' }).replace(',', '');
}
/** Quando a análise rodou e quando chegou o último retorno (Fabio 11/11: "coloca a hora e datas das análises de crédito de cada cliente"). */
export function QuandoRodou({ a }: { a: Pick<Analysis, 'kind' | 'requestedAt' | 'createdAt' | 'finishedAt' | 'updatedAt'> }) {
  const inicio = a.requestedAt || a.createdAt;
  const fim = a.finishedAt || a.updatedAt;
  const mostraFim = !!fim && !!inicio && new Date(fim).getTime() - new Date(inicio).getTime() > 2 * 60_000;
  return (
    <div className="text-[10px] leading-snug text-slate-400" title={`Pedido: ${dataHora(inicio)}${fim ? ` · último retorno: ${dataHora(fim)}` : ''}`}>
      {a.kind === 'CHECK' ? 'conferido' : 'rodou'} {dataHora(inicio)}{mostraFim ? <> · retorno {dataHora(fim)}</> : null}
    </div>
  );
}

export const isDesqualificado = (detail?: string | null) => /N[ÃA]O RODEI|n[aã]o conformidade|recusou antes de consultar|CPF j[aá] possui uma proposta ativa na Creditas/i.test(detail || '');

/** Resumo de UMA linha do que aconteceu (erro, recusa, motivo): o trecho útil do detalhe, sem o "Titular na análise: …". Vazio quando não há o que explicar. */
export function reasonOf(a?: Analysis): string {
  if (!a || !['FAILED', 'CHECK', 'INCOMPLETE', 'REJECTED'].includes(a.status)) return '';
  const t = String(a.detail || '').replace(/Titular na análise:[^.]*\.\s*/i, '').replace(/\s+/g, ' ').trim();
  const m = /(Mas n[aã]o consegui.*|N[AÃ]O RODEI.*|RESULTADO:.*|Erro.*|A extens[aã]o.*)/i.exec(t);
  const x = (m ? m[1] : t).replace(/^RESULTADO:\s*/i, '');
  return x.length > 130 ? `${x.slice(0, 129)}…` : x;
}

/** Card que JÁ SEGUIU adiante com aprovação (saiu da Pré-Análise e algum banco aprovou): o banco que nunca rodou ou só tem falha técnica antiga NÃO é pendência
 *  (Fabio 20/10: "esconde os falsos pendentes"). Quem ainda está na Pré-Análise continua mostrando tudo. */
export function jaSeguiuAprovado(l: Pick<BoardLead, 'inPre' | 'latest'>): boolean {
  return !l.inPre && Object.values(l.latest || {}).some((a) => !!a && (a.status === 'APPROVED' || a.status === 'CONDITIONAL'));
}
const falhaTecnicaAntiga = (a?: Analysis) => !!a && a.status === 'FAILED' && !isDesqualificado(a.detail);

/** Célula de um participante: o selo + o motivo (por que falhou/reprovou/ficou em conferir) ou, sem análise, por que NÃO rodou. */
export function ParticipantCell({ a, why, quieto, scrLock }: { a?: Analysis; why?: string; quieto?: boolean; scrLock?: boolean }) {
  const r = reasonOf(a);
  // Desqualificado por regra do IMÓVEL/proposta (vale pros dois participantes): o 2º participante também aparece como "Desqualificado" (Fabio 17/10), em vez de "—".
  const herdado = !a && !!why && /regra que vale para os dois participantes/i.test(why);
  // Card já aprovado que seguiu adiante: banco que nunca rodou ou falha técnica antiga viram cinza, sem cara de pendência.
  if (quieto && !herdado && !a) return <span className="text-[11px] text-slate-300" title={why || 'Não precisou rodar neste banco: o cliente já foi aprovado em outro'}>— não precisou</span>;
  if (quieto && falhaTecnicaAntiga(a)) {
    return (
      <div className="space-y-0.5" title={String(a?.detail || '')}>
        <span className="inline-block px-2 py-0.5 rounded-full text-xs font-medium bg-slate-100 text-slate-400">Falha antiga</span>
        <div className="text-[10px] leading-snug text-slate-400">ignorada: cliente já aprovado</div>
      </div>
    );
  }
  return (
    <div className="space-y-0.5">
      {herdado ? <span className="inline-block px-2 py-0.5 rounded-full text-xs font-medium bg-red-50 text-red-500">Desqualificado</span> : <Badge a={a} scrLock={scrLock} />}
      {r && <div className="text-[10px] leading-snug text-slate-500 max-w-[190px]" title={String(a?.detail || '')}>{r}</div>}
      {!a && why && <div className="text-[10px] leading-snug text-amber-600 max-w-[190px]" title={why}>{why.length > 130 ? `${why.slice(0, 129)}…` : why}</div>}
    </div>
  );
}

export function Badge({ a, scrLock }: { a?: Analysis; scrLock?: boolean }) {
  if (!a) return <span className="text-xs text-slate-300">—</span>;
  // Creditas travada esperando o formulário SCR Bacen assinado (Fabio 23/10): a análise DESTE participante não está "em análise" — está esperando o formulário voltar.
  if (scrLock && a.status !== 'REJECTED' && a.status !== 'APPROVED' && a.status !== 'CONDITIONAL') return (
    <div className="space-y-0.5"><div className="flex items-center gap-1"><span className="inline-block px-2 py-0.5 rounded-full text-xs font-medium bg-amber-100 text-amber-700">Aguardando formulário SCR</span></div></div>
  );
  // Santander devolveu "Cadastro Divergente" (nome/CPF/nascimento não batem): mostra isso, não "Falhou"/"Enviada" (Fabio 25/10). O CRM já pergunta ao cliente e refaz a análise quando ele corrige.
  if (a.cadDiv && a.status !== 'APPROVED' && a.status !== 'CONDITIONAL' && a.status !== 'REJECTED') return (
    <div className="space-y-0.5">
      <div className="flex items-center gap-1"><span className="inline-block px-2 py-0.5 rounded-full text-xs font-medium bg-orange-100 text-orange-700" title="O banco acusou divergência no cadastro (nome, CPF ou data de nascimento). Confirme os dados com o cliente e corrija o card; a análise é refeita.">Cadastro divergente</span></div>
      <QuandoRodou a={a} />
    </div>
  );
  const baseStatus = STATUS[a.status] || { label: a.status, cls: 'bg-slate-100 text-slate-500' };
  // Falha por REGRA do banco/imóvel (mínimo do imóvel, terreno, saldo devedor…) aparece como "Desqualificado" (vale como reprovado), não como "Falhou" (Fabio 14/10).
  const desq = a.status === 'FAILED' && isDesqualificado(a.detail);
  // Proposta já enviada ao banco e o resultado final ainda não saiu (a conferência fica lendo o portal): "Em análise" — não "Rodando" nem "Enviada" (Fabio 14/10).
  const emAnalise = a.status === 'SENT' || (a.kind === 'CHECK' && (a.status === 'REQUESTED' || a.status === 'RUNNING'));
  const s = a.status === 'APPROVED' && /aprovad[oa] a menor/i.test(a.detail || '') ? { ...baseStatus, label: 'Aprovado a menor' } : desq ? { label: 'Desqualificado', cls: 'bg-red-50 text-red-500' } : emAnalise ? { label: 'Em análise', cls: 'bg-indigo-50 text-indigo-600' } : baseStatus;
  return (
    <div className="space-y-0.5">
      <div className="flex items-center gap-1">
        <span className={`inline-block px-2 py-0.5 rounded-full text-xs font-medium ${s.cls}`}>{s.label}</span>
        {a.chosen && <Star size={13} className="text-amber-500 fill-amber-400" />}
      </div>
      {(a.status === 'APPROVED' || a.status === 'CONDITIONAL') && a.approvedValue ? <div className="text-[11px] text-slate-600 font-medium">{formatCurrency(a.approvedValue)}</div> : null}
      <QuandoRodou a={a} />
    </div>
  );
}



/** Números das propostas já rodadas num banco (do participante `who`, se informado), da mais nova pra mais antiga, sem repetir; cada uma com o último resultado conhecido (Fabio 21/10: o card
 *  "Reprovado" também mostra o número das propostas que foram rodadas). */
export function propostasRodadas(history: Analysis[] | undefined, bank: Bank, who?: 'p1' | 'p2', name1?: string | null): { numero: string; status: string }[] {
  const ehP1 = (a: Analysis) => !a.holderName || !name1 || sameWho(a.holderName, name1);
  const rows = (history || [])
    .filter((a) => a.bank === bank && !a.dryRun && !!a.proposalNumber && a.source !== 'AI_SIM' && (!who || (who === 'p1' ? ehP1(a) : !ehP1(a))))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const out: { numero: string; status: string }[] = [];
  for (const a of rows) {
    const n = String(a.proposalNumber);
    if (out.some((o) => o.numero === n)) continue;
    const doMesmo = rows.filter((r) => r.proposalNumber === n);
    out.push({ numero: n, status: (doMesmo.find((r) => ['APPROVED', 'CONDITIONAL', 'REJECTED'].includes(r.status)) || doMesmo[0]).status });
  }
  return out;
}

export function PropostasRodadas({ lista }: { lista: { numero: string; status: string }[] }) {
  if (!lista.length) return null;
  return (
    <p className="text-[11px] text-slate-500 mt-0.5">
      Proposta{lista.length > 1 ? 's' : ''} rodada{lista.length > 1 ? 's' : ''}: {lista.map((p, i) => (
        <span key={p.numero}>{i > 0 ? ' · ' : ''}<span className="font-medium text-slate-600">nº {p.numero}</span> <span className="text-slate-400">({(STATUS[p.status]?.label || p.status).toLowerCase()})</span></span>
      ))}
    </p>
  );
}

/** Uma opção da aprovação da Creditas (Fabio 14/11). Ver apps/api/src/services/creditas-opcoes.service.ts. */
export interface OpcaoCreditas {
  n: number | null; selos: string[]; credito: number | null; liquido: number | null; parcela: number | null; prazo: number | null;
  taxa: string | null; indexer: string | null; pos: boolean; texto: string; escolhida?: boolean;
}

/** Lista das opções que a Creditas aprovou no portal, com a escolhida marcada e "Seguir com esta" nas outras. Some quando há só uma opção. */
export function OpcoesCreditas({ a }: { a: Analysis }) {
  const qc = useQueryClient();
  const [trocando, setTrocando] = useState<number | null>(null);
  const ops = Array.isArray(a.options) ? a.options : [];
  if (a.bank !== 'CREDITAS' || !['APPROVED', 'CONDITIONAL'].includes(a.status) || ops.length < 2) return null;
  const rotulo = (o: OpcaoCreditas) => `${o.n ? `P${o.n}` : 'Opção'}${o.selos.filter((s) => !/fixad/i.test(s)).length ? ` · ${o.selos.filter((s) => !/fixad/i.test(s)).join(' + ')}` : ''}`;
  async function seguir(i: number) {
    const o = ops[i];
    if (!window.confirm(`Seguir com ${rotulo(o)}?\n\nLíquido ${o.liquido ? formatCurrency(o.liquido) : '—'} · ${o.prazo || '—'} meses · 1ª parcela ${o.parcela ? formatCurrency(o.parcela) : '—'} · ${o.taxa || ''}\n\nVale nas próximas conferências. O aviso ao cliente NÃO sai sozinho (use "Avisar cliente").`)) return;
    setTrocando(i);
    try {
      await api.post(`/api/credit-analysis/${a.id}/opcao`, { i });
      toast('Opção trocada', 'success');
      qc.invalidateQueries({ queryKey: ['credit-board'] });
      qc.invalidateQueries({ queryKey: ['credit-lead'] });
    } catch (err: any) {
      toast(err?.response?.data?.error || 'Erro ao trocar a opção', 'error');
    } finally { setTrocando(null); }
  }
  return (
    <div className="rounded-md border border-af-border bg-slate-50/60 px-2 py-1.5 space-y-1">
      <div className="text-[11px] font-medium text-slate-600">Opções aprovadas no portal ({ops.length})</div>
      {ops.map((o, i) => (
        <div key={i} className={`flex items-start justify-between gap-2 text-[11px] ${o.escolhida ? 'text-emerald-700' : 'text-slate-600'}`}>
          <div>
            <span className="font-medium">{rotulo(o)}</span> <span className="text-slate-400">({o.pos ? 'pós-fixada' : 'pré-fixada'})</span>
            <div>{[o.liquido ? `líquido ${formatCurrency(o.liquido)}` : '', o.prazo ? `${o.prazo} meses` : '', o.parcela ? `parcela ${formatCurrency(o.parcela)}` : '', o.taxa || ''].filter(Boolean).join(' · ')}</div>
          </div>
          {o.escolhida
            ? <span className="flex items-center gap-1 shrink-0 text-emerald-700"><Check size={11} /> Escolhida</span>
            : <button onClick={() => seguir(i)} disabled={trocando !== null} className="shrink-0 px-2 py-0.5 rounded border border-af-border bg-white text-slate-600 hover:bg-slate-50 disabled:opacity-50">{trocando === i ? 'Trocando…' : 'Seguir com esta'}</button>}
        </div>
      ))}
    </div>
  );
}
