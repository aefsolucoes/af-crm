'use client';
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { UserPlus, ShieldCheck, RotateCcw, Search, FileSearch } from 'lucide-react';
import api from '@/lib/api';
import { cn, formatCurrency } from '@/lib/utils';
import { toast } from '@/components/ui/toast';
import { Modal } from '@/components/ui/modal';
import { VistoriaCaixaButton } from './vistoria-caixa-button';
import { PropostaSiopiPanel } from './proposta-siopi-panel';

/* Bloco "CAIXA" na aba Financiamento do card (Fabio 03/11: "NÃO ACHEI O BOTÃO PARA RODAR CADASTRO NA CAIXA E TBM OUTRO BOTÃO ESCRITO, RODAR ANÁLISE DE CRÉDITO
 * NA CAIXA" + "OS BOTÕES DEVEM FICAR DENTRO DA ABA DE FINANCIAMENTO, ONDE FICA A PARTE DA CAIXA"). Mesma fila da extensão "Cadastro CAIXA" do painel CAIXA da Análise
 * de Crédito. Estado: GET /api/caixa-cadastro/:id/card (`mostrar` false = o card não tem nada da CAIXA → o bloco some); ações: POST /:id/card/cadastro e
 * /:id/card/analise. O clique na análise é a autorização da Avaliação de Risco pra este cliente — fica na anotação com o nome. Avaliação que já rodou → "Rodar análise
 * CAIXA de novo" (Jézer/Fernanda depois da autorização do PV): a extensão reabre a avaliação que deu erro e clica em Avançar lá, sem preencher outra. */
/** 'cadastro' (Fabio 11/11): só falta o cadastro gravado — não trava; o CRM faz o cadastro e a análise sai sozinha depois. */
type Trava = { tipo: 'andamento' | 'feito' | 'falta' | 'cadastro'; msg: string } | null;
interface Part { ordem: number; nome: string; papel?: string; semRenda: boolean; consultado: boolean; consulta?: string | null; alertaConsulta?: string | null; cadastro: string | null; falta: string[] }
interface Refazer { proposta: string | null; data: string | null; produto: string | null; resultado: string | null }
interface Estado {
  mostrar: boolean;
  /** Botão "Consultar na CAIXA" (Fabio 11/11): card aberto, sem pedido da CAIXA ainda. */
  podeConsultar?: boolean;
  /** Botão "Consultar aprovação na CAIXA" (Fabio 14/11): a extensão abre o Caixa Aqui (Formulários Enviados) e consulta o cliente pelo CPF. */
  podeConsultarAprovacao?: boolean;
  consultaAprov?: { status: string; pedidoEm: string | null; fim: string | null; por: string | null; foraDoCrm: boolean } | null;
  pedido?: { em: string | null; por: string | null; resultado: 'andamento' | 'limpo' | 'ocorrencia' } | null;
  /** Cliente em OUTRO correspondente (Fabio 14/11): aviso + link pra anotação com os dados de renda; a análise de crédito fica segurada. */
  outroCorrespondente?: { codigos: { codigo: string; tipo: string }[]; desde: string | null; nota: { id: string; titulo: string; texto: string; em: string } | null } | null;
  produto: 'HE' | 'FH';
  fechado: string | null;
  temFicha: boolean;
  rotaCaixa: boolean;
  avaliacaoFeita: boolean;
  participantes: Part[];
  cadastro: { trava: Trava };
  analise: {
    trava: Trava; precisaConferir: boolean; produto: string;
    /** Aviso que NÃO trava o botão (Fabio 14/11: cliente em outro correspondente). */
    aviso?: string | null;
    /** Janela do "Cadastro CAIXA" mostra "rodar a análise em seguida" (Fabio 11/11). */
    podeEmSeguida?: boolean;
    tomador: string | null; incluir: string[]; fora: string[];
    valorImovel: unknown; valorCredito: unknown;
    avaliacao: { status: string; pedidoEm: string | null; inicio: string | null; fim: string | null; por: string | null; enviar: boolean; denovo: boolean; autorizacao: { por?: string; em?: string } | null; vezes: number } | null;
    denovo: { status: string; fim: string | null; resultado: string | null; refazer: Refazer | null } | null;
    resultado: string | null;
    /** SBPE/MCMV (só Financiamento) e SAC/PRICE da operação avaliada (Fabio 12/11) — null quando o CRM não sabe. */
    enquadramento?: string | null;
    amortizacao?: 'SAC' | 'PRICE' | null;
  };
}

