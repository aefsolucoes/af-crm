'use client';
import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Eye, Save, FolderUp, Send, FileSearch, FilePen } from 'lucide-react';
import api from '@/lib/api';
import { cn } from '@/lib/utils';
import { toast } from '@/components/ui/toast';

/* Proposta SIOPI / SICTD no bloco CAIXA do card (Fabio 14/12, Windson: "colocou os botões no CRM?"). Um botão por passo do que hoje só rodava pela API:
 * POST /api/siopi-proposta/:id/etapa/:passo (a extensão "SIOPI (A&F)" executa na tela da CAIXA) e POST /:id/sictd/conferir (o CRM confere a pasta do Drive).
 * Leitura sem confirmação; o que grava na CAIXA pede confirmação; encaminhar à conformidade pede duas. Fora daqui, de propósito: "Continuar transmissão" do SICTD,
 * "Autorizar Contratação" e qualquer coisa que solicite a validação no SIACI (regra do Fabio: só com o OK dele). Estado: GET /api/siopi-proposta/:id (`_siopiProposta`). */
type Cf = Record<string, any>;
interface Conferencia { itens: { chave: string; categoria: string; nome: string; quem: string; arquivos: { name: string }[]; alertas: string[] }[]; faltando: string[]; alertas: string[]; propostaComercial: string; fgts: boolean }

const ROTULO: Record<string, string> = {
  abrir: 'Abrir proposta', complementar: 'Complementar Dados', imovel: 'Imóvel', valores: 'Valores da Operação', participantes: 'Participantes', documentos: 'Documentos',
  situacao: 'Situação', dadosAdicionais: 'Dados adicionais', checklist: 'Checklist', avaliacao: 'Avaliação da operação', dadosParticipantes: 'Dados dos participantes',
  financiamentosAtivos: 'Financiamentos ativos', pesquisaCadastral: 'Pesquisa cadastral', pesquisaManual: 'Pesquisa manual', validacaoProposta: 'Validação da proposta',
  reservaOrcamentaria: 'Reserva orçamentária', convenio: 'Convênio', encaminhamento: 'Encaminhamento', sictd: 'SICTD', sictdDocs: 'Dossiê SICTD',
  atualizarAvaliacao: 'Atualizar avaliação', atualizarCadastro: 'Atualizar cadastro', subsidios: 'Subsídios',
};
const ANDAMENTO = ['FILA', 'RODANDO', 'LENDO'];
const MODALIDADES = ['Carta de Credito MCMV', 'Carta de Crédito SBPE', 'Aquisição à Vista', 'Pró Cotista'];
const SBPE = 'Carta de Crédito SBPE';
const quando = (iso: unknown) => (typeof iso === 'string' && iso ? new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '');

/** A extensão está com a proposta (mesma regra do servidor: rodando dentro do prazo, ou na fila há menos de 10 min). */
function ocupada(st: Cf): boolean {
  const desde = (iso: unknown) => Date.now() - Date.parse(String(iso || ''));
  if (st.status === 'RODANDO' && st.inicio) return desde(st.inicio) < (st.passo === 'sictdDocs' ? 45 : 10) * 60_000;
  if (st.status === 'FILA') return desde(st.pedidoEm) < 10 * 60_000;
  return st.status === 'LENDO';
}

/** O que trava o encaminhamento na última Validação da Proposta (Fabio 14/12: só a reserva orçamentária). null = ainda sem validação lida. */
function travaDaValidacao(st: Cf): string[] | null {
  const r = st.validacaoProposta?.resultado;
  if (!r || !Array.isArray(r.icones)) return null;
  return (r.icones as { img?: string; texto?: string }[])
    .filter((i) => /ico-erro-x/i.test(String(i.img || '')) && /reserva or[çc]ament|RESERVADO NO OR[ÇC]AMENTO/i.test(String(i.texto || '')))
    .map((i) => String(i.texto || '').trim().slice(0, 160));
}

