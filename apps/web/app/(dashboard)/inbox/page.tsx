'use client';
import { useState, useCallback, useEffect, useMemo, useRef, Suspense } from 'react';
import { useSearchParams, useRouter, usePathname } from 'next/navigation';
import { useQuery, useQueryClient, useInfiniteQuery } from '@tanstack/react-query';
import { Topbar } from '@/components/ui/topbar';
import { ConversationList } from '@/components/inbox/conversation-list';
import { ChatWindow } from '@/components/inbox/chat-window';
import { InboxLeadPanel } from '@/components/inbox/inbox-lead-panel';
import { Conversation, Message, LeadDetail } from '@/types';
import api from '@/lib/api';
import { getSocket } from '@/lib/socket';
import { PanelRightOpen, PanelRightClose } from 'lucide-react';
import { useIsMobile } from '@/hooks/use-media-query';
import { useInboxSectorStore, InboxSector } from '@/store/inbox-sector.store';

// Lembra se o painel de dados do cliente/grupo deve ficar escondido — pra
// quem prefere mais espaço pra conversa e não quer reesconder toda vez.
const HIDE_LEAD_PANEL_KEY = 'af-crm:inbox:hideLeadPanel';
function readHideLeadPanel(): boolean {
  if (typeof window === 'undefined') return false;
  try { return localStorage.getItem(HIDE_LEAD_PANEL_KEY) === '1'; } catch { return false; }
}
function storeHideLeadPanel(hidden: boolean) {
  if (typeof window === 'undefined') return;
  try { localStorage.setItem(HIDE_LEAD_PANEL_KEY, hidden ? '1' : '0'); } catch { /* modo privado etc. */ }
}

async function fetchConversations(): Promise<Conversation[]> {
  // Timeout explícito: sem ele, uma consulta lenta no servidor deixava a lista
  // presa no esqueleto de carregamento pra sempre, sem erro e sem retry —
  // parecia que "sumiram todas as conversas". Melhor falhar e mostrar o botão
  // de tentar de novo do que pendurar em silêncio.
  const { data } = await api.get('/api/messages', { timeout: 20000 });
  return data;
}

// Histórico paginado (achado real 2026-09-24: buscar a conversa inteira de
// uma vez travava o celular em conversas longas — sem contagem, sem
// virtualização, cada tecla digitada redesenhava milhares de balões).
// `before` = createdAt da mensagem mais antiga já carregada, pra pedir a
// leva anterior a ela. Sem `before`, vem a mais recente.
const MESSAGES_PAGE_SIZE = 50;
async function fetchMessages(leadId: string, before?: string): Promise<Message[]> {
  const { data } = await api.get('/api/messages', { params: { leadId, limit: MESSAGES_PAGE_SIZE, ...(before ? { before } : {}) } });
  return data;
}

async function fetchLead(id: string): Promise<LeadDetail> {
  const { data } = await api.get(`/api/leads/${id}`);
  return data;
}

export default function InboxPage() {
  return (
    <Suspense fallback={<div className="flex flex-col h-full" />}>
      <InboxPageInner />
    </Suspense>
  );
}