const valor = (v: unknown) => (typeof v === 'number' ? formatCurrency(v) : String(v ?? '').trim() || '—');
const curto = (s: string) => s.split(/[:—]/)[0].trim();
const quando = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—');
const aguardando = (s: string | null) => !s || s === 'AGUARDANDO_NOVA_AVALIACAO';

/** Dado da renda que a CAIXA exige e nenhum documento trouxe (data de admissão, CNPJ da fonte pagadora): a equipe informa aqui e, com a ficha completa, o cadastro
 *  vai pra fila sozinho (Fabio 11/11: "rodar o cadastro sozinho sempre que tiver todos os documentos ou todas as informações"). */
function InformarRenda({ leadId, ordem, falta, onSaved }: { leadId: string; ordem: number; falta: string[]; onSaved: () => void }) {
  const pedeAdm = falta.some((f) => /admiss/i.test(f));
  const pedeCnpj = falta.some((f) => /cnpj/i.test(f));
  const [adm, setAdm] = useState('');
  const [cnpj, setCnpj] = useState('');
  const [busy, setBusy] = useState(false);
  const [erro, setErro] = useState<string | null>(null);
  if (!pedeAdm && !pedeCnpj) return null;
  const data = (v: string) => { const d = v.replace(/\D/g, '').slice(0, 8); return [d.slice(0, 2), d.slice(2, 4), d.slice(4)].filter(Boolean).join('/'); };
  const pronto = (pedeAdm && adm.length === 10) || (pedeCnpj && cnpj.replace(/\D/g, '').length === 14);
  async function gravar() {
    setBusy(true); setErro(null);
    try {
      await api.post(`/api/caixa-cadastro/${leadId}/dados-renda`, { ordem, ...(adm.length === 10 ? { admissao: adm } : {}), ...(cnpj.replace(/\D/g, '').length === 14 ? { cnpj } : {}) });
      setAdm(''); setCnpj('');
      toast('Gravado. Com a ficha completa, o cadastro vai pra fila da CAIXA sozinho.', 'success');
      onSaved();
    } catch (e: any) { setErro(e?.response?.data?.error || 'Não consegui gravar'); } finally { setBusy(false); }
  }
  return (
    <span className="mt-1 flex flex-wrap items-center gap-1.5">
      {pedeAdm && <input value={adm} onChange={(e) => setAdm(data(e.target.value))} inputMode="numeric" placeholder="Admissão dd/mm/aaaa" aria-label="Data de admissão" className="w-36 rounded-md border border-af-border px-2 py-1 text-xs text-slate-700 focus:outline-none focus:border-[#2261a8]" />}
      {pedeCnpj && <input value={cnpj} onChange={(e) => setCnpj(e.target.value.replace(/[^\d./-]/g, '').slice(0, 18))} inputMode="numeric" placeholder="CNPJ da fonte pagadora" aria-label="CNPJ da fonte pagadora" className="w-44 rounded-md border border-af-border px-2 py-1 text-xs text-slate-700 focus:outline-none focus:border-[#2261a8]" />}
      <button type="button" onClick={gravar} disabled={busy || !pronto} className="rounded-md border border-af-accent px-2 py-1 text-xs text-af-accent hover:bg-af-accent/10 disabled:opacity-50">{busy ? 'Gravando…' : 'Gravar'}</button>
      {erro && <span className="basis-full text-red-600">{erro}</span>}
    </span>
  );
}