export function PropostaSiopiPanel({ leadId, onDone }: { leadId: string; /** Recarrega o card (anotação nova). */ onDone?: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [modalidade, setModalidade] = useState<string | null>(null);
  const [conf, setConf] = useState<Conferencia | null>(null);
  const { data: st, refetch } = useQuery<Cf | null>({
    queryKey: ['siopi-proposta', leadId],
    queryFn: async () => (await api.get(`/api/siopi-proposta/${leadId}`)).data,
    refetchInterval: (q) => (ANDAMENTO.includes(String(q.state.data?.status || '')) ? 15_000 : false),
  });

  // Terminou (fila/rodando → ok/erro): recarrega o card pra anotação com o resultado aparecer.
  const antes = useRef<string | null>(null);
  const status = String(st?.status || '');
  useEffect(() => {
    if (antes.current && ANDAMENTO.includes(antes.current) && !ANDAMENTO.includes(status)) onDone?.();
    antes.current = status;
  }, [status, onDone]);

  if (!st) return null;

  const numero: string = st.escolhida || '';
  const travado = ocupada(st);
  const semProposta = !numero;
  const dossieSalvo = !!(st.sictdDocs?.resultado?.salvo || st.sictdDocs?.loteId);
  const encaminhada = !!st.encaminhamento?.resultado?.encaminhado;
  const trava = travaDaValidacao(st);
  const mod = modalidade ?? (st.sictdDocs?.dados?.modalidade || st.sictd?.dados?.modalidade || SBPE);

  // Linha do passo atual.
  const passo = ROTULO[st.passo] || st.passo || '—';
  const linha = status === 'FILA' ? `${passo} — na fila da extensão${st.ultimoErro ? ` (${st.ultimoErro})` : ''}`
    : status === 'RODANDO' ? `${passo} — extensão rodando…`
    : status === 'LENDO' ? `${passo} — CRM montando…`
    : status === 'ERRO' ? `${passo} — parou: ${st.erro || 'erro'}`
    : status ? `${passo} — ok${!['ETAPA_OK', 'TELA'].includes(status) ? ` (${status.toLowerCase().replace(/_/g, ' ')})` : ''}${st.fim ? ` · ${quando(st.fim)}` : ''}`
    : 'nenhum passo pedido';
  const sit = st.situacao?.resultado;

  async function etapa(p: string, corpo: Cf = {}) {
    setBusy(p);
    try {
      await api.post(`/api/siopi-proposta/${leadId}/etapa/${p}`, corpo);
      toast(`${ROTULO[p] || p}: na fila da extensão do SIOPI`);
      refetch();
      onDone?.();
    } catch (e: any) {
      toast(e?.response?.data?.error || 'Não consegui pedir agora', 'error');
      refetch();
    } finally { setBusy(null); }
  }

  async function conferirSictd() {
    setBusy('conferir');
    try {
      const { data } = await api.post(`/api/siopi-proposta/${leadId}/sictd/conferir`);
      setConf(data);
      onDone?.();
    } catch (e: any) {
      toast(e?.response?.data?.error || 'Não consegui conferir agora', 'error');
    } finally { setBusy(null); }
  }

  /** DAMP (MO29300) de cada comprador → pasta FORMULARIOS; depois, se a equipe quiser, vai ao cliente pra assinar pelo gov.br (Fabio 14/12: MCMV é recurso FGTS). */
  async function gerarDamp() {
    if (!window.confirm('Gerar o DAMP (MO29300) de cada comprador e salvar na pasta FORMULARIOS?\n\nMCMV é recurso FGTS: o DAMP vai pro enquadramento. Sem saque do FGTS na compra, sai o DAMP OFF.')) return;
    setBusy('damp');
    try {
      const { data } = await api.post(`/api/caixa-cadastro/${leadId}/damp`);
      toast(`DAMP salvo na pasta FORMULARIOS${data.avisos?.length ? ` — ${data.avisos.length} ponto(s) pra conferir na anotação` : ''}`);
      onDone?.();
      if (data.chaves?.length && window.confirm(`Mandar ${data.chaves.length > 1 ? 'os DAMPs' : 'o DAMP'} ao cliente pelo WhatsApp pra assinar pelo gov.br?`)) {
        await api.post(`/api/caixa-cadastro/${leadId}/assinaturas`, { apenas: data.chaves });
        toast('DAMP mandado ao cliente pra assinar');
        onDone?.();
      }
    } catch (e: any) {
      toast(e?.response?.data?.error || 'Não consegui gerar o DAMP agora', 'error');
    } finally { setBusy(null); }
  }

  /** Último resultado do passo, pro título do botão. */
  const ultima = (p: string) => { const e = st[p]; return e?.at ? ` (última: ${quando(e.at)}${e.ok === false ? ' — parou' : ''})` : ''; };
  const desab = () => !!busy || travado || semProposta;
  const motivo = semProposta ? 'O card ainda não tem a proposta do SIOPI escolhida' : travado ? 'A extensão já está com a proposta deste card' : '';

  const ler = (p: string, rotulo: string, titulo: string, corpo: Cf = {}) => (
    <button key={p} onClick={() => etapa(p, corpo)} disabled={desab()} title={motivo || `${titulo}${ultima(p)}`}
      className="inline-flex items-center gap-1 rounded border border-blue-200 bg-blue-50 px-2 py-1 text-[11px] font-medium text-[#005CA9] hover:bg-blue-100 disabled:opacity-50">
      <Eye className="h-3 w-3" /> {busy === p ? 'Pedindo…' : rotulo}
    </button>
  );
  const gravar = (p: string, rotulo: string, aviso: string, corpo: Cf = { salvar: true }) => (
    <button key={`${p}-${rotulo}`} onClick={() => { if (window.confirm(`${rotulo} — proposta ${numero}\n\n${aviso}`)) etapa(p, corpo); }} disabled={desab()} title={motivo || `${aviso}${ultima(p)}`}
      className="inline-flex items-center gap-1 rounded border border-amber-200 bg-amber-50 px-2 py-1 text-[11px] font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50">
      <Save className="h-3 w-3" /> {busy === p ? 'Pedindo…' : rotulo}
    </button>
  );

  function encaminhar() {
    const aviso = trava === null ? '\n\n⚠️ O card ainda não tem a Validação da Proposta lida — rode "Validação" antes.'
      : trava.length ? `\n\n⚠️ A última validação diz que a RESERVA ORÇAMENTÁRIA trava o encaminhamento:\n• ${trava.join('\n• ')}` : '';
    if (!window.confirm(`Encaminhar a proposta ${numero} à CONFORMIDADE?\n\nA extensão abre a Validação da Proposta, clica no link do parecer de conformidade, marca Tipo Proposta, destino 7440 CEOPF, motivo 1 (Encaminhamento para análise), as duas declarações do CCA e aperta Confirmar e "Sim".\n\nIsso ENVIA a proposta pra CAIXA e não se desfaz pelo CRM. Só com o OK do Fabio.${aviso}`)) return;
    if (!window.confirm(`Confirma de novo: ENCAMINHAR a proposta ${numero} à conformidade AGORA?`)) return;
    etapa('encaminhamento', { via: 'validacao', abrir: true, confirmar: true, destino: '7440', motivo: '1', atestos: true });
  }

  function criarDossie() {
    if (!window.confirm(`Criar o dossiê no SICTD — proposta ${numero}\n\nModalidade: ${mod}\n\nO CRM confere a pasta do Drive (faltando documento, não começa). A extensão abre a Captura de Dossiê (convênio 77001-9, Dossiê CCA - Habitacional), preenche os Dados do Cliente, anexa um PDF por tipo de documento e SALVA O DOSSIÊ. Pode levar até 45 min.\n\nRodar de novo cria um SEGUNDO dossiê. A transmissão (Pendências do SICTD) não é feita aqui.`)) return;
    etapa('sictdDocs', { salvar: true, modalidade: mod });
  }

  return (
    <div className="mt-2 border-t border-slate-100 pt-2">
      <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Proposta SIOPI / SICTD{numero ? <span className="ml-1 font-normal normal-case text-slate-600">· {numero}</span> : null}</p>
      <div className="mt-0.5 space-y-0.5 text-xs">
        <p className={cn('truncate', status === 'ERRO' ? 'text-red-700' : 'text-slate-600')} title={linha}>
          <span className="text-slate-400">Agora:</span>{' '}
          {ANDAMENTO.includes(status) && <span className="relative mr-1 inline-flex h-2 w-2"><span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-blue-400 opacity-75" /><span className="relative inline-flex h-2 w-2 rounded-full bg-blue-500" /></span>}
          {linha}
        </p>
        {sit && (sit.etapa || sit.agendamento) && (
          <p className="truncate text-slate-600" title={`${sit.situacao || ''} / ${sit.etapa || ''}`}>
            <span className="text-slate-400">Situação:</span> {sit.etapa || '—'}{sit.agendamento ? ` · assinatura ${sit.agendamento}` : ''}{st.situacao?.at ? ` · lida ${quando(st.situacao.at)}` : ''}
          </p>
        )}
        {trava !== null && (
          <p className={cn('truncate', trava.length ? 'text-amber-700' : 'text-slate-600')} title={trava.join(' | ') || undefined}>
            <span className="text-slate-400">Validação:</span> {trava.length ? 'reserva orçamentária trava o encaminhamento ⚠️' : 'nada trava o encaminhamento ✓'}{st.validacaoProposta?.at ? ` · ${quando(st.validacaoProposta.at)}` : ''}
          </p>
        )}
        {(dossieSalvo || encaminhada) && (
          <p className="truncate text-slate-600">
            {encaminhada && <span>Encaminhada à conformidade ✓ </span>}
            {dossieSalvo && <span>Dossiê SICTD salvo{st.sictdDocs?.loteId ? ` (lote ${st.sictdDocs.loteId})` : ''} ✓ — transmissão pela Pendência do SICTD</span>}
          </p>
        )}
      </div>

      <p className="mt-1.5 text-[10px] uppercase tracking-wide text-slate-400">Ler (nada é gravado)</p>
      <div className="mt-0.5 flex flex-wrap gap-1.5">
        {ler('situacao', 'Situação', 'Lê a situação, a etapa e as datas da proposta no SIOPI')}
        {ler('checklist', 'Checklist', 'Lê o checklist de documentos da proposta (sem validar)')}
        {ler('validacaoProposta', 'Validação', 'Lê a última Validação da Proposta e o que trava o encaminhamento (sem revalidar)')}
        <button onClick={conferirSictd} disabled={!!busy} title="O CRM confere a pasta do Drive pela lista do SICTD e diz o que falta (nada vai pra CAIXA)"
          className="inline-flex items-center gap-1 rounded border border-blue-200 bg-blue-50 px-2 py-1 text-[11px] font-medium text-[#005CA9] hover:bg-blue-100 disabled:opacity-50">
          <FileSearch className="h-3 w-3" /> {busy === 'conferir' ? 'Conferindo…' : 'Conferir SICTD'}
        </button>
      </div>

      {conf && (
        <div className="mt-1.5 rounded border border-slate-200 bg-slate-50 p-2 text-[11px] text-slate-700">
          <div className="flex items-start justify-between gap-2">
            <p className={cn('font-semibold', conf.faltando.length ? 'text-red-700' : 'text-emerald-700')}>{conf.faltando.length ? `❌ Falta no Drive (${conf.faltando.length})` : '✅ Tem tudo da lista do SICTD'}</p>
            <button onClick={() => setConf(null)} className="text-slate-400 hover:text-slate-600" aria-label="Fechar a conferência">✕</button>
          </div>
          {conf.faltando.length > 0 && <ul className="mt-0.5 list-disc pl-4 text-red-700">{conf.faltando.map((f, i) => <li key={i}>{f}</li>)}</ul>}
          {conf.alertas.length > 0 && <><p className="mt-1 font-semibold text-amber-700">⚠️ Conferir</p><ul className="list-disc pl-4 text-amber-800">{conf.alertas.map((a, i) => <li key={i}>{a}</li>)}</ul></>}
          <p className="mt-1 text-slate-500">Dossiê Comercial: {conf.propostaComercial}{conf.fgts ? ' · FGTS na compra (DAMP)' : ''}</p>
          {conf.itens.length > 0 && (
            <ul className="mt-1 max-h-48 space-y-0.5 overflow-y-auto">
              {conf.itens.map((it) => (
                <li key={it.chave + it.quem} className="truncate" title={it.arquivos.map((a) => a.name).join(', ')}>
                  <span className="text-slate-400">{it.categoria}:</span> {it.nome}{it.quem ? ` (${it.quem})` : ''} · {it.arquivos.length} arq.{it.alertas.length ? ` ⚠️ ${it.alertas.join('; ')}` : ''}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <p className="mt-1.5 text-[10px] uppercase tracking-wide text-slate-400">Gravar no SIOPI (pede confirmação)</p>
      <div className="mt-0.5 flex flex-wrap gap-1.5">
        {gravar('dadosParticipantes', 'Dados dos participantes', 'A extensão preenche e GRAVA os dados de cada participante no SIOPI (conta CAIXA do débito, FGTS, IR, beneficiário do crédito). Proposta "Negociada" volta pra "Em Negociação" antes; depois o CRM salva os Valores de novo e valida o checklist.')}
        {gravar('pesquisaCadastral', 'Pesquisa cadastral', 'A extensão roda a pesquisa cadastral automática (CADIN etc.) da proposta e confirma o "Sim". Quem ficar "Incompleta" aparece na anotação.')}
        {gravar('reservaOrcamentaria', 'Reserva orçamentária', 'A extensão abre a Reserva Orçamentária e pede a reserva. Se o SIOPI mostrar o CAPTCHA, ela para e avisa: alguém da equipe digita o código na aba do SIOPI. Nunca cancela nem encaminha.')}
        {gravar('convenio', 'Convênio', 'A extensão GRAVA o convênio de redução de taxa (tipo 90, débito em conta do titular da conta CAIXA). A proposta volta pra "Em Negociação" antes; depois o CRM regrava o Complementar com a situação 132, os Valores e o checklist.')}
        {gravar('validacaoProposta', 'Revalidar', 'A extensão aperta Validar/Revalidar na Validação da Proposta e traz o que o SIOPI apontou. Não encaminha nada.')}
        {gravar('atualizarAvaliacao', 'Atualizar avaliação', 'A extensão abre o proponente em Participantes e clica em "Atualizar Avaliação de Risco": a proposta passa a usar a avaliação válida do card.')}
        {gravar('atualizarCadastro', 'Atualizar cadastro', 'A extensão atualiza o cadastro (SICLI) do proponente no SIOPI, trazendo de novo o que está no Caixa Aqui (ex.: PIS incluído).')}
      </div>

      <p className="mt-1.5 text-[10px] uppercase tracking-wide text-slate-400">SICTD</p>
      <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
        <select value={mod} onChange={(e) => setModalidade(e.target.value)} disabled={dossieSalvo} aria-label="Modalidade do dossiê no SICTD"
          className="rounded border border-slate-200 bg-white px-1.5 py-1 text-[11px] text-slate-700 disabled:opacity-50">
          {(MODALIDADES.includes(mod) ? MODALIDADES : [...MODALIDADES, mod]).map((m) => <option key={m} value={m}>{m}</option>)}
        </select>
        <button onClick={criarDossie} disabled={desab() || dossieSalvo}
          title={dossieSalvo ? `O dossiê deste card já foi salvo no SICTD${st.sictdDocs?.loteId ? ` (lote ${st.sictdDocs.loteId})` : ''}: rodar de novo cria um 2º dossiê — continue pela Pendência do SICTD` : motivo || `Confere a pasta, anexa os documentos e SALVA o dossiê no SICTD${ultima('sictdDocs')}`}
          className="inline-flex items-center gap-1 rounded border border-amber-200 bg-amber-50 px-2 py-1 text-[11px] font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50">
          <FolderUp className="h-3 w-3" /> {busy === 'sictdDocs' ? 'Pedindo…' : dossieSalvo ? 'Dossiê SICTD salvo ✓' : 'Criar dossiê SICTD'}
        </button>
        <button onClick={gerarDamp} disabled={!!busy}
          title="O CRM preenche o DAMP (MO29300) de cada comprador e salva na pasta FORMULARIOS; depois pergunta se manda ao cliente pra assinar pelo gov.br"
          className="inline-flex items-center gap-1 rounded border border-blue-200 bg-blue-50 px-2 py-1 text-[11px] font-medium text-[#005CA9] hover:bg-blue-100 disabled:opacity-50">
          <FilePen className="h-3 w-3" /> {busy === 'damp' ? 'Gerando…' : 'DAMP'}
        </button>
      </div>

      <div className="mt-2">
        <button onClick={encaminhar} disabled={desab() || encaminhada}
          title={encaminhada ? 'A proposta já foi encaminhada à conformidade' : motivo || `Encaminha a proposta à conformidade (CEOPF) — só com o OK do Fabio${ultima('encaminhamento')}`}
          className="inline-flex items-center gap-1 rounded border border-red-200 bg-red-50 px-2 py-1 text-[11px] font-semibold text-red-700 hover:bg-red-100 disabled:opacity-50">
          <Send className="h-3 w-3" /> {busy === 'encaminhamento' ? 'Pedindo…' : encaminhada ? 'Encaminhada à conformidade ✓' : 'Encaminhar à conformidade'}
        </button>
      </div>
    </div>
  );
}
