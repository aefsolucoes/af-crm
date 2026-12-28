'use client';
import { useEffect, useState, Fragment } from 'react';
import Link from 'next/link';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import api from '@/lib/api';
import { getSocket } from '@/lib/socket';
import { useInboxSectorStore, InboxSector } from '@/store/inbox-sector.store';
import { useFunilSectorStore } from '@/store/funil-sector.store';
import { usePathname } from 'next/navigation';
import { cn } from '@/lib/utils';
import { useEmpresa } from '@/lib/empresa';
import { ANALISE_HREF, lerProdutoEscolhido } from '@/components/credit/produto-switch';
import {
  LayoutDashboard, Kanban, MessageSquare, CheckSquare, BarChart3, LogOut, Settings,
  FileText, Zap, UserCog, PanelLeftClose, PanelLeftOpen, Wallet, Upload, X, Sparkles, Phone, Mail, ChevronDown, Megaphone, Landmark, Gauge, Coins, ClipboardList, Files,
} from 'lucide-react';
import { useAuthStore } from '@/store/auth.store';
import { useSidebarStore } from '@/store/sidebar.store';
import { useRouter } from 'next/navigation';
import { Avatar } from './avatar';
import { effectivePermissions, PermissionKey } from '@/lib/permissions';

interface NavItem { href: string; label: string; icon: typeof BarChart3; perm: PermissionKey; }

const NAV: NavItem[] = [
  { href: '/dashboard', label: 'Dashboard', icon: BarChart3, perm: 'dashboard' },
  // perm: 'dashboard' de propósito — é a única permissão que todo papel tem
  // por padrão (ADMIN/MANAGER/AGENT), então todo colaborador vê esse atalho
  // sem precisar de configuração extra de permissão.
  { href: '/meu-assistente', label: 'Meu Assistente', icon: Sparkles, perm: 'dashboard' },
  { href: '/analise-credito', label: 'Análise de Crédito', icon: Landmark, perm: 'funnel_view' },
  // Item único pros 3 setores (Habitação/Consórcio/Home Equity) — antes eram
  // 3 itens de menu separados, um por setor; agora FunilView tem seu próprio
  // seletor de setor (mesmo critério de "só os próprios setores" de antes,
  // aplicado lá dentro em vez de aqui no menu).
  { href: '/funil', label: 'Funil de Vendas', icon: Kanban, perm: 'funnel_view' },
  { href: '/inbox', label: 'Inbox', icon: MessageSquare, perm: 'inbox_view' },
  { href: '/email', label: 'E-mail', icon: Mail, perm: 'inbox_view' },
  { href: '/chamadas', label: 'Chamadas', icon: Phone, perm: 'inbox_view' },
  { href: '/tarefas', label: 'Tarefas', icon: CheckSquare, perm: 'tasks' },
  { href: '/templates', label: 'Templates', icon: FileText, perm: 'templates' },
  { href: '/juntar-pdf', label: 'Juntar PDF', icon: Files, perm: 'inbox_view' }, // juntar e compactar PDF (Fabio 28/12)
  { href: '/automacao', label: 'Automações', icon: Zap, perm: 'automations' },
  { href: '/remarketing', label: 'Remarketing', icon: Megaphone, perm: 'automations' },
  { href: '/supervisao', label: 'Supervisão de sexta', icon: ClipboardList, perm: 'settings' },
  { href: '/usuarios', label: 'Usuários', icon: UserCog, perm: 'users' },
  { href: '/financeiro', label: 'Financeiro', icon: Wallet, perm: 'finance' },
  { href: '/importar', label: 'Importar', icon: Upload, perm: 'funnel_manage' },
  { href: '/medicao', label: 'Medição', icon: Gauge, perm: 'settings' },
  { href: '/custos', label: 'Custos', icon: Coins, perm: 'settings' },
  { href: '/configuracoes', label: 'Configurações', icon: Settings, perm: 'settings' },
];

/** Subitens da Inbox — um por funil (setor) que o usuário enxerga + Caixa
 *  de Entrada, com o número de conversas não lidas (Fabio 28/09). */
