'use client';
import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { useAuthStore } from '@/store/auth.store';
import { Modal } from '@/components/ui/modal';
import { toast } from '@/components/ui/toast';
import api from '@/lib/api';
import { Smartphone } from 'lucide-react';

/**
 * Pop-up quando o WhatsApp do código da CAIXA (QR que recebe o código do simulador) desloga — Fabio 09/12: "sempre que o WhatsApp QR code para receber o SMS
 * deslogar, precisa aparecer um pop-up para mim". Só pra ADMIN, em qualquer tela (fica no layout). O servidor diz quando precisa (`precisaQr`: sessão encerrada
 * no celular, nunca escaneado ou queda que não volta — a reconexão rápida de uma queda não conta). "Mostrar QR" escaneia ali mesmo; conectou → fecha sozinho.
 * "Agora não" cala por 30 min e volta a avisar enquanto não conectar.
 */
interface Estado { status: 'desconectado' | 'conectando' | 'qr' | 'conectado'; qr: string | null; numero: string | null; precisaQr?: boolean }
const POLL_MS = 60_000;
const SNOOZE_KEY = 'af:caixa-codigo-alert-ate';
const SNOOZE_MS = 30 * 60_000;

export function CaixaCodigoAlert() {
  const me = useAuthStore((s) => s.user);
  const isAdmin = me?.role === 'ADMIN';
  const pathname = usePathname();
  const naPagina = pathname?.startsWith('/caixa-codigo');
  const [estado, setEstado] = useState<Estado | null>(null);
  const [aberto, setAberto] = useState(false);
  const [conectando, setConectando] = useState(false);
  const [ate, setAte] = useState(0);

  useEffect(() => {
    try { setAte(Number(localStorage.getItem(SNOOZE_KEY) || 0)); } catch { /* ignore */ }
  }, []);

  // Confere a cada minuto (e ao voltar pra aba); com o pop-up aberto e o QR na tela, a cada 3 s pra acompanhar a leitura.
  const rapido = aberto && Date.now() >= ate && (conectando || estado?.status === 'qr' || estado?.status === 'conectando');
  useEffect(() => {
    if (!isAdmin) return;
    let vivo = true;
    async function conferir() {
      try {
        const { data } = await api.get<Estado>('/api/caixa-codigo-qr/status');
        if (!vivo) return;
        setEstado(data);
        if (data.status === 'conectado') {
          setAberto((era) => { if (era) toast(`WhatsApp do código da CAIXA conectado${data.numero ? ` (final ${data.numero.slice(-4)})` : ''}.`); return false; });
          setConectando(false);
        } else if (data.precisaQr) setAberto(true);
      } catch { /* rede — tenta de novo na próxima */ }
    }
    conferir();
    const t = setInterval(conferir, rapido ? 3000 : POLL_MS);
    const onFocus = () => conferir();
    window.addEventListener('focus', onFocus);
    return () => { vivo = false; clearInterval(t); window.removeEventListener('focus', onFocus); };
  }, [isAdmin, rapido]);

  async function mostrarQr() {
    setConectando(true);
    try {
      const { data } = await api.post<Estado>('/api/caixa-codigo-qr/conectar');
      setEstado(data);
    } catch (e: any) {
      toast(e?.response?.data?.error || 'Não consegui gerar o QR agora', 'error');
      setConectando(false);
    }
  }

  function agoraNao() {
    const fim = Date.now() + SNOOZE_MS;
    try { localStorage.setItem(SNOOZE_KEY, String(fim)); } catch { /* ignore */ }
    setAte(fim);
    setConectando(false);
  }

  if (!isAdmin || naPagina || !aberto || !estado || estado.status === 'conectado' || Date.now() < ate) return null;
  const temQr = estado.status === 'qr' && !!estado.qr;

  return (
    <Modal title="WhatsApp do código da CAIXA desconectou" onClose={agoraNao} size="sm">
      <div className="space-y-3 text-sm text-slate-600">
        <div className="flex items-start gap-3 p-3 bg-amber-50 border border-amber-200 rounded-lg">
          <Smartphone size={18} className="text-amber-600 flex-shrink-0 mt-0.5" />
          <p className="text-amber-800">
            O código de verificação do simulador da CAIXA chega nesse WhatsApp. Enquanto ele estiver desconectado, <strong>a simulação da CAIXA fica parada</strong>.
          </p>
        </div>
        {temQr ? (
          <div className="space-y-2">
            <p>No celular que recebe o código: WhatsApp → <b>Aparelhos conectados</b> → <b>Conectar um aparelho</b> → aponte para o QR (ele troca sozinho).</p>
            <img src={estado.qr!} alt="QR do WhatsApp do código da CAIXA" className="w-64 h-64 mx-auto rounded-lg border border-slate-200 bg-white p-2" />
          </div>
        ) : conectando || estado.status === 'conectando' ? (
          <p className="text-slate-500">Gerando o QR…</p>
        ) : (
          <p>Clique em <strong>Mostrar QR</strong> e escaneie com o celular que recebe o código.</p>
        )}
      </div>
      <div className="flex justify-end gap-2 mt-5">
        <button onClick={agoraNao} className="text-sm px-3 py-1.5 rounded-lg text-slate-500 hover:text-slate-700">Agora não</button>
        {!temQr && (
          <button onClick={mostrarQr} disabled={conectando || estado.status === 'conectando'} className="text-sm px-4 py-1.5 rounded-lg text-white font-medium disabled:opacity-50" style={{ backgroundColor: '#005CA9' }}>
            {conectando || estado.status === 'conectando' ? 'Gerando…' : 'Mostrar QR'}
          </button>
        )}
      </div>
    </Modal>
  );
}