export function CaixaCardButtons({ leadId, onDone }: { leadId: string; /** Recarrega o card (anotação nova). */ onDone?: () => void }) {
  const queryClient = useQueryClient();
  const [modal, setModal] = useState<'cadastro' | 'analise' | null>(null);
  const [enviar, setEnviar] = useState(true);
  const [conferido, setConferido] = useState(false);
  const [busy, setBusy] = useState(false);
  const [erro, setErro] = useState<string | null>(null);
  // Anotação com a renda aberta aqui mesmo (aviso de outro correspondente — no celular a conversa fica escondida atrás do card).
  const [notaAberta, setNotaAberta] = useState<string | null>(null);
  /** "Ver os dados de renda nas anotações": sobe a conversa até a anotação e pisca; mostra também o texto aqui no bloco. */
  function verNotaRenda(n: { id: string; texto: string }) {
    const el = typeof document !== 'undefined' ? document.getElementById(`note-${n.id}`) : null;
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.add('ring-2', 'ring-amber-400');
      setTimeout(() => el.classList.remove('ring-2', 'ring-amber-400'), 2500);
    }
    setNotaAberta((v) => (v ? null : n.texto));
  }
  const { data: estado, refetch } = useQuery<Estado>({
    queryKey: ['caixa-card', leadId],
    queryFn: async () => (await api.get(`/api/caixa-cadastro/${leadId}/card`)).data,
    // Na fila/rodando: atualiza sozinho pra o botão liberar quando a extensão terminar.
    refetchInterval: (q) => ([q.state.data?.cadastro?.trava, q.state.data?.analise?.trava].some((t) => t?.tipo === 'andamento') || ['FILA', 'RODANDO'].includes(String(q.state.data?.consultaAprov?.status || '')) ? 20_000 : false),
  });
  // Consulta do nome na CAIXA antes de qualquer documento (Fabio 11/11: "ele informar ou a gente") — a extensão consulta em Oportunidades de Negócios.
  async function consultar() {
    setBusy(true);
    try {
      const { data } = await api.post(`/api/caixa-cadastro/${leadId}/card/consulta`);
      toast(data?.mensagem || 'Consulta da CAIXA na fila');
      refetch();
      queryClient.invalidateQueries({ queryKey: ['caixa-painel'] });
      onDone?.();
    } catch (e: any) {
      toast(e?.response?.data?.error || 'Não consegui pedir a consulta agora', 'error');
    } finally { setBusy(false); }
  }
  const botaoConsulta = (
    <button
      onClick={consultar}
      disabled={busy}
      title="Consulta o nome de cada participante na CAIXA (Oportunidades de Negócios). Sem restrição: o CRM avisa o cliente e pergunta do Habite-se. Com restrição: pede pra ele conferir Serasa, SCPC e protesto. Nenhum documento é pedido antes do resultado."
      className="inline-flex items-center gap-1 rounded border border-blue-200 bg-blue-50 px-2 py-1 text-[11px] font-medium text-[#005CA9] hover:bg-blue-100 disabled:opacity-50"
    >
      <Search size={11} /> Consultar na CAIXA
    </button>
  );
  // Consulta da aprovação no Caixa Aqui (Fabio 14/11): avaliação rodada pelo CRM ou direto no portal — o resultado fica registrado no card.
  async function consultarAprovacao() {
    setBusy(true);
    try {
      const { data } = await api.post(`/api/caixa-cadastro/${leadId}/card/consultar-aprovacao`);
      toast(data?.mensagem || 'Consulta da aprovação na fila da CAIXA');
      refetch();
      queryClient.invalidateQueries({ queryKey: ['caixa-painel'] });
      onDone?.();
    } catch (e: any) {
      toast(e?.response?.data?.error || 'Não consegui pedir a consulta agora', 'error');
    } finally { setBusy(false); }
  }
  const ca = estado?.consultaAprov;
  const consultandoAprov = !!ca && ['FILA', 'RODANDO'].includes(ca.status);
  const botaoAprovacao = (estado?.podeConsultarAprovacao || consultandoAprov) ? (
    <button
      onClick={consultarAprovacao}
      disabled={busy || consultandoAprov}
      title={consultandoAprov ? 'A extensão está consultando no Caixa Aqui' : 'Abre o Caixa Aqui (Formulários Enviados), procura o cliente pelo CPF e registra no card o resultado da avaliação (aprovada, condicionada, reprovada, em processamento) e as condições. Nada é enviado ao cliente.'}
      className="inline-flex items-center gap-1 rounded border border-blue-200 bg-blue-50 px-2 py-1 text-[11px] font-medium text-[#005CA9] hover:bg-blue-100 disabled:opacity-50"
    >
      {consultandoAprov ? <span className="relative flex h-2 w-2"><span className="absolute inline-flex h-full w-full rounded-full bg-blue-400 opacity-75 animate-ping" /><span className="relative inline-flex rounded-full h-2 w-2 bg-blue-500" /></span> : <FileSearch size={11} />}
      {consultandoAprov ? 'Consultando aprovação…' : 'Consultar aprovação na CAIXA'}
    </button>
  ) : null;
  const linhaAprov = ca && ca.status && ca.status !== 'AGUARDANDO_NOVA_AVALIACAO'
    ? `${consultandoAprov ? (ca.status === 'FILA' ? 'na fila' : 'consultando') : curto(ca.status.replace(/^\s*RESULTADO:\s*/i, ''))} · ${quando(ca.fim || ca.pedidoEm)}${ca.foraDoCrm ? ' (rodada fora do CRM)' : ''}`
    : null;
  if (!estado?.mostrar) {
    if (!estado?.podeConsultar && !botaoAprovacao) return null;
    return (
      <div className="mt-3 rounded-lg border border-slate-200 bg-white p-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="flex h-4 w-4 items-center justify-center rounded text-[8px] font-bold text-white" style={{ background: '#005CA9' }}>CX</span>
          <span className="text-xs text-slate-500 mr-auto">{estado?.podeConsultar ? 'Cliente quer seguir pela CAIXA?' : 'CAIXA'}</span>
          {estado?.podeConsultar && botaoConsulta}
          {botaoAprovacao}
        </div>
        {linhaAprov && <p className="mt-1 truncate text-xs text-slate-600" title={ca?.status}><span className="text-slate-400">Aprovação:</span> {linhaAprov}</p>}
      </div>
    );
  }

  const a = estado.analise;
  const denovo = a.denovo; // já rodou → "Rodar análise CAIXA de novo"
  const refazer = denovo?.refazer || null;

  function abrir(qual: 'cadastro' | 'analise') {
    setEnviar(true); setConferido(false); setErro(null); setModal(qual);
  }

  async function rodar() {
    if (!modal) return;
    setBusy(true); setErro(null);
    try {
      // O cadastro nunca leva a análise junto (Fabio 17/11, Emerson: "era apenas para fazer o cadastro") — a análise é o 3º botão, clicado à parte.
      const corpo = modal === 'analise' ? { enviar, conferido, ...(denovo ? { denovo: true } : {}) } : { analise: false, enviar: true };
      const { data } = await api.post(`/api/caixa-cadastro/${leadId}/card/${modal}`, corpo);
      toast(data?.mensagem || 'Pedido na fila da CAIXA');
      setModal(null);
      refetch();
      queryClient.invalidateQueries({ queryKey: ['caixa-painel'] });
      onDone?.();
    } catch (e: any) {
      const msg = e?.response?.data?.error || 'Não consegui pedir agora';
      setErro(msg);
      toast(msg, 'error');
      refetch();
    } finally { setBusy(false); }
  }

  // Linhas de status: o que a extensão está fazendo / o que já foi feito.
  const tc = estado.cadastro.trava;
  const linhaCadastro = tc && tc.tipo !== 'falta' ? tc.msg
    : estado.participantes.length ? estado.participantes.map((p) => `${p.nome.split(' ')[0] || `${p.ordem}º`}: ${p.cadastro ? curto(p.cadastro).toLowerCase() : p.consultado ? 'consultado, sem cadastro' : 'sem consulta'}`).join(' · ')
    : 'sem ficha de cadastro nem participantes no card';
  const ta = a.trava;
  const operacao = [a.enquadramento, a.amortizacao].filter(Boolean).join(' · '); // "SBPE · SAC" ao lado do resultado (Fabio 12/11)
  const linhaAnalise = ta?.tipo === 'andamento' ? ta.msg
    : a.avaliacao ? `${curto(a.avaliacao.status).toLowerCase() || '—'} · ${quando(a.avaliacao.fim || a.avaliacao.pedidoEm)}${!aguardando(a.resultado) ? ` · resultado: ${a.resultado}${operacao ? ` (${operacao})` : ''}` : ''}${a.avaliacao.vezes > 1 ? ` · ${a.avaliacao.vezes}ª vez` : ''}`
    : 'não rodou';

  // ORDEM FIXA (Fabio 17/11: "primeiro a consulta, depois o cadastro, depois a análise, nessa ordem — só abre a próxima caixinha se a primeira tiver sido clicada"):
  // o Cadastro só libera depois que a consulta foi pedida, e a Análise só depois que o cadastro foi pedido.
  const consultaClicada = !!estado.pedido || estado.participantes.some((p) => p.consultado || !!p.cadastro);
  const cadastroClicado = estado.participantes.some((p) => !!p.cadastro) || !!a.avaliacao;
  const ordemFalta = (qual: 'cadastro' | 'analise') => (qual === 'cadastro' ? (consultaClicada ? null : 'Primeiro a consulta: clique em "Consultar na CAIXA"') : (cadastroClicado ? null : 'Primeiro o cadastro: clique em "Cadastro CAIXA"'));
  // Botão: desabilitado quando já está na fila/rodando (ou feito, no cadastro), o card não está aberto ou o passo anterior não foi clicado; o título diz por quê. "Falta" fica clicável: a janela mostra o que falta.
  const botao = (qual: 'cadastro' | 'analise', rotulo: string, titulo: string, Icone: typeof UserPlus) => {
    const t = estado[qual].trava;
    const antes = ordemFalta(qual);
    const travado = !!estado.fechado || !!antes || t?.tipo === 'andamento' || t?.tipo === 'feito';
    return (
      <button
        onClick={() => abrir(qual)}
        disabled={travado}
        title={estado.fechado || antes || (t && t.tipo !== 'falta' ? t.msg : titulo)}
        className="inline-flex items-center gap-1 rounded border border-blue-200 bg-blue-50 px-2 py-1 text-[11px] font-medium text-[#005CA9] hover:bg-blue-100 disabled:opacity-50"
      >
        {t?.tipo === 'andamento' ? <span className="relative flex h-2 w-2"><span className="absolute inline-flex h-full w-full rounded-full bg-blue-400 opacity-75 animate-ping" /><span className="relative inline-flex rounded-full h-2 w-2 bg-blue-500" /></span> : <Icone className="h-3 w-3" />}
        {rotulo}{t?.tipo === 'feito' ? ' ✓' : ''}
      </button>
    );
  };

  const travaModal = modal ? estado[modal].trava : null;
  const faltaPre = travaModal?.tipo === 'falta' ? travaModal.msg : null;
  const podeRodar = !busy && !faltaPre && !(modal === 'analise' && a.precisaConferir && !conferido);

  return (
    <div className="mt-3 rounded-lg border border-slate-200 bg-white p-3">
      <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500">
        <span className="flex h-4 w-4 items-center justify-center rounded text-[8px] font-bold text-white" style={{ background: '#005CA9' }}>CX</span> CAIXA
        <span className={cn('ml-1 rounded px-1 text-[9px] font-semibold normal-case', estado.produto === 'HE' ? 'bg-indigo-50 text-indigo-600' : 'bg-teal-50 text-teal-700')}>{estado.produto}</span>
      </div>
      <div className="space-y-0.5 text-xs">
        {estado.pedido && (
          <p className="truncate text-slate-600" title={estado.pedido.por || undefined}>
            <span className="text-slate-400">Consulta do nome:</span>{' '}
            {estado.pedido.resultado === 'limpo' ? 'sem restrição ✓' : estado.pedido.resultado === 'ocorrencia' ? 'com restrição ⚠️' : 'em andamento'} · {quando(estado.pedido.em)}
          </p>
        )}
        {/* Quem tem restrição (Fabio 18/11): uma linha por pessoa consultada — proponente, cônjuge ou outro proponente. */}
        {estado.participantes.some((p) => p.consultado) && (
          <ul className="space-y-0.5 pl-2">
            {estado.participantes.filter((p) => p.consultado).map((p) => {
              const restricao = p.consulta === 'Constam ocorrências';
              const limpo = p.consulta === 'Nada consta';
              return (
                <li key={p.ordem} className={cn('truncate', restricao || p.alertaConsulta ? 'font-medium text-amber-700' : 'text-slate-600')} title={p.alertaConsulta || p.consulta || undefined}>
                  {p.nome.split(' ')[0] || `${p.ordem}º`} <span className="text-slate-400">({p.papel || `${p.ordem}º participante`})</span>:{' '}
                  {restricao ? 'com restrição ⚠️' : limpo ? 'sem restrição ✓' : p.consulta || 'consultado'}
                  {p.alertaConsulta ? ` · ${p.alertaConsulta}` : ''}
                </li>
              );
            })}
          </ul>
        )}
        <p className="truncate text-slate-600" title={linhaCadastro}><span className="text-slate-400">Cadastro:</span> {linhaCadastro}</p>
        <p className="truncate text-slate-600" title={linhaAnalise}><span className="text-slate-400">Análise:</span> {linhaAnalise}</p>
        {consultandoAprov && <p className="truncate text-slate-600"><span className="text-slate-400">Aprovação:</span> {linhaAprov}</p>}
        {estado.fechado && <p className="text-[11px] text-amber-700">{estado.fechado}</p>}
      </div>
      {estado.outroCorrespondente && (
        <div className="mt-2 rounded border border-amber-300 bg-amber-50 p-2 text-[11px] text-amber-900">
          <p className="font-semibold">⚠️ Cliente em outro correspondente</p>
          <p>{estado.outroCorrespondente.codigos.map((x) => `${x.tipo} (convênio ${x.codigo})`).join('; ')}. A análise de crédito não é encaminhada.</p>
          {estado.outroCorrespondente.nota ? (
            <button type="button" className="mt-1 font-semibold text-amber-800 underline" title={estado.outroCorrespondente.nota.titulo} onClick={() => verNotaRenda(estado.outroCorrespondente!.nota!)}>
              {notaAberta ? 'Esconder os dados de renda' : 'Ver os dados de renda nas anotações'}
            </button>
          ) : (
            <p className="mt-1 text-amber-700">Os dados de renda aparecem nas anotações quando a extensão passar pela renda do cadastro.</p>
          )}
          {notaAberta && <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap rounded bg-white p-2 text-[10px] text-slate-700">{notaAberta}</pre>}
        </div>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        {estado.podeConsultar ? botaoConsulta : (
          <button disabled title="A consulta do nome na CAIXA já foi pedida" className="inline-flex items-center gap-1 rounded border border-blue-200 bg-blue-50 px-2 py-1 text-[11px] font-medium text-[#005CA9] disabled:opacity-50">
            <Search size={11} /> Consultar na CAIXA ✓
          </button>
        )}
        {botao('cadastro', 'Cadastro CAIXA', 'Rodar o cadastro deste cliente na CAIXA (Caixa Aqui) pela extensão', UserPlus)}
        {denovo
          ? botao('analise', 'Rodar análise CAIXA de novo', 'Rodar de novo a Avaliação de Risco que deu erro (ex.: depois da autorização do PV) — a extensão reabre a mesma avaliação e clica em Avançar', RotateCcw)
          : botao('analise', 'Análise CAIXA', 'Rodar a análise de crédito (Avaliação de Risco) deste cliente na CAIXA pela extensão', ShieldCheck)}
        {botaoAprovacao}
      </div>
      <VistoriaCaixaButton leadId={leadId} onDone={onDone} />
      {/* Contratação pelo SIOPI/SICTD (Fabio 14/12): um botão por passo; só aparece com a proposta no card. */}
      <PropostaSiopiPanel leadId={leadId} onDone={onDone} />

      <Modal open={modal !== null} onClose={() => setModal(null)} title={modal === 'analise' ? (denovo ? 'Rodar a análise na CAIXA de novo' : 'Análise de crédito na CAIXA') : 'Cadastro na CAIXA'} size="sm">
        <div className="space-y-3 text-sm text-slate-600">
          {modal === 'cadastro' && (
            <>
              <p className="text-xs">
                A extensão <strong>“Cadastro CAIXA”</strong> {estado.participantes.some((p) => p.consultado) ? '' : 'consulta o nome de cada participante em Oportunidades de Negócios e '}
                preenche o cadastro no Caixa Aqui pela ficha; o CRM confere tela a tela. Nada é enviado ao cliente.
              </p>
              {!estado.temFicha && (
                <p className="text-xs rounded-lg bg-amber-50 border border-amber-200 text-amber-800 px-2.5 py-1.5">
                  O card ainda não tem a ficha de cadastro: o CRM lê os documentos do cliente (pasta do Drive ou conversa) e monta a ficha (1–3 min). Com ela pronta, o cadastro vai pra fila sozinho.
                </p>
              )}
              {estado.participantes.length > 0 && (
                <ul className="text-xs space-y-1">
                  {estado.participantes.map((p) => (
                    <li key={p.ordem} className="rounded-md border border-af-border px-2 py-1">
                      <span className="font-medium text-slate-800">{p.nome || `${p.ordem}º participante`}</span>
                      <span className="text-slate-400"> · {p.cadastro ? curto(p.cadastro).toLowerCase() : p.consultado ? 'consultado, sem cadastro' : 'sem consulta'}</span>
                      {p.falta.length > 0 && <span className="block text-amber-700">falta na ficha: {p.falta.join(', ')}</span>}
                      <InformarRenda leadId={leadId} ordem={p.ordem} falta={p.falta} onSaved={() => { refetch(); onDone?.(); }} />
                    </li>
                  ))}
                </ul>
              )}
              <p className="text-xs text-slate-500">Só o cadastro: a análise de crédito é o próximo botão (“Análise CAIXA”), liberado depois deste.</p>
              {estado.avaliacaoFeita && (
                <p className="text-xs rounded-lg bg-amber-50 border border-amber-200 text-amber-800 px-2.5 py-1.5">
                  ⚠️ O crédito já rodou na CAIXA: alterar o cadastro agora pede a 2ª autorização do PV.
                </p>
              )}
            </>
          )}

          {modal === 'analise' && (
            <>
              {denovo && refazer ? (
                <p className="text-xs">
                  A extensão reabre em <strong>Formulários Enviados</strong> a avaliação que deu erro
                  ({refazer.proposta ? <>proposta <strong>{refazer.proposta}</strong>{refazer.data ? ` de ${refazer.data}` : ''}</> : 'a mais recente do produto'}
                  {(refazer.resultado || denovo.resultado) ? ` — ${refazer.resultado || denovo.resultado}` : ''}), clica em <strong>Avançar</strong> e segue as telas com os dados
                  que já estão nela — não preenche avaliação nova nem muda valores. Use depois que a agência (PV) autorizou. Se o portal barrar ou aparecer tela/botão que a
                  extensão não conhece, ela para sem clicar e o card mostra o que apareceu.
                </p>
              ) : denovo ? (
                <p className="text-xs">
                  A tentativa anterior parou antes de chegar à CAIXA (<em>{curto(denovo.status).toLowerCase() || '—'}</em>). A extensão roda a <strong>Avaliação de Risco</strong> do
                  começo, como na 1ª vez, produto <strong>{a.produto}</strong>.
                </p>
              ) : (
                <p className="text-xs">
                  A extensão roda a <strong>Avaliação de Risco</strong> no Caixa Aqui, produto <strong>{a.produto}</strong>.
                </p>
              )}
              <p className="text-xs">Clicar em “{denovo ? 'Autorizar e rodar de novo' : 'Autorizar e rodar'}” é a sua autorização pra este cliente — fica nas anotações com o seu nome e a hora. Nada é enviado ao cliente.</p>
              <dl className="text-xs grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5">
                <dt className="text-slate-400">Tomador</dt><dd className="text-slate-800">{a.tomador || '—'}</dd>
                {a.incluir.length > 0 && <><dt className="text-slate-400">Com renda</dt><dd className="text-slate-800">{a.incluir.join(', ')}</dd></>}
                {a.fora.length > 0 && <><dt className="text-slate-400">Fora (sem renda)</dt><dd className="text-slate-800">{a.fora.join(', ')}</dd></>}
                <dt className="text-slate-400">Imóvel</dt><dd className="text-slate-800">{valor(a.valorImovel)}</dd>
                <dt className="text-slate-400">Crédito</dt><dd className="text-slate-800">{valor(a.valorCredito)}</dd>
                {a.avaliacao && <><dt className="text-slate-400">Última</dt><dd className="text-slate-800">{curto(a.avaliacao.status).toLowerCase() || '—'} · {quando(a.avaliacao.fim || a.avaliacao.pedidoEm)}</dd></>}
                {!aguardando(a.resultado) && <><dt className="text-slate-400">Resultado</dt><dd className="text-slate-800">{a.resultado}</dd></>}
              </dl>
              {a.precisaConferir && (
                <label className="flex items-start gap-2 text-xs rounded-lg bg-amber-50 border border-amber-200 text-amber-800 px-2.5 py-1.5 cursor-pointer">
                  <input type="checkbox" checked={conferido} onChange={(e) => setConferido(e.target.checked)} className="mt-0.5" />
                  <span>Já conferi o cadastro no Caixa Aqui (o cadastro foi gravado e ainda não tinha sido conferido).</span>
                </label>
              )}
              <label className="flex items-start gap-2 text-xs cursor-pointer">
                <input type="checkbox" checked={enviar} onChange={(e) => setEnviar(e.target.checked)} className="mt-0.5" />
                <span>
                  <strong>Enviar à CAIXA</strong> — {denovo && refazer ? 'depois do Avançar, a extensão segue até o “Solicitar Avaliação”' : 'a extensão preenche a operação e clica na seta da tela 3'}; o resultado sai depois, na consulta de Formulários Enviados.
                  {!enviar && <span className="block text-slate-400">Desmarcado: para na tela da operação, antes de enviar, pra você conferir.</span>}
                </span>
              </label>
            </>
          )}

          {modal === 'analise' && travaModal?.tipo === 'cadastro' && !erro && (
            <p className="text-xs rounded-lg bg-blue-50 border border-blue-200 text-[#005CA9] px-2.5 py-1.5">{travaModal.msg}</p>
          )}
          {modal === 'analise' && a.aviso && !faltaPre && !erro && (
            <p className="text-xs rounded-lg bg-amber-50 border border-amber-200 text-amber-800 px-2.5 py-1.5">⚠️ {a.aviso}</p>
          )}
          {(faltaPre || erro) && (
            <p className="text-xs rounded-lg bg-red-50 border border-red-200 text-red-700 px-2.5 py-1.5">{erro || faltaPre}</p>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <button onClick={() => setModal(null)} className="text-sm px-4 py-2 rounded-lg text-slate-500 hover:bg-slate-100">Cancelar</button>
            <button
              onClick={rodar}
              disabled={!podeRodar}
              className="text-sm px-4 py-2 rounded-lg text-white disabled:opacity-50"
              style={{ background: '#005CA9' }}
            >
              {busy ? 'Pedindo...' : modal === 'analise' ? (denovo ? 'Autorizar e rodar de novo' : 'Autorizar e rodar') : 'Rodar cadastro'}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
