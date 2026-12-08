'use client';
import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, ExternalLink, ScrollText, Search } from 'lucide-react';
import api from '@/lib/api';
import { getSocket } from '@/lib/socket';
import { toast } from '@/components/ui/toast';
import { Modal } from '@/components/ui/modal';

/* Bloco "Certidões" dentro do card (aba Financiamento): pedidos de certidão de matrícula feitos pela extensão
 * "Certidão ONR". Só aparece se o card tem pedido. O botão "Confirmar pagamento" libera a busca da certidão no
 * portal quando o comprovante do cliente não foi reconhecido sozinho. O PDF mora no Drive (subpasta IMOVEL). */

type Certidao = {
  id: string; matricula: string; cartorio: string; uf: string; status: string; protocolo: string | null;
  valorCents: number | null; pixSentAt: string | null; paidAt: string | null; paidVia: string | null;
  detail: string | null; driveUrl: string | null; createdAt: string;
  files?: { name: string; driveUrl?: string | null }[] | null;
};

const STATUS: Record<string, { label: string; cls: string }> = {
  REQUESTED: { label: 'Na fila da extensão', cls: 'bg-slate-100 text-slate-600' },
  RUNNING: { label: 'Fazendo o pedido no portal', cls: 'bg-blue-100 text-blue-700' },
  AWAITING_PAYMENT: { label: 'Aguardando pagamento', cls: 'bg-amber-100 text-amber-700' },
  ISSUED: { label: 'Emitida', cls: 'bg-emerald-100 text-emerald-700' },
  FAILED: { label: 'Falhou', cls: 'bg-red-100 text-red-700' },
  CANCELLED: { label: 'Cancelado', cls: 'bg-slate-100 text-slate-500' },
};