function InboxPageInner() {
  const searchParams = useSearchParams();
  const leadIdParam = searchParams.get('leadId');
  // Aba de funil escolhida no menu lateral (?setor=id do setor | none = Caixa de Entrada).
  const sector = searchParams.get('setor') || 'all';
  const setSector = useInboxSectorStore((s) => s.setSector);
  useEffect(() => { setSector(sector); }, [sector, setSector]);
  useEffect(() => () => setSector('all'), [setSector]);
  const { data: sectors } = useQuery<InboxSector[]>({
    queryKey: ['inbox-sectors'],
    queryFn: async () => (await api.get('/api/messages/inbox-sectors')).data,
  });
  const sectorLabel = sector === 'all' ? null : sectors?.find((s) => s.key === sector)?.label || null;
  const [selectedId, setSelectedId] = useState<string | null>(leadIdParam);
  const [localMessages, setLocalMessages] = useState<Message[]>([]);
  const [hideLeadPanel, setHideLeadPanel] = useState(readHideLeadPanel);
  // No mobile as 3 colunas (lista/chat/painel) não cabem lado a lado — mostra
  // um painel por vez. Lista some ao abrir uma conversa (ChatWindow ganha um
  // botão de voltar); o painel de dados vira um overlay sob demanda.
  const isMobile = useIsMobile();
  const [showMobileInfo, setShowMobileInfo] = useState(false);
  const queryClient = useQueryClient();

  function toggleLeadPanel(hidden: boolean) {
    setHideLeadPanel(hidden);
    storeHideLeadPanel(hidden);
  }

  // Abre a conversa direto via ?leadId= (ex: vindo de um card do Funil)
  useEffect(() => {
    if (leadIdParam && leadIdParam !== selectedId) {
      setSelectedId(leadIdParam);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leadIdParam]);

  // O endereço ACOMPANHA a conversa aberta (27/10: Andreia mandou "Bom dia Rosana" e foi pro Reginaldo; Fabio mandou "Tá ok!" pra Rosana e foi pro Hélio).
  // Escolher pela lista não mudava o ?leadId= — quando o app recarregava (o iPhone recarrega ao voltar de outro app) ou uma notificação apontava
  // pro mesmo endereço, voltava a conversa ANTERIOR na tela, sem ninguém perceber.
  const router = useRouter();
  const pathname = usePathname();
  useEffect(() => {
    if ((selectedId || null) === (leadIdParam || null)) return;
    const params = new URLSearchParams(searchParams.toString());
    if (selectedId) params.set('leadId', selectedId); else params.delete('leadId');
    const qs = params.toString();
    router.replace(`${pathname}${qs ? `?${qs}` : ''}`, { scroll: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  // Notificação tocada com a Inbox aberta (aviso do service worker, ver layout): troca de conversa na hora.
  useEffect(() => {
    const onOpenLead = (ev: Event) => {
      const id = (ev as CustomEvent<string>).detail;
      if (!id) return;
      setSelectedId(id);
      setShowMobileInfo(false);
    };
    window.addEventListener('af:open-lead', onOpenLead);
    return () => window.removeEventListener('af:open-lead', onOpenLead);
  }, []);

  const { data: conversations, isLoading: loadingConvs, isError: convsError, refetch: refetchConvs } = useQuery({
    queryKey: ['conversations'],
    queryFn: fetchConversations,
    refetchInterval: () => (getSocket().connected ? 60000 : 10000), // rede de segurança; o tempo real vem pelo socket abaixo (caído: confere de 10 em 10 s)
    // Blip de rede/servidor não pode zerar a lista: tenta de novo sozinho antes
    // de desistir, e o que já tinha carregado continua na tela enquanto isso.
    retry: 3,
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 8000),
  });

  // Atualiza a lista de conversas em TEMPO REAL (sem esperar o poll).
  // Mensagem nova ('new_notification', vem com a própria mensagem): só a
  // conversa dela muda e sobe pro topo — antes cada mensagem fazia todo
  // mundo com a Inbox aberta baixar a lista inteira de novo (Fabio 08/10:
  // "o CRM tá travando"). Conversa que ainda não está na lista (cliente
  // novo) ou outros eventos: recarrega a lista, agrupando rajadas.
  const selectedIdRef = useRef<string | null>(selectedId);
  useEffect(() => { selectedIdRef.current = selectedId; }, [selectedId]);
  useEffect(() => {
    const socket = getSocket();
    let t: ReturnType<typeof setTimeout> | null = null;
    const refresh = () => {
      if (t) return; // agrupa rajadas de eventos em 1 atualização
      t = setTimeout(() => { t = null; queryClient.invalidateQueries({ queryKey: ['conversations'] }); }, 1500);
    };
    const onNotification = (payload: { leadId?: string; message?: Message }) => {
      const msg = payload?.message;
      if (!payload?.leadId || !msg) { refresh(); return; }
      let found = false;
      queryClient.setQueryData<Conversation[]>(['conversations'], (old) => {
        if (!old) return old;
        const idx = old.findIndex((c) => c.id === payload.leadId);
        if (idx === -1) return old;
        found = true;
        const conv = old[idx];
        const countsAsUnread = msg.direction === 'INBOUND' && selectedIdRef.current !== payload.leadId;
        const updated: Conversation = {
          ...conv,
          messages: [{ ...msg, content: String(msg.content || '').slice(0, 160) }],
          _count: { messages: conv._count.messages + (countsAsUnread ? 1 : 0) },
          // Cliente respondeu: sai da aba Remarketing na hora.
          remarketing: msg.direction === 'INBOUND' ? false : conv.remarketing,
        };
        return [updated, ...old.slice(0, idx), ...old.slice(idx + 1)];
      });
      // Template enviado (pode ser do remarketing): relê pra saber em que aba a conversa fica.
      if (!found || (msg.direction === 'OUTBOUND' && (msg as { templateName?: string | null }).templateName)) refresh();
    };
    // Dois cards viraram um (unificação): o que fica ganhou as mensagens e notas do outro — relê; se a conversa aberta era a do card que sumiu, abre a que ficou.
    const onMerged = ({ keepId, sourceId }: { keepId: string; sourceId: string }) => {
      queryClient.invalidateQueries({ queryKey: ['messages', keepId] });
      queryClient.invalidateQueries({ queryKey: ['lead', keepId] });
      if (selectedIdRef.current === sourceId) setSelectedId(keepId);
    };
    socket.on('new_conversation', refresh);
    socket.on('new_notification', onNotification);
    socket.on('lead_merged', onMerged);
    // Outro colaborador marcou/desmarcou um lead como importante — atualiza
    // a estrela na lista pra quem também está com a Inbox aberta.
    socket.on('lead_starred', refresh);
    socket.on('connect', refresh); // reconectou (deploy, token renovado, celular voltou): busca o que chegou enquanto estava caído
    return () => {
      if (t) clearTimeout(t);
      socket.off('new_conversation', refresh);
      socket.off('new_notification', onNotification);
      socket.off('lead_merged', onMerged);
      socket.off('lead_starred', refresh);
      socket.off('connect', refresh);
    };
  }, [queryClient]);

  // Ao abrir uma conversa, marca as mensagens como lidas (some o contador azul)
  useEffect(() => {
    if (!selectedId) return;
    // Zera o contador na hora, sem recarregar a lista inteira.
    queryClient.setQueryData<Conversation[]>(['conversations'], (old) =>
      old?.map((c) => (c.id === selectedId && c._count.messages ? { ...c, _count: { messages: 0 } } : c)));
    api.post('/api/messages/read', { leadId: selectedId })
      .then(() => {
        queryClient.invalidateQueries({ queryKey: ['inbox-sectors'] });
      })
      .catch(() => {});
  }, [selectedId, queryClient]);

  const {
    data: messagesPages,
    fetchNextPage: fetchOlderMessages,
    hasNextPage: hasOlderMessages,
    isFetchingNextPage: loadingOlderMessages,
  } = useInfiniteQuery({
    queryKey: ['messages', selectedId],
    queryFn: ({ pageParam }) => fetchMessages(selectedId!, pageParam),
    enabled: !!selectedId,
    // Voltar pra uma conversa sempre confere o que chegou enquanto ela estava fechada (fora da sala do socket) — com o padrão de 30 s, voltar rápido mostrava o histórico velho.
    staleTime: 0,
    refetchInterval: () => (getSocket().connected ? false : 10000), // socket caído: a conversa aberta confere sozinha de 10 em 10 s
    initialPageParam: undefined as string | undefined,
    // Cada página vem em ordem cronológica (mais antiga primeiro) — se a
    // leva veio "cheia" (bateu o tamanho da página), pode ter mais antes
    // dela; usa a mensagem mais antiga DESSA leva como cursor da próxima.
    getNextPageParam: (lastPage) => (lastPage.length === MESSAGES_PAGE_SIZE ? lastPage[0]?.createdAt : undefined),
  });
  // pages[0] = leva mais recente, pages[1] = leva anterior a essa, etc. —
  // junta da mais antiga pra mais nova, pra ficar na ordem de exibição.
  const messages = useMemo(
    () => (messagesPages ? messagesPages.pages.slice().reverse().flat() : undefined),
    [messagesPages]
  );

  const { data: lead, refetch: refetchLead } = useQuery({
    queryKey: ['lead', selectedId],
    queryFn: () => fetchLead(selectedId!),
    enabled: !!selectedId,
    staleTime: 0,
  });

  const handleNewMessage = useCallback((msg: Message) => {
    // Evita duplicata: a mesma mensagem chega pela resposta do POST e pelo eco do socket
    setLocalMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));
  }, []);

  const handleRefresh = useCallback(() => {
    refetchLead();
    queryClient.invalidateQueries({ queryKey: ['conversations'] });
  }, [refetchLead, queryClient]);

  // Memoizado: sem isso, virava um array NOVO em toda renderização do Inbox
  // (poll de 30s de `conversations`, socket de outras conversas etc.) — o
  // efeito de auto-scroll do ChatWindow reage a QUALQUER troca de referência
  // de `messages`, então a conversa era puxada de volta pro final mesmo sem
  // nenhuma mensagem nova, no meio de o usuário rolar pra cima pra ler o
  // histórico. Agora só muda de referência quando o conteúdo realmente muda.
  // As que chegaram ao vivo ficam guardadas por conversa (não se apagam ao trocar/clicar de novo): antes eram zeradas a cada clique na lista e,
  // com a leva do histórico ainda "fresca" no cache, a mensagem sumia da tela até recarregar (Fabio 08/11, Andréa: o "Recebi sua proposta" saiu e não aparecia).
  const allMessages = useMemo(
    () => [...(messages || []), ...localMessages.filter((m) => m.leadId === selectedId && !messages?.find((x) => x.id === m.id))],
    [messages, localMessages, selectedId]
  );

  const selectedConv = conversations?.find((c) => c.id === selectedId);
  // Só as conversas do funil escolhido no menu lateral (setor do card).
  // Aba "Remarketing" (Fabio 17/12): quem recebeu o disparo e ainda não respondeu fica só nela — não empurra pra baixo os clientes em
  // atendimento. Respondeu → volta pra lista normal. A busca continua achando todo mundo do funil (searchPool).
  const sectorAll = useMemo(() => {
    const all = conversations || [];
    if (sector === 'all' || sector === 'remarketing') return all;
    return all.filter((c) => (c.pipeline?.departmentId ?? null) === (sector === 'none' ? null : sector));
  }, [conversations, sector]);
  const sectorConversations = useMemo(
    // A conversa aberta (?leadId=) fica na lista mesmo sendo do remarketing — senão o painel abre sem item marcado.
    () => sectorAll.filter((c) => c.id === selectedId || (sector === 'remarketing' ? !!c.remarketing : !c.remarketing)),
    [sectorAll, sector, selectedId]
  );
  const cf = ((lead as any)?.customFields || {}) as Record<string, string>;
  const displayName = cf.participante_1 || lead?.contact?.name || lead?.name || '';
  // Quem está falando no WhatsApp pode não ser o titular (ex.: a esposa que preencheu a proposta — Fabio 22/10): o cumprimento e os templates usam o nome dela.
  const firstCap = (v: unknown) => { const w = String(v || '').trim().split(/\s+/)[0]; return w ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : ''; };
  const speaker = cf.falando_com
    ? { first: firstCap(cf.falando_com), label: `${String(cf.falando_com).trim()}${cf.falando_com_relacao ? ` · ${String(cf.falando_com_relacao).toLowerCase()} de ${firstCap(cf.participante_1 || lead?.name)}` : ''}` }
    : undefined;

  // No mobile: lista cheia quando nada selecionado, chat cheio quando
  // selecionado (nunca os dois ao mesmo tempo — não cabe). No desktop os
  // dois sempre convivem lado a lado, como sempre foi.
  const showList = !isMobile || !selectedId;
  const showChatArea = !isMobile || !!selectedId;

  return (
    <div className="flex flex-col h-full">
      <Topbar title={sectorLabel ? `Inbox · ${sectorLabel}` : 'Inbox'} subtitle={sector === 'remarketing' ? 'Quem recebeu o remarketing e ainda não respondeu (respondeu → volta pra lista normal)' : sectorLabel ? `Só os clientes do funil ${sectorLabel}` : 'Mensagens unificadas'} />
      <div className="flex flex-1 overflow-hidden relative">
        {showList && (
          <ConversationList
            conversations={sectorConversations}
            searchPool={sectorAll}
            selectedId={selectedId || undefined}
            onSelect={(id) => { setSelectedId(id); setShowMobileInfo(false); }}
            loading={loadingConvs}
            loadError={convsError}
            onRetry={() => { refetchConvs(); }}
          />
        )}

        {showChatArea && (selectedId && lead ? (
          <>
            <ChatWindow
              key={selectedId /* conversa nova = caixa de texto nova: o que foi digitado numa conversa nunca vai junto pra outra */}
              leadId={selectedId}
              leadName={selectedConv?.contact?.name || selectedConv?.name || displayName}
              greetingName={speaker?.first}
              speakerLabel={speaker?.label}
              messages={allMessages}
              notes={lead.notes}
              aiAutoReplyActive={(lead as any).aiAutoReplyActive}
              recadoAoAbrir={(lead as any).customFields?._recadoAoAbrir || null}
              starred={(lead as any).starred}
              departmentId={(lead as any).pipeline?.department?.id}
              onNewMessage={handleNewMessage}
              onClose={() => { setSelectedId(null); setShowMobileInfo(false); }}
              onOpenInfo={() => setShowMobileInfo(true)}
              hasOlderMessages={hasOlderMessages}
              loadingOlderMessages={loadingOlderMessages}
              onLoadOlderMessages={fetchOlderMessages}
            />
            {/* Painel de dados: desktop mostra sempre ao lado; mobile só como
                overlay sob demanda (botão "i" no cabeçalho do chat). A barra
                de mostrar/esconder fica SEMPRE na mesma posição (borda entre
                chat e painel), nos dois estados — antes cada lado tinha um
                botão num lugar diferente (um preso no cabeçalho do painel,
                outro só quando colapsado); usuário pediu "quero que ele
                fique na barra, tanto de um lado quanto do outro". */}
            {!isMobile && (
              <>
                {/* Transparente parado, cor só aparece no hover — mesmo
                    padrão do botão "Esconder dados do cliente" de dentro do
                    painel (usuário pediu pra ficar igual dos dois lados). */}
                <button
                  onClick={() => toggleLeadPanel(!hideLeadPanel)}
                  title={hideLeadPanel ? 'Mostrar dados do cliente' : 'Esconder dados do cliente'}
                  className="group flex-shrink-0 w-5 border-l border-af-border bg-af-light hover:bg-af-mid flex items-center justify-center transition-colors"
                >
                  {hideLeadPanel
                    ? <PanelRightOpen size={14} className="text-af-mid group-hover:text-white transition-colors" />
                    : <PanelRightClose size={14} className="text-af-mid group-hover:text-white transition-colors" />}
                </button>
                {!hideLeadPanel && (
                  <InboxLeadPanel lead={lead} onRefresh={handleRefresh} />
                )}
              </>
            )}
            {isMobile && showMobileInfo && (
              <div className="fixed inset-0 z-50 flex flex-col md:hidden">
                {/* Sem h-full o painel só ficava alto o quanto o conteúdo
                    exigia (flex-col não estica altura por padrão), sobrando
                    fundo vazio ou cortando o popup — ficava com cara de
                    quebrado. */}
                <InboxLeadPanel lead={lead} onRefresh={handleRefresh} onHide={() => setShowMobileInfo(false)} className="w-full h-full" />
              </div>
            )}
          </>
        ) : (
          <div className="flex-1 flex items-center justify-center bg-slate-50">
            <div className="text-center text-slate-400">
              <p className="text-4xl mb-3">💬</p>
              <p className="text-sm font-medium">Selecione uma conversa</p>
              <p className="text-xs mt-1">para visualizar as mensagens</p>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