function InboxSectorLinks({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = usePathname();
  const sector = useInboxSectorStore((s) => s.sector);
  const queryClient = useQueryClient();
  const { data: sectors } = useQuery<InboxSector[]>({
    queryKey: ['inbox-sectors'],
    queryFn: async () => (await api.get('/api/messages/inbox-sectors')).data,
    refetchInterval: 30000,
  });
  useEffect(() => {
    const socket = getSocket();
    let t: ReturnType<typeof setTimeout> | null = null;
    const refresh = () => {
      if (t) return;
      t = setTimeout(() => { t = null; queryClient.invalidateQueries({ queryKey: ['inbox-sectors'] }); }, 800);
    };
    socket.on('new_notification', refresh);
    return () => { if (t) clearTimeout(t); socket.off('new_notification', refresh); };
  }, [queryClient]);
  if (!sectors?.length) return null;
  return (
    <div className="ml-5 pl-3 border-l border-af-blue space-y-0.5 pb-1">
      {sectors.map((s) => {
        const active = pathname.startsWith('/inbox') && sector === s.key;
        return (
          <Link
            key={s.key}
            href={s.key === 'all' ? '/inbox' : `/inbox?setor=${s.key}`}
            onClick={onNavigate}
            className={cn(
              'flex items-center gap-2 px-2.5 py-1.5 rounded-md text-[13px] transition-colors',
              active ? 'bg-af-blue text-white font-medium' : 'text-slate-400 hover:bg-af-blue hover:text-white'
            )}
          >
            <span className="truncate flex-1">{s.label}</span>
            {s.unread > 0 && (
              <span className="flex-shrink-0 min-w-[18px] h-[18px] px-1 rounded-full bg-emerald-500 text-white text-[10px] font-semibold flex items-center justify-center">{s.unread}</span>
            )}
          </Link>
        );
      })}
    </div>
  );
}

/** Subitens do Funil de Vendas — Caixa de Entrada + os setores do usuário
 *  (admin/sem setor vê todos), sem números (Fabio 28/09: "apenas os funis"). */
function FunilSectorLinks({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = usePathname();
  const current = useFunilSectorStore((s) => s.department);
  const me = useAuthStore((s) => s.user);
  const { data: departments } = useQuery<{ id: string; name: string }[]>({
    queryKey: ['departments'],
    queryFn: async () => (await api.get('/api/departments')).data,
  });
  const all = departments || [];
  const scoped = me?.role === 'ADMIN' || !me?.departmentIds?.length ? all : all.filter((d) => me.departmentIds!.includes(d.id));
  const items = ['Caixa de Entrada', ...scoped.map((d) => d.name).sort((a, b) => a.localeCompare(b, 'pt-BR'))];
  return (
    <div className="ml-5 pl-3 border-l border-af-blue space-y-0.5 pb-1">
      {items.map((name) => {
        const active = pathname.startsWith('/funil') && current === name;
        return (
          <Link
            key={name}
            href={`/funil?dep=${encodeURIComponent(name)}`}
            onClick={onNavigate}
            className={cn(
              'flex items-center px-2.5 py-1.5 rounded-md text-[13px] transition-colors truncate',
              active ? 'bg-af-blue text-white font-medium' : 'text-slate-400 hover:bg-af-blue hover:text-white'
            )}
          >
            <span className="truncate">{name}</span>
          </Link>
        );
      })}
    </div>
  );
}

// Itens do menu que abrem/fecham uma lista embaixo em vez de navegar.
const EXPANDABLE = ['/funil', '/inbox'];
// Análise de Crédito: um item só no menu (Fabio 10/11). Fica ativo no HE e no FH e abre o último escolhido na chave HE / FH da página.
const ANALISE = ['/analise-credito', '/analise-financiamento'];
const isActive = (pathname: string, href: string) => (ANALISE.includes(href) ? ANALISE.some((p) => pathname.startsWith(p)) : pathname.startsWith(href));

function SubLinks({ href, onNavigate }: { href: string; onNavigate?: () => void }) {
  return href === '/inbox' ? <InboxSectorLinks onNavigate={onNavigate} /> : <FunilSectorLinks onNavigate={onNavigate} />;
}

export function Sidebar() {
  const empresa = useEmpresa();
  const pathname = usePathname();
  const { user, logout } = useAuthStore();
  const { collapsed, toggle, init, mobileOpen, closeMobile } = useSidebarStore();
  const router = useRouter();
  const [analiseHref, setAnaliseHref] = useState('/analise-credito');
  useEffect(() => { setAnaliseHref(ANALISE.find((p) => pathname.startsWith(p)) || ANALISE_HREF[lerProdutoEscolhido()]); }, [pathname]);
  // "Inbox" e "Funil de Vendas": clicar abre/fecha a lista de setores no
  // próprio menu, sem navegar (Fabio 28/09) — computador e celular; já vem
  // aberto na seção em que a pessoa está.
  const [desktopOpenSections, setDesktopOpenSections] = useState<Record<string, boolean>>({});
  useEffect(() => {
    const cur = EXPANDABLE.find((h) => pathname.startsWith(h));
    if (cur) setDesktopOpenSections((st) => ({ ...st, [cur]: true }));
  }, [pathname]);
  const [mobileOpenSections, setMobileOpenSections] = useState<Record<string, boolean>>({});
  useEffect(() => {
    if (!mobileOpen) return;
    const cur = EXPANDABLE.find((h) => pathname.startsWith(h));
    setMobileOpenSections(cur ? { [cur]: true } : {});
  }, [mobileOpen, pathname]);

  // Mostra no menu só o que o usuário tem permissão de acessar. O filtro por
  // setor pro item "Funil de Vendas" saiu daqui — agora é o seletor de setor
  // dentro de FunilView (mesmo critério de "só os próprios setores", só que
  // aplicado lá dentro em vez de esconder/mostrar itens de menu inteiros).
  const perms = effectivePermissions(user?.role || 'AGENT', user?.permissions ?? null);
  const nav = NAV.filter((item) => perms[item.perm]);

  useEffect(() => {
    init();
  }, [init]);

  // Fecha o drawer mobile ao navegar (link clicado ou navegação
  // programática) — cobre os dois casos sem precisar de onClick manual em
  // cada item do menu.
  useEffect(() => {
    closeMobile();
  }, [pathname, closeMobile]);

  // Trava o scroll do body e fecha no Escape enquanto o drawer está aberto —
  // mesmo padrão do Modal (components/ui/modal.tsx).
  useEffect(() => {
    if (!mobileOpen) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closeMobile(); };
    document.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prev;
      document.removeEventListener('keydown', onKey);
    };
  }, [mobileOpen, closeMobile]);

  function handleLogout() {
    logout();
    router.push('/login');
  }

  return (
    <>
    {/* Desktop — rail fixo, some do fluxo abaixo do breakpoint md (drawer assume). */}
    <aside className={cn('hidden md:flex flex-shrink-0 app-sidebar-surface flex-col h-full transition-all duration-200', collapsed ? 'w-16' : 'w-60')}>
      {/* Logo */}
      <div className={cn('py-5 border-b border-af-blue flex items-center', collapsed ? 'px-3 justify-center' : 'px-5 justify-between gap-3')}>
        <div className={cn('flex items-center gap-3 min-w-0', collapsed && 'gap-0')}>
          <div className="w-8 h-8 bg-af-mid rounded-lg flex items-center justify-center flex-shrink-0">
            <LayoutDashboard size={16} className="text-white" />
          </div>
          {!collapsed && (
            <div className="min-w-0">
              <p className="text-white font-bold text-sm leading-tight truncate">AF CRM</p>
              {empresa.nomeCurto && <p className="text-slate-400 text-xs truncate">{empresa.nomeCurto}</p>}
            </div>
          )}
        </div>
        {!collapsed && (
          <button
            onClick={toggle}
            className="p-1.5 rounded-lg text-slate-300 bg-af-blue hover:bg-af-mid hover:text-white transition-colors flex-shrink-0"
            title="Esconder painel"
          >
            <PanelLeftClose size={18} />
          </button>
        )}
      </div>

      {collapsed && (
        <button
          onClick={toggle}
          className="mx-auto mt-3 p-1.5 rounded-lg text-slate-300 bg-af-blue hover:bg-af-mid hover:text-white transition-colors"
          title="Mostrar painel"
        >
          <PanelLeftOpen size={18} />
        </button>
      )}

      {/* Nav */}
      <nav className="flex-1 px-3 py-4 space-y-1 overflow-y-auto overflow-x-hidden scrollbar-thin">
        {nav.map(({ href, label, icon: Icon }) => {
          const active = isActive(pathname, href);
          return (
            <Fragment key={href}>
            {EXPANDABLE.includes(href) && !collapsed ? (
              <button
                onClick={() => setDesktopOpenSections((st) => ({ ...st, [href]: !st[href] }))}
                className={cn(
                  'w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors',
                  active ? 'bg-af-mid text-white' : 'text-slate-300 hover:bg-af-blue hover:text-white'
                )}
              >
                <Icon size={17} className="flex-shrink-0" />
                {label}
                <ChevronDown size={15} className={cn('ml-auto transition-transform', desktopOpenSections[href] && 'rotate-180')} />
              </button>
            ) : (
              <Link
                href={href === '/analise-credito' ? analiseHref : href}
                title={collapsed ? label : undefined}
                className={cn(
                  'flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors',
                  collapsed && 'justify-center px-0',
                  active
                    ? 'bg-af-mid text-white'
                    : 'text-slate-300 hover:bg-af-blue hover:text-white'
                )}
              >
                <Icon size={17} className="flex-shrink-0" />
                {!collapsed && label}
              </Link>
            )}
            {EXPANDABLE.includes(href) && desktopOpenSections[href] && !collapsed && <SubLinks href={href} />}
            </Fragment>
          );
        })}
      </nav>

      {/* User */}
      {user && (
        <div className={cn('py-4 border-t border-af-blue', collapsed ? 'px-2' : 'px-3')}>
          <div className={cn('flex items-center gap-3', collapsed ? 'justify-center px-0' : 'px-2')}>
            <Avatar name={user.name} size="sm" />
            {!collapsed && (
              <>
                <div className="flex-1 min-w-0">
                  <p className="text-white text-xs font-medium truncate">{user.name}</p>
                  <p className="text-slate-400 text-xs truncate">{user.email}</p>
                </div>
                <button onClick={handleLogout} className="text-slate-400 hover:text-red-400 transition-colors" title="Sair">
                  <LogOut size={15} />
                </button>
              </>
            )}
          </div>
          {collapsed && (
            <button onClick={handleLogout} className="mt-2 mx-auto flex text-slate-400 hover:text-red-400 transition-colors" title="Sair">
              <LogOut size={15} />
            </button>
          )}
        </div>
      )}
    </aside>

    {/* Mobile — drawer off-canvas, mesmo padrão visual do Modal (backdrop +
        Escape fecha), some acima do breakpoint md. Sempre expandido (rótulos
        visíveis) — não tem sentido colapsar um drawer que já fecha sozinho. */}
    {mobileOpen && (
      <div className="md:hidden fixed inset-0 z-50 flex">
        <div className="absolute inset-0 bg-black/50" onClick={closeMobile} />
        <aside className="relative w-72 max-w-[85vw] app-sidebar-surface flex flex-col h-full shadow-2xl">
          <div className="py-5 px-5 border-b border-af-blue flex items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-8 h-8 bg-af-mid rounded-lg flex items-center justify-center flex-shrink-0">
                <LayoutDashboard size={16} className="text-white" />
              </div>
              <div className="min-w-0">
                <p className="text-white font-bold text-sm leading-tight truncate">AF CRM</p>
                {empresa.nomeCurto && <p className="text-slate-400 text-xs truncate">{empresa.nomeCurto}</p>}
              </div>
            </div>
            <button onClick={closeMobile} className="text-slate-400 hover:text-white transition-colors flex-shrink-0" title="Fechar">
              <X size={20} />
            </button>
          </div>

          <nav className="flex-1 px-3 py-4 space-y-1 overflow-y-auto overflow-x-hidden scrollbar-thin">
            {nav.map(({ href, label, icon: Icon }) => {
              const active = isActive(pathname, href);
              return (
                <Fragment key={href}>
                {EXPANDABLE.includes(href) ? (
                  <button
                    onClick={() => setMobileOpenSections((st) => ({ ...st, [href]: !st[href] }))}
                    className={cn(
                      'w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors',
                      active ? 'bg-af-mid text-white' : 'text-slate-300 hover:bg-af-blue hover:text-white'
                    )}
                  >
                    <Icon size={17} className="flex-shrink-0" />
                    {label}
                    <ChevronDown size={15} className={cn('ml-auto transition-transform', mobileOpenSections[href] && 'rotate-180')} />
                  </button>
                ) : (
                  <Link
                    href={href === '/analise-credito' ? analiseHref : href}
                    className={cn(
                      'flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors',
                      active ? 'bg-af-mid text-white' : 'text-slate-300 hover:bg-af-blue hover:text-white'
                    )}
                  >
                    <Icon size={17} className="flex-shrink-0" />
                    {label}
                  </Link>
                )}
                {EXPANDABLE.includes(href) && mobileOpenSections[href] && <SubLinks href={href} onNavigate={closeMobile} />}
                </Fragment>
              );
            })}
          </nav>

          {user && (
            <div className="py-4 px-3 border-t border-af-blue">
              <div className="flex items-center gap-3 px-2">
                <Avatar name={user.name} size="sm" />
                <div className="flex-1 min-w-0">
                  <p className="text-white text-xs font-medium truncate">{user.name}</p>
                  <p className="text-slate-400 text-xs truncate">{user.email}</p>
                </div>
                <button onClick={handleLogout} className="text-slate-400 hover:text-red-400 transition-colors" title="Sair">
                  <LogOut size={15} />
                </button>
              </div>
            </div>
          )}
        </aside>
      </div>
    )}
    </>
  );
}