export function LeadCertidoes({ leadId }: { leadId: string }) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [escolhendo, setEscolhendo] = useState(false);
  const [escolhida, setEscolhida] = useState('');
  const [pixComigo, setPixComigo] = useState(false);
  const key = ['certidoes', leadId];
  const { data } = useQuery<Certidao[]>({
    queryKey: key,
    queryFn: async () => (await api.get('/api/certidoes', { params: { leadId } })).data,
    refetchInterval: 60_000,
  });

  // Botão "Pedir certidão pelo ONR" (contratação em modo manual): só quando os documentos trazem matrícula + cidade/UF e não há pedido andando.
  const { data: pode } = useQuery<{ possible: boolean; matricula?: string; cidade?: string; uf?: string; jaTemCertidao: boolean; opcoes?: { matricula: string; rotulo: string; descricao: string; endereco: string }[] }>({
    queryKey: ['certidao-from-docs', leadId],
    queryFn: async () => (await api.get('/api/certidoes/from-docs', { params: { leadId } })).data,
    refetchInterval: 120_000,
  });

  useEffect(() => {
    const socket = getSocket();
    const on = (e: { leadId?: string }) => { if (!e?.leadId || e.leadId === leadId) { queryClient.invalidateQueries({ queryKey: key }); queryClient.invalidateQueries({ queryKey: ['certidao-from-docs', leadId] }); } };
    socket.on('certidao_updated', on);
    return () => { socket.off('certidao_updated', on); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leadId, queryClient]);

  const podePedir = !!pode?.possible;
  if ((!data || data.length === 0) && !podePedir) return null;

  // Documento com MAIS DE UMA matrícula (apto + box): o CRM não junta nem escolhe — o colaborador escolhe aqui, vendo o endereço de cada uma (Fabio 08/12).
  const opcoes = pode?.opcoes || [];

  async function pedirPeloOnr() {
    setEscolhida(''); setPixComigo(false); setEscolhendo(true); // pop-up: escolhe a matrícula (se houver mais de uma) e se o PIX vai ao cliente ou fica com a equipe
  }

  async function pedirEscolhida() {
    const o = opcoes.length > 1 ? opcoes.find((x) => x.matricula === escolhida) : undefined;
    if (opcoes.length > 1 && !o) return;
    setBusy('pedir');
    try {
      await api.post('/api/certidoes/from-docs', { leadId, ...(o ? { matricula: o.matricula } : {}), sendPix: !pixComigo });
      toast(`Pedido feito${o ? ` da matrícula ${o.rotulo}` : ''} — a extensão pede no RI Digital e ${pixComigo ? 'o PIX fica aqui no card, pra você copiar' : 'o PIX vai ao cliente'}`, 'success');
      setEscolhendo(false);
      queryClient.invalidateQueries({ queryKey: key });
      queryClient.invalidateQueries({ queryKey: ['certidao-from-docs', leadId] });
    } catch (err: any) {
      toast(err?.response?.data?.error || 'Erro ao pedir a certidão', 'error');
    } finally { setBusy(null); }
  }

  async function copiarPix(c: Certidao) {
    setBusy(`pix-${c.id}`);
    try {
      const { data: r } = await api.get<{ code: string; valorCents?: number | null }>(`/api/certidoes/${c.id}/pix`);
      await navigator.clipboard.writeText(r.code);
      toast(`PIX copiado${r.valorCents ? ` (R$ ${(r.valorCents / 100).toFixed(2).replace('.', ',')})` : ''} — é só colar no app do banco`, 'success');
    } catch (err: any) {
      toast(err?.response?.data?.error || 'Não consegui copiar o PIX', 'error');
    } finally { setBusy(null); }
  }

  async function confirmPaid(c: Certidao) {
    if (!window.confirm(`Confirmar que o cliente PAGOU o PIX da certidão da matrícula ${c.matricula}? A extensão passa a buscar a certidão no portal.`)) return;
    setBusy(c.id);
    try {
      await api.post(`/api/certidoes/${c.id}/paid`);
      toast('Pagamento confirmado — a extensão vai buscar a certidão', 'success');
      queryClient.invalidateQueries({ queryKey: key });
    } catch (err: any) {
      toast(err?.response?.data?.error || 'Erro ao confirmar o pagamento', 'error');
    } finally { setBusy(null); }
  }

  async function collectNow(c: Certidao) {
    setBusy(c.id);
    try {
      const { data: r } = await api.post(`/api/certidoes/${c.id}/collect-now`);
      toast(r.queuedUntilMorning ? 'Fora do horário (07h–21h): a extensão busca amanhã cedo, com o Chrome aberto' : 'A extensão vai ao portal no próximo minuto (Chrome com a extensão aberto) — se achar, já salva na pasta do cliente', 'success');
      queryClient.invalidateQueries({ queryKey: key });
    } catch (err: any) {
      toast(err?.response?.data?.error || 'Erro ao pedir a busca', 'error');
    } finally { setBusy(null); }
  }

  return (
    <div className="mt-3 rounded-lg border border-slate-200 bg-white p-3">
      <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500">
        <ScrollText className="h-3.5 w-3.5" /> Certidões
      </div>
      {podePedir && (
        <div className="mb-2 flex flex-wrap items-center gap-2 rounded-md bg-slate-50 px-2 py-1.5">
          <span className="text-[11px] text-slate-600">{opcoes.length > 1 ? `O documento traz ${opcoes.length} matrículas (${pode?.cidade}/${pode?.uf}): escolha qual certidão pedir.` : `Matrícula ${pode?.matricula} (${pode?.cidade}/${pode?.uf}) lida nos documentos.`}</span>
          <button
            onClick={pedirPeloOnr}
            disabled={busy === 'pedir'}
            className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
          >
            <ScrollText className="h-3 w-3" /> Pedir certidão pelo ONR
          </button>
        </div>
      )}
      <Modal open={escolhendo} onClose={() => setEscolhendo(false)} title={opcoes.length > 1 ? 'Qual matrícula pedir?' : 'Pedir certidão pelo ONR'} size="md">
        {opcoes.length > 1 ? (
          <p className="mb-3 text-xs text-slate-600">O documento do imóvel traz mais de uma matrícula. Escolha a da certidão que vai ser pedida ({pode?.cidade}/{pode?.uf}) — o CRM não escolhe sozinho.</p>
        ) : (
          <p className="mb-3 text-xs text-slate-600">Certidão da matrícula <b>{pode?.matricula}</b> ({pode?.cidade}/{pode?.uf}). A extensão faz o pedido no RI Digital (em torno de R$ 40 a R$ 100). Só peça com o OK do cliente.{pode?.jaTemCertidao ? ' ATENÇÃO: o card já tem uma certidão de ônus/matrícula enviada pelo cliente.' : ''}</p>
        )}
        <div className="space-y-2">
          {opcoes.length > 1 && opcoes.map((o) => (
            <label key={o.matricula} className={`flex cursor-pointer items-start gap-2 rounded-md border p-2.5 text-xs ${escolhida === o.matricula ? 'border-blue-500 bg-blue-50' : 'border-slate-200 hover:bg-slate-50'}`}>
              <input type="radio" name="matricula-certidao" className="mt-0.5" checked={escolhida === o.matricula} onChange={() => setEscolhida(o.matricula)} />
              <span>
                <span className="block font-semibold text-slate-800">Matrícula {o.rotulo}{o.descricao ? ` — ${o.descricao}` : ''}</span>
                {o.endereco && <span className="block text-slate-500">{o.endereco}</span>}
              </span>
            </label>
          ))}
        </div>
        <label className="mt-3 flex cursor-pointer items-start gap-2 rounded-md bg-slate-50 p-2.5 text-xs text-slate-700">
          <input type="checkbox" className="mt-0.5" checked={pixComigo} onChange={(e) => setPixComigo(e.target.checked)} />
          <span><span className="block font-semibold">O PIX fica comigo (não mandar ao cliente)</span><span className="block text-slate-500">Quando o portal gerar o PIX, aparece o botão "Copiar PIX" no pedido, aqui no card. Desmarcado, o PIX vai direto pro cliente pelo WhatsApp.</span></span>
        </label>
        <div className="mt-4 flex justify-end gap-2">
          <button onClick={() => setEscolhendo(false)} className="rounded border border-slate-300 px-3 py-1.5 text-xs text-slate-600 hover:bg-slate-50">Cancelar</button>
          <button onClick={pedirEscolhida} disabled={(opcoes.length > 1 && !escolhida) || busy === 'pedir'} className="rounded bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50">{busy === 'pedir' ? 'Pedindo…' : opcoes.length > 1 ? 'Pedir esta certidão' : 'Pedir certidão'}</button>
        </div>
      </Modal>
      <div className="space-y-2">
        {(data || []).map((c) => {
          const st = STATUS[c.status] || { label: c.status, cls: 'bg-slate-100 text-slate-600' };
          const waitingPay = c.status === 'AWAITING_PAYMENT' && !c.paidAt;
          return (
            <div key={c.id} className="rounded-md border border-slate-100 p-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-slate-700">Matrícula {c.matricula}</span>
                <span className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${st.cls}`}>{st.label}</span>
                {c.status === 'AWAITING_PAYMENT' && c.paidAt && <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[11px] text-emerald-700">Pago — buscando a certidão</span>}
              </div>
              <div className="mt-0.5 text-slate-500">{c.cartorio}/{c.uf}{c.protocolo ? ` · protocolo ${c.protocolo}` : ''}</div>
              {c.detail && <div className="mt-0.5 text-slate-400">{c.detail}</div>}
              <div className="mt-1.5 flex flex-wrap gap-2">
                {waitingPay && (
                  <button
                    onClick={() => copiarPix(c)}
                    disabled={busy === `pix-${c.id}`}
                    className="inline-flex items-center gap-1 rounded bg-slate-800 px-2 py-1 text-[11px] font-medium text-white hover:bg-slate-900 disabled:opacity-50"
                  >
                    <Copy className="h-3 w-3" /> {busy === `pix-${c.id}` ? 'Copiando…' : `Copiar PIX${c.valorCents ? ` (R$ ${(c.valorCents / 100).toFixed(2).replace('.', ',')})` : ''}`}
                  </button>
                )}
                {waitingPay && (
                  <button
                    onClick={() => confirmPaid(c)}
                    disabled={busy === c.id}
                    className="rounded bg-emerald-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                  >
                    {busy === c.id ? 'Confirmando…' : 'Confirmar pagamento'}
                  </button>
                )}
                {c.status === 'AWAITING_PAYMENT' && c.protocolo && (
                  <button
                    onClick={() => collectNow(c)}
                    disabled={busy === c.id}
                    className="inline-flex items-center gap-1 rounded bg-blue-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                  >
                    <Search className="h-3 w-3" /> Buscar certidão agora
                  </button>
                )}
                {c.status === 'ISSUED' && c.protocolo && (
                  <button
                    onClick={() => collectNow(c)}
                    disabled={busy === c.id}
                    title="A extensão baixa de novo TODOS os arquivos do pedido no ONR (matrícula e certidão de ônus). Só o que ainda não está no Drive é salvo e mandado ao cliente."
                    className="inline-flex items-center gap-1 rounded border border-blue-200 px-2 py-1 text-[11px] font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-50"
                  >
                    <Search className="h-3 w-3" /> Baixar todos os arquivos de novo
                  </button>
                )}
                {(c.files && c.files.length > 0 ? c.files.filter((f) => f.driveUrl) : c.driveUrl ? [{ name: 'Abrir no Drive', driveUrl: c.driveUrl }] : []).map((f, i) => (
                  <a key={i} href={f.driveUrl || '#'} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 rounded border border-slate-200 px-2 py-1 text-[11px] text-slate-600 hover:bg-slate-50" title={f.name}>
                    <ExternalLink className="h-3 w-3" /> {c.files && c.files.length > 1 ? `Arquivo ${i + 1} no Drive` : 'Abrir no Drive'}
                  </a>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
