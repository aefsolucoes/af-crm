'use client';
import { useEffect, useMemo, useState } from 'react';
import { Topbar } from '@/components/ui/topbar';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { toast } from '@/components/ui/toast';
import api from '@/lib/api';
import { TemplateImage, fileToBase64 } from '@/components/settings/template-image';
import { useAuthStore } from '@/store/auth.store';
import { Plus, Trash2, Edit2, Copy, Search, MessageSquare, Tag, Send, BadgeCheck, Clock, XCircle, ShieldCheck, Zap, Building2, MousePointerClick, Eye } from 'lucide-react';
import {
  MessageTemplate as LocalTemplate, TemplateCategory as Category, CATEGORY_META,
  extractVariables, fillTemplate,
} from '@/lib/templates';

// Template salvo no banco (compartilhado pela conta) — mesma forma do local,
// mais os campos de gatilho automático e o setor dono.
interface Template extends Omit<LocalTemplate, 'category'> {
  category: Category;
  triggerText?: string | null;
  triggerActive?: boolean;
  departmentId?: string | null;
}

interface DepartmentOption { id: string; name: string; }

const EMPTY_FORM = {
  name: '', category: 'geral' as Category, body: '', triggerText: '', triggerActive: false, departmentId: '',
  buttonType: '' as '' | 'QUICK_REPLY' | 'URL',
  quickReply1: '', quickReply2: '', quickReply3: '',
  ctaUrlText: '', ctaUrl: '',
};

// ── Templates do WhatsApp (Meta) — precisam de aprovação antes de usar ───────
type MetaTemplateStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | string;
interface MetaTemplate {
  name: string;
  status: MetaTemplateStatus;
  category: string;
  language: string;
  rejected_reason?: string;
  components: {
    type: string;
    text?: string;
    format?: string;
    buttons?: { type: string; text: string; url?: string; phone_number?: string }[];
    example?: { body_text?: string[][]; header_text?: string[]; header_handle?: string[] };
  }[];
}

/** Texto do template com as variáveis {{1}}, {{2}}… trocadas pelo exemplo
 *  cadastrado na Meta, destacadas (no envio entram os dados do cliente). */
function renderWithExamples(text: string, examples: string[] = []) {
  return text.split(/(\{\{\s*\d+\s*\}\})/g).map((part, i) => {
    const m = part.match(/^\{\{\s*(\d+)\s*\}\}$/);
    if (!m) return <span key={i}>{part}</span>;
    const ex = examples[Number(m[1]) - 1];
    return <span key={i} title={`Variável ${part}`} className="bg-emerald-100 text-emerald-800 rounded px-1 font-medium">{ex || part}</span>;
  });
}

/** Prévia do template como o cliente vê no WhatsApp: cabeçalho, texto,
 *  rodapé e os botões embaixo do balão. */
function MetaTemplatePreview({ t }: { t: MetaTemplate }) {
  const header = t.components.find((c) => c.type === 'HEADER');
  const body = t.components.find((c) => c.type === 'BODY');
  const footer = t.components.find((c) => c.type === 'FOOTER');
  const buttons = t.components.find((c) => c.type === 'BUTTONS')?.buttons || [];
  return (
    <div className="rounded-xl bg-[#efeae2] p-4">
      <div className="max-w-sm">
        <div className="bg-white rounded-lg rounded-tl-none shadow-sm px-3 py-2 text-sm text-slate-800">
          {header && (header.format === 'TEXT' || !header.format) && header.text && (
            <p className="font-semibold mb-1">{renderWithExamples(header.text, header.example?.header_text)}</p>
          )}
          {header?.format === 'IMAGE' && <TemplateImage name={t.name} link={header.example?.header_handle?.[0]} className="mb-2" />}
          {header && header.format && header.format !== 'TEXT' && header.format !== 'IMAGE' && (
            <p className="text-xs text-slate-400 mb-1">[{header.format === 'VIDEO' ? 'vídeo' : 'documento'} no topo]</p>
          )}
          <p className="whitespace-pre-wrap leading-relaxed">{renderWithExamples(body?.text || '', body?.example?.body_text?.[0])}</p>
          {footer?.text && <p className="mt-1 text-xs text-slate-400">{footer.text}</p>}
        </div>
        {buttons.map((b, i) => (
          <div key={i} className="mt-1 bg-white rounded-lg shadow-sm py-2 text-center text-sm font-medium text-sky-600">
            {b.type === 'URL' ? '🔗 ' : b.type === 'PHONE_NUMBER' ? '📞 ' : ''}{b.text}
          </div>
        ))}
      </div>
    </div>
  );
}
const META_CATEGORY_LABEL: Record<string, string> = { MARKETING: 'Marketing', UTILITY: 'Utilidade', AUTHENTICATION: 'Autenticação' };
const META_STATUS_META: Record<string, { label: string; color: string; icon: typeof BadgeCheck }> = {
  APPROVED: { label: 'Aprovado', color: 'bg-emerald-50 text-emerald-600', icon: BadgeCheck },
  PENDING:  { label: 'Em análise', color: 'bg-amber-50 text-amber-600', icon: Clock },
  REJECTED: { label: 'Rejeitado', color: 'bg-red-50 text-red-500', icon: XCircle },
};
const META_EMPTY_FORM = {
  name: '', category: 'UTILITY', language: 'pt_BR', body: '', footer: '', codeExpirationMinutes: '10',
  bodyExamples: [] as string[],
  quickReply1: '', quickReply2: '', quickReply3: '',
  ctaUrlText: '', ctaUrl: '',
  ctaPhoneText: '', ctaPhoneNumber: '',
  // Imagem no topo (Fabio 17/12) — JPG/PNG até 5 MB.
  headerImage: null as File | null,
};

/** Números das variáveis {{1}}, {{2}}… que aparecem no texto, em ordem crescente e sem repetir. */
function bodyVarNumbers(body: string): number[] {
  const nums = Array.from(body.matchAll(/\{\{\s*(\d+)\s*\}\}/g), (m) => Number(m[1]));
  return Array.from(new Set(nums)).sort((a, b) => a - b);
}

function WhatsAppTemplatesTab() {
  const me = useAuthStore((s) => s.user);
  const isAdmin = me?.role === 'ADMIN';
  const [departments, setDepartments] = useState<DepartmentOption[]>([]);
  // Admin escolhe o setor (número da API) que quer ver; colaborador fica
  // travado no PRIMEIRO próprio setor (mesmo comportamento do resto do CRM
  // pros lugares que ainda não pedem escolha explícita entre 2+ setores).
  const [metaDepartmentId, setMetaDepartmentId] = useState(isAdmin ? '' : (me?.departmentIds?.[0] || ''));

  const [items, setItems] = useState<MetaTemplate[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState('');
  const [showModal, setShowModal] = useState(false);
  const [form, setForm] = useState(META_EMPTY_FORM);
  const headerPreview = useMemo(() => (form.headerImage ? URL.createObjectURL(form.headerImage) : null), [form.headerImage]);
  useEffect(() => () => { if (headerPreview) URL.revokeObjectURL(headerPreview); }, [headerPreview]);
  const [saving, setSaving] = useState(false);
  const [deletingName, setDeletingName] = useState<string | null>(null);
  const [viewing, setViewing] = useState<MetaTemplate | null>(null);

  useEffect(() => {
    if (isAdmin) api.get('/api/departments').then(({ data }) => setDepartments(data)).catch(() => {});
  }, [isAdmin]);

  async function load(departmentId: string) {
    setLoading(true);
    setErrorMsg('');
    try {
      const qs = departmentId ? `?departmentId=${departmentId}` : '';
      const { data } = await api.get(`/api/settings/whatsapp/templates${qs}`);
      setItems(data.templates || []);
    } catch (err: any) {
      setItems(null);
      setErrorMsg(err?.response?.data?.error || 'Erro ao buscar templates');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { load(metaDepartmentId); }, [metaDepartmentId]);

  const isAuth = form.category === 'AUTHENTICATION';
  // Variáveis do corpo ({{1}}, {{2}}…) — a Meta exige um exemplo pra cada.
  const bodyVars = isAuth ? [] : bodyVarNumbers(form.body);
  const maxBodyVar = bodyVars.length ? bodyVars[bodyVars.length - 1] : 0;
  const bodyVarsSequential = bodyVars.every((n, i) => n === i + 1);

  async function handleDelete(name: string) {
    if (!confirm(`Excluir o template "${name}"? Ele deixa de poder ser usado — a Meta some com o histórico de aprovação dele.`)) return;
    setDeletingName(name);
    try {
      const qs = metaDepartmentId ? `?departmentId=${metaDepartmentId}` : '';
      await api.delete(`/api/settings/whatsapp/templates/${encodeURIComponent(name)}${qs}`);
      toast('Template excluído!');
      setItems((prev) => (prev || []).filter((t) => t.name !== name));
    } catch (err: any) {
      toast(err?.response?.data?.error || 'Erro ao excluir template', 'error');
    } finally {
      setDeletingName(null);
    }
  }

  async function handleSubmit() {
    if (!form.name.trim() || (!isAuth && !form.body.trim())) {
      toast(isAuth ? 'Preencha o nome do template.' : 'Preencha nome e corpo da mensagem.', 'warning');
      return;
    }
    if (!isAuth && maxBodyVar > 0) {
      if (!bodyVarsSequential) {
        toast('As variáveis do corpo precisam ser {{1}}, {{2}}, {{3}}… em sequência, sem pular número.', 'warning');
        return;
      }
      const ex = form.bodyExamples.slice(0, maxBodyVar).map((s) => (s || '').trim());
      if (ex.length < maxBodyVar || ex.some((s) => !s)) {
        toast(`Preencha um exemplo para cada variável ({{1}}…{{${maxBodyVar}}}) — a Meta rejeita template com variável sem exemplo.`, 'warning');
        return;
      }
    }
    setSaving(true);
    try {
      const bodyExamples = (!isAuth && maxBodyVar > 0)
        ? form.bodyExamples.slice(0, maxBodyVar).map((s) => s.trim())
        : undefined;
      const quickReplies = [form.quickReply1, form.quickReply2, form.quickReply3].map((s) => s.trim()).filter(Boolean);
      const hasUrl = form.ctaUrlText.trim() && form.ctaUrl.trim();
      const hasPhone = form.ctaPhoneText.trim() && form.ctaPhoneNumber.trim();
      const hasButtons = !isAuth && (quickReplies.length > 0 || hasUrl || hasPhone);
      const headerImage = !isAuth && form.headerImage
        ? { base64: await fileToBase64(form.headerImage), mimeType: form.headerImage.type, fileName: form.headerImage.name }
        : undefined;
      await api.post('/api/settings/whatsapp/templates', {
        headerImage,
        name: form.name,
        category: form.category,
        language: form.language,
        body: form.body,
        bodyExamples,
        footer: form.footer,
        codeExpirationMinutes: isAuth ? (parseInt(form.codeExpirationMinutes, 10) || 10) : undefined,
        buttons: hasButtons ? {
          quickReplies: quickReplies.length ? quickReplies : undefined,
          url: hasUrl ? { text: form.ctaUrlText.trim(), url: form.ctaUrl.trim() } : undefined,
          phone: hasPhone ? { text: form.ctaPhoneText.trim(), phoneNumber: form.ctaPhoneNumber.trim() } : undefined,
        } : undefined,
        departmentId: metaDepartmentId || undefined,
      });
      toast('Template enviado para aprovação da Meta!');
      setShowModal(false);
      setForm({ ...META_EMPTY_FORM, bodyExamples: [] });
      load(metaDepartmentId);
    } catch (err: any) {
      toast(err?.response?.data?.error || 'Erro ao enviar template', 'error');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div>
      <div className="flex items-center justify-between mb-4 gap-4">
        <p className="text-sm text-slate-500 max-w-xl">
          Templates precisam ser aprovados pela Meta antes de poder ser usados —
          é o único jeito de mandar mensagem pelo WhatsApp API depois de 24h sem
          resposta do cliente. A aprovação costuma levar de minutos a ~24h.
        </p>
        <Button onClick={() => setShowModal(true)}>
          <Plus size={15} /> Novo template
        </Button>
      </div>

      {isAdmin && departments.length > 0 && (
        <div className="flex items-center gap-2 mb-6 bg-white rounded-xl border border-af-border px-4 py-2.5 max-w-md">
          <Building2 size={14} className="text-slate-400 flex-shrink-0" />
          <label className="text-xs text-slate-500 flex-shrink-0">Número (setor):</label>
          <select
            value={metaDepartmentId}
            onChange={(e) => setMetaDepartmentId(e.target.value)}
            className="flex-1 text-xs border border-af-border rounded-lg px-2 py-1.5 bg-white text-slate-700 focus:outline-none focus:ring-2 focus:ring-af-accent"
          >
            <option value="">Genérico (sem setor específico)</option>
            {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
        </div>
      )}

      {loading && <p className="text-sm text-slate-400">Carregando...</p>}

      {!loading && errorMsg && (
        <div className="p-4 bg-amber-50 border border-amber-200 rounded-xl text-sm text-amber-700">
          {errorMsg}
        </div>
      )}

      {!loading && !errorMsg && (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {(items || []).map((t) => {
            const st = META_STATUS_META[t.status] || { label: t.status, color: 'bg-slate-100 text-slate-500', icon: Clock };
            const StatusIcon = st.icon;
            const body = t.components.find((c) => c.type === 'BODY')?.text || '';
            return (
              <div key={t.name} className="bg-white rounded-xl border border-af-border shadow-sm flex flex-col">
                <div className="p-4 flex-1 cursor-pointer" onClick={() => setViewing(t)} title="Ver o template inteiro">
                  <div className="flex items-start justify-between mb-2 gap-2">
                    <h3 className="text-sm font-semibold text-slate-900 truncate">{t.name}</h3>
                    <span className={`flex items-center gap-1 text-xs px-2 py-0.5 rounded-full font-medium flex-shrink-0 ${st.color}`}>
                      <StatusIcon size={11} /> {st.label}
                    </span>
                  </div>
                  <p className="text-xs text-slate-400 mb-2">{META_CATEGORY_LABEL[t.category] || t.category} · {t.language}</p>
                  <div className="p-3 bg-slate-50 rounded-lg border border-af-border text-xs text-slate-600 whitespace-pre-wrap line-clamp-5 font-mono leading-relaxed">
                    {body}
                  </div>
                  {t.status === 'REJECTED' && t.rejected_reason && (
                    <p className="mt-2 text-xs text-red-500">Motivo: {t.rejected_reason}</p>
                  )}
                </div>
                <div className="px-4 py-2.5 border-t border-af-border flex justify-between">
                  <button
                    onClick={() => setViewing(t)}
                    className="flex items-center gap-1.5 text-xs text-af-accent hover:bg-slate-50 px-2 py-1 rounded-lg transition-colors"
                  >
                    <Eye size={12} /> Ver
                  </button>
                  <button
                    onClick={() => handleDelete(t.name)}
                    disabled={deletingName === t.name}
                    className="flex items-center gap-1.5 text-xs text-red-500 hover:text-red-600 hover:bg-red-50 px-2 py-1 rounded-lg transition-colors disabled:opacity-50"
                  >
                    <Trash2 size={12} /> {deletingName === t.name ? 'Excluindo...' : 'Excluir'}
                  </button>
                </div>
              </div>
            );
          })}
          {(items || []).length === 0 && (
            <div className="col-span-3 text-center py-16 text-slate-400">
              <MessageSquare size={32} className="mx-auto mb-3 opacity-30" />
              <p className="text-sm">Nenhum template enviado para a Meta ainda</p>
            </div>
          )}
        </div>
      )}

      {viewing && (
        <Modal title={viewing.name} onClose={() => setViewing(null)}>
          <div className="space-y-3">
            <div className="flex items-center gap-2 text-xs">
              {(() => {
                const st = META_STATUS_META[viewing.status] || { label: viewing.status, color: 'bg-slate-100 text-slate-500', icon: Clock };
                const StatusIcon = st.icon;
                return <span className={`flex items-center gap-1 px-2 py-0.5 rounded-full font-medium ${st.color}`}><StatusIcon size={11} /> {st.label}</span>;
              })()}
              <span className="text-slate-400">{META_CATEGORY_LABEL[viewing.category] || viewing.category} · {viewing.language}</span>
            </div>
            <MetaTemplatePreview t={viewing} />
            {bodyVarNumbers(viewing.components.find((c) => c.type === 'BODY')?.text || '').length > 0 && (
              <p className="text-xs text-slate-400">O que está em verde é variável: no envio entra o dado do cliente (ex.: o nome).</p>
            )}
            {viewing.status === 'REJECTED' && viewing.rejected_reason && (
              <p className="text-xs text-red-500">Motivo da rejeição: {viewing.rejected_reason}</p>
            )}
          </div>
        </Modal>
      )}

      {showModal && (
        <Modal title="Novo template (Meta)" onClose={() => setShowModal(false)}>
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3">
              <Input label="Nome do template" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Ex: Lembrete de reunião" />
              <div className="flex flex-col gap-1">
                <label className="text-sm font-medium text-slate-700">Categoria</label>
                <select
                  value={form.category}
                  onChange={(e) => setForm({ ...form, category: e.target.value })}
                  className="w-full px-3 py-2 text-sm border border-af-border rounded-lg focus:outline-none focus:ring-2 focus:ring-af-accent"
                >
                  <option value="UTILITY">Utilidade</option>
                  <option value="MARKETING">Marketing</option>
                  <option value="AUTHENTICATION">Autenticação</option>
                </select>
              </div>
            </div>

            {isAuth ? (
              <div className="space-y-3">
                <div className="flex items-start gap-2 p-3 bg-blue-50 border border-blue-200 rounded-lg text-xs text-blue-700">
                  <ShieldCheck size={15} className="flex-shrink-0 mt-0.5" />
                  <span>
                    Templates de <strong>Autenticação</strong> usam uma mensagem de código de verificação
                    gerada automaticamente pela Meta (com recomendação de segurança e botão de
                    "copiar código") — não dá pra escrever o texto aqui.
                  </span>
                </div>
                <div className="w-40">
                  <Input
                    label="Código expira em (minutos)"
                    type="number"
                    min={1}
                    max={90}
                    value={form.codeExpirationMinutes}
                    onChange={(e) => setForm({ ...form, codeExpirationMinutes: e.target.value })}
                  />
                </div>
              </div>
            ) : (
              <>
                <div className="flex flex-col gap-1">
                  <label className="text-sm font-medium text-slate-700">Imagem no topo (opcional)</label>
                  <p className="text-xs text-slate-400 -mt-0.5">JPG ou PNG, até 5 MB. Sai em cima do texto, em todo envio deste template.</p>
                  {form.headerImage ? (
                    <div className="flex items-start gap-3">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={headerPreview || ''} alt="" className="h-24 w-auto rounded-md border border-af-border object-cover" />
                      <button type="button" onClick={() => setForm({ ...form, headerImage: null })} className="text-xs text-red-500 hover:underline">Tirar imagem</button>
                    </div>
                  ) : (
                    <input
                      type="file"
                      accept="image/jpeg,image/png"
                      onChange={(e) => {
                        const f = e.target.files?.[0] || null;
                        if (f && !/^image\/(jpeg|png)$/.test(f.type)) { toast('Use JPG ou PNG.', 'warning'); return; }
                        if (f && f.size > 5 * 1024 * 1024) { toast('A imagem passa de 5 MB.', 'warning'); return; }
                        setForm({ ...form, headerImage: f });
                      }}
                      className="text-xs text-slate-600 file:mr-3 file:px-3 file:py-1.5 file:rounded-lg file:border file:border-af-border file:bg-white file:text-slate-600 hover:file:bg-slate-50"
                    />
                  )}
                </div>

                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between">
                    <label className="text-sm font-medium text-slate-700">Corpo da mensagem</label>
                    <span className="text-xs text-slate-400">Use {'{{1}}'}, {'{{2}}'}… para campos dinâmicos (a Meta usa número, não nome)</span>
                  </div>
                  <textarea
                    value={form.body}
                    onChange={(e) => setForm({ ...form, body: e.target.value })}
                    className="w-full px-3 py-2 text-sm border border-af-border rounded-lg resize-none focus:outline-none focus:ring-2 focus:ring-af-accent font-mono"
                    rows={6}
                    placeholder={'Olá, {{1}}!\n\nSua mensagem aqui...'}
                  />
                </div>

                {maxBodyVar > 0 && (
                  <div className="flex flex-col gap-2 p-3 bg-amber-50 border border-amber-200 rounded-lg">
                    <div>
                      <label className="text-sm font-medium text-slate-700">Exemplo de cada variável</label>
                      <p className="text-xs text-slate-500 mt-0.5">
                        A Meta <strong>exige</strong> um exemplo pra cada {'{{n}}'} — sem isso o template é rejeitado (INVALID_FORMAT).
                        Serve só pra aprovação, o cliente nunca vê esse valor.
                      </p>
                    </div>
                    {!bodyVarsSequential && (
                      <p className="text-xs text-red-500">
                        As variáveis precisam ser {'{{1}}'}, {'{{2}}'}… em sequência, sem pular número.
                      </p>
                    )}
                    {Array.from({ length: maxBodyVar }, (_, i) => (
                      <Input
                        key={i}
                        label={`Exemplo para {{${i + 1}}}`}
                        value={form.bodyExamples[i] || ''}
                        onChange={(e) => {
                          const next = [...form.bodyExamples];
                          next[i] = e.target.value;
                          setForm({ ...form, bodyExamples: next });
                        }}
                        placeholder={i === 0 ? 'Ex: Fabio' : 'Ex: 10/03'}
                      />
                    ))}
                  </div>
                )}

                <Input label="Rodapé (opcional)" value={form.footer} onChange={(e) => setForm({ ...form, footer: e.target.value })} placeholder="Ex: A&F Soluções Financeiras" />

                <div className="flex flex-col gap-2 pt-2 border-t border-af-border">
                  <label className="text-sm font-medium text-slate-700">Botões (opcional)</label>
                  <p className="text-xs text-slate-400 -mt-1">Até 3 de resposta rápida, 1 de link e 1 de telefone — tudo opcional.</p>

                  <div className="grid grid-cols-3 gap-2">
                    {(['quickReply1', 'quickReply2', 'quickReply3'] as const).map((field, i) => (
                      <Input
                        key={field}
                        label={`Resposta rápida ${i + 1}`}
                        value={form[field]}
                        onChange={(e) => setForm({ ...form, [field]: e.target.value })}
                        placeholder="Ex: Quero saber mais"
                        maxLength={25}
                      />
                    ))}
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <Input
                      label="Texto do botão de link"
                      value={form.ctaUrlText}
                      onChange={(e) => setForm({ ...form, ctaUrlText: e.target.value })}
                      placeholder="Ex: Ver proposta"
                      maxLength={25}
                    />
                    <Input
                      label="URL"
                      value={form.ctaUrl}
                      onChange={(e) => setForm({ ...form, ctaUrl: e.target.value })}
                      placeholder="https://... (pode terminar em {{1}} pra sufixo dinâmico)"
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <Input
                      label="Texto do botão de telefone"
                      value={form.ctaPhoneText}
                      onChange={(e) => setForm({ ...form, ctaPhoneText: e.target.value })}
                      placeholder="Ex: Ligar agora"
                      maxLength={25}
                    />
                    <Input
                      label="Número (com DDI)"
                      value={form.ctaPhoneNumber}
                      onChange={(e) => setForm({ ...form, ctaPhoneNumber: e.target.value })}
                      placeholder="Ex: 5561999999999"
                    />
                  </div>
                </div>
              </>
            )}
          </div>

          <div className="flex justify-end gap-2 mt-6 pt-4 border-t border-af-border">
            <Button variant="ghost" onClick={() => setShowModal(false)}>Cancelar</Button>
            <Button onClick={handleSubmit} disabled={saving}>
              <Send size={14} /> {saving ? 'Enviando...' : 'Enviar para aprovação'}
            </Button>
          </div>
        </Modal>
      )}
    </div>
  );
}

export default function TemplatesPage() {
  const me = useAuthStore((s) => s.user);
  const isAdmin = me?.role === 'ADMIN';
  const [departments, setDepartments] = useState<DepartmentOption[]>([]);
  useEffect(() => { api.get('/api/departments').then(({ data }) => setDepartments(data)).catch(() => {}); }, []);
  const departmentName = (id: string | null | undefined) => departments.find((d) => d.id === id)?.name;

  const [tab, setTab] = useState<'local' | 'meta'>('local');
  const [templates, setTemplates] = useState<Template[]>([]);
  const [loadingTemplates, setLoadingTemplates] = useState(true);
  const [search, setSearch] = useState('');

  // Carrega do banco (compartilhado pela conta) — fonte única de verdade.
  //
  // Antes, toda vez que essa tela abria, comparava com o que tinha sobrado
  // no localStorage do navegador (de uma migração única de quando essa tela
  // ainda era só local) e reimportava o que "faltasse" no banco — só que o
  // localStorage nunca sabe quando algo foi excluído DE PROPÓSITO, então um
  // template apagado voltava sozinho no próximo carregamento. Removido: a
  // migração já rodou pra quem usa o CRM (o banco é a fonte real desde
  // então); o localStorage não é mais consultado aqui.
  async function loadTemplates() {
    setLoadingTemplates(true);
    try {
      const { data } = await api.get('/api/message-templates');
      setTemplates(data);
    } catch {
      toast('Erro ao carregar templates', 'error');
    } finally {
      setLoadingTemplates(false);
    }
  }

  useEffect(() => { loadTemplates(); }, []);

  const [filterCategory, setFilterCategory] = useState<Category | 'all'>('all');
  const [showModal, setShowModal] = useState(false);
  const [editingTemplate, setEditingTemplate] = useState<Template | null>(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [previewVars, setPreviewVars] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  const filtered = templates.filter(t => {
    const matchSearch = t.name.toLowerCase().includes(search.toLowerCase()) || t.body.toLowerCase().includes(search.toLowerCase());
    const matchCat = filterCategory === 'all' || t.category === filterCategory;
    return matchSearch && matchCat;
  }).sort((a, b) => a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base', numeric: true }));

  const variables = extractVariables(form.body);

  function openNew() {
    setEditingTemplate(null);
    // Colaborador cria dentro do 1º próprio setor; admin escolhe (ou deixa "compartilhado").
    setForm({ ...EMPTY_FORM, departmentId: isAdmin ? '' : (me?.departmentIds?.[0] || '') });
    setPreviewVars({});
    setShowModal(true);
  }

  function openEdit(t: Template) {
    setEditingTemplate(t);
    const qr = t.quickReplies || [];
    setForm({
      name: t.name, category: t.category, body: t.body, triggerText: t.triggerText || '', triggerActive: !!t.triggerActive, departmentId: t.departmentId || '',
      buttonType: (t.buttonType as '' | 'QUICK_REPLY' | 'URL') || '',
      quickReply1: qr[0] || '', quickReply2: qr[1] || '', quickReply3: qr[2] || '',
      ctaUrlText: t.ctaUrlText || '', ctaUrl: t.ctaUrl || '',
    });
    setPreviewVars(Object.fromEntries(t.variables.map(v => [v, v])));
    setShowModal(true);
  }

  async function handleSave() {
    if (!form.name.trim() || !form.body.trim()) {
      toast('Preencha nome e conteúdo do template.', 'warning');
      return;
    }
    if (form.buttonType === 'QUICK_REPLY' && ![form.quickReply1, form.quickReply2, form.quickReply3].some(s => s.trim())) {
      toast('Informe pelo menos um botão de resposta rápida.', 'warning');
      return;
    }
    if (form.buttonType === 'URL' && (!form.ctaUrlText.trim() || !form.ctaUrl.trim())) {
      toast('Informe o texto e o link do botão.', 'warning');
      return;
    }
    setSaving(true);
    try {
      const { quickReply1, quickReply2, quickReply3, ...rest } = form;
      const payload = {
        ...rest,
        quickReplies: [quickReply1, quickReply2, quickReply3].map(s => s.trim()).filter(Boolean),
        buttonType: form.buttonType || null,
      };
      if (editingTemplate) {
        const { data } = await api.patch(`/api/message-templates/${editingTemplate.id}`, payload);
        setTemplates(prev => prev.map(t => t.id === data.id ? data : t));
        toast('Template atualizado!');
      } else {
        const { data } = await api.post('/api/message-templates', payload);
        setTemplates(prev => [...prev, data]);
        toast('Template criado!');
      }
      setShowModal(false);
    } catch (err: any) {
      toast(err?.response?.data?.error || 'Erro ao salvar template', 'error');
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(id: string) {
    try {
      await api.delete(`/api/message-templates/${id}`);
      setTemplates(prev => prev.filter(t => t.id !== id));
      toast('Template removido.');
    } catch {
      toast('Erro ao excluir template', 'error');
    }
  }

  function handleCopy(body: string) {
    navigator.clipboard?.writeText(body);
    toast('Template copiado!');
  }

  return (
    <div className="flex flex-col h-full">
      <Topbar title="Templates de Mensagem" subtitle="Modelos prontos para envio no WhatsApp" />

      <div className="flex-1 overflow-y-auto p-6">
        {/* Abas: respostas rápidas (local) vs. templates aprovados pela Meta */}
        <div className="flex bg-slate-100 rounded-xl p-1 gap-1 mb-6 max-w-md">
          <button
            onClick={() => setTab('local')}
            className={`flex-1 py-2 rounded-lg text-sm font-medium transition-all ${tab === 'local' ? 'bg-white shadow text-af-accent' : 'text-slate-500'}`}
          >
            Respostas rápidas
          </button>
          <button
            onClick={() => setTab('meta')}
            className={`flex-1 py-2 rounded-lg text-sm font-medium transition-all ${tab === 'meta' ? 'bg-white shadow text-af-accent' : 'text-slate-500'}`}
          >
            WhatsApp (Meta)
          </button>
        </div>

        {tab === 'meta' && <WhatsAppTemplatesTab />}

        {tab === 'local' && <>
        {/* Filters */}
        <div className="flex items-center gap-3 mb-6">
          <div className="relative flex-1 max-w-xs">
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Buscar templates..."
              className="w-full pl-9 pr-4 py-2 text-sm border border-af-border rounded-lg focus:outline-none focus:ring-2 focus:ring-af-accent"
            />
          </div>
          <div className="flex items-center gap-1 flex-wrap">
            <button
              onClick={() => setFilterCategory('all')}
              className={`text-xs px-3 py-1.5 rounded-full font-medium transition-colors ${filterCategory === 'all' ? 'bg-af-accent text-white' : 'bg-af-light text-slate-600 hover:bg-af-border'}`}
            >
              Todos
            </button>
            {(Object.keys(CATEGORY_META) as Category[]).map(cat => (
              <button
                key={cat}
                onClick={() => setFilterCategory(cat)}
                className={`text-xs px-3 py-1.5 rounded-full font-medium transition-colors ${filterCategory === cat ? 'bg-af-accent text-white' : 'bg-af-light text-slate-600 hover:bg-af-border'}`}
              >
                {CATEGORY_META[cat].label}
              </button>
            ))}
          </div>
          <Button className="ml-auto" onClick={openNew}>
            <Plus size={15} /> Novo template
          </Button>
        </div>

        {/* Grid */}
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {filtered.map(t => {
            const cm = CATEGORY_META[t.category] || CATEGORY_META.geral;
            return (
              <div key={t.id} className="bg-white rounded-xl border border-af-border shadow-sm hover:shadow-md transition-shadow flex flex-col">
                <div className="p-4 flex-1">
                  <div className="flex items-start justify-between mb-2">
                    <div className="flex items-center gap-2">
                      <MessageSquare size={15} className="text-af-accent flex-shrink-0" />
                      <h3 className="text-sm font-semibold text-slate-900">{t.name}</h3>
                    </div>
                    <span className={`text-xs px-2 py-0.5 rounded-full font-medium flex-shrink-0 ${cm.color}`}>
                      {cm.label}
                    </span>
                  </div>

                  {t.departmentId && (
                    <span className="mt-2 inline-flex items-center gap-1 text-xs text-slate-500 bg-slate-100 rounded-full px-2 py-0.5">
                      <Building2 size={10} /> {departmentName(t.departmentId) || 'Setor'}
                    </span>
                  )}

                  {t.triggerActive && t.triggerText && (
                    <div className="mt-2 flex items-center gap-1 text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2 py-1">
                      <Zap size={11} className="flex-shrink-0" />
                      <span className="truncate">Gatilho automático ativo</span>
                    </div>
                  )}

                  <div className="mt-3 p-3 bg-slate-50 rounded-lg border border-af-border text-xs text-slate-600 whitespace-pre-wrap line-clamp-5 font-mono leading-relaxed">
                    {t.body}
                  </div>

                  {t.variables.length > 0 && (
                    <div className="mt-3 flex flex-wrap gap-1">
                      {t.variables.map(v => (
                        <span key={v} className="inline-flex items-center gap-1 text-xs bg-blue-50 text-blue-700 px-2 py-0.5 rounded-full">
                          <Tag size={10} /> {v}
                        </span>
                      ))}
                    </div>
                  )}

                  {t.buttonType && (
                    <div className="mt-2 flex flex-wrap gap-1">
                      {t.buttonType === 'QUICK_REPLY'
                        ? (t.quickReplies || []).map((q, i) => (
                            <span key={i} className="inline-flex items-center gap-1 text-xs bg-emerald-50 text-emerald-700 border border-emerald-200 px-2 py-0.5 rounded-full">
                              <MousePointerClick size={10} /> {q}
                            </span>
                          ))
                        : (
                            <span className="inline-flex items-center gap-1 text-xs bg-emerald-50 text-emerald-700 border border-emerald-200 px-2 py-0.5 rounded-full">
                              <MousePointerClick size={10} /> {t.ctaUrlText}
                            </span>
                          )}
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-1 px-4 pb-4 pt-2 border-t border-af-border">
                  <Button size="sm" variant="secondary" className="flex-1" onClick={() => openEdit(t)}>
                    <Edit2 size={13} /> Editar
                  </Button>
                  <button onClick={() => handleCopy(t.body)} className="p-2 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-lg transition-colors" title="Copiar">
                    <Copy size={14} />
                  </button>
                  <button onClick={() => handleDelete(t.id)} className="p-2 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors" title="Excluir">
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
            );
          })}

          {filtered.length === 0 && (
            <div className="col-span-3 text-center py-16 text-slate-400">
              <MessageSquare size={32} className="mx-auto mb-3 opacity-30" />
              <p className="text-sm">Nenhum template encontrado</p>
            </div>
          )}
        </div>

      {/* Modal */}
      {showModal && (
        <Modal title={editingTemplate ? 'Editar template' : 'Novo template'} onClose={() => setShowModal(false)}>
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3">
              <Input label="Nome do template" value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} placeholder="Ex: Boas-vindas inicial" />
              <div className="flex flex-col gap-1">
                <label className="text-sm font-medium text-slate-700">Categoria</label>
                <select
                  value={form.category}
                  onChange={e => setForm({ ...form, category: e.target.value as Category })}
                  className="w-full px-3 py-2 text-sm border border-af-border rounded-lg focus:outline-none focus:ring-2 focus:ring-af-accent"
                >
                  {(Object.keys(CATEGORY_META) as Category[]).map(cat => (
                    <option key={cat} value={cat}>{CATEGORY_META[cat].label}</option>
                  ))}
                </select>
              </div>
            </div>

            <div className="flex flex-col gap-1">
              <label className="text-sm font-medium text-slate-700">Setor</label>
              {isAdmin ? (
                <select
                  value={form.departmentId}
                  onChange={e => setForm({ ...form, departmentId: e.target.value })}
                  className="w-full px-3 py-2 text-sm border border-af-border rounded-lg focus:outline-none focus:ring-2 focus:ring-af-accent"
                >
                  <option value="">Compartilhado (todo mundo vê)</option>
                  {departments.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
                </select>
              ) : (
                <div className="flex items-center gap-2 text-xs text-slate-500 bg-af-light rounded-lg p-2.5">
                  <Building2 size={13} className="flex-shrink-0" />
                  {me?.departmentIds?.[0] ? `Este template fica no seu setor (${departmentName(me.departmentIds[0]) || '...'})` : 'Sem setor definido — fica compartilhado com todo mundo'}
                </div>
              )}
            </div>

            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between">
                <label className="text-sm font-medium text-slate-700">Conteúdo da mensagem</label>
                <span className="text-xs text-slate-400">Use {'{{variavel}}'} para campos dinâmicos</span>
              </div>
              <textarea
                value={form.body}
                onChange={e => setForm({ ...form, body: e.target.value })}
                className="w-full px-3 py-2 text-sm border border-af-border rounded-lg resize-none focus:outline-none focus:ring-2 focus:ring-af-accent font-mono"
                rows={7}
                placeholder={'Olá, {{nome}}!\n\nSua mensagem aqui...'}
              />
            </div>

            {variables.length > 0 && (
              <div className="flex flex-col gap-2">
                <label className="text-sm font-medium text-slate-700">Variáveis detectadas — preencha para preview</label>
                <div className="grid grid-cols-2 gap-2">
                  {variables.map(v => (
                    <Input
                      key={v}
                      label={`{{${v}}}`}
                      value={previewVars[v] || ''}
                      onChange={e => setPreviewVars({ ...previewVars, [v]: e.target.value })}
                      placeholder={`Valor de ${v}`}
                    />
                  ))}
                </div>
              </div>
            )}

            {form.body && (
              <div className="flex flex-col gap-1">
                <label className="text-sm font-medium text-slate-700">Preview</label>
                <div className="p-3 bg-green-50 border border-green-200 rounded-lg text-sm text-slate-700 whitespace-pre-wrap font-mono leading-relaxed">
                  {fillTemplate(form.body, previewVars)}
                </div>
              </div>
            )}

            <div className="flex flex-col gap-2 pt-2 border-t border-af-border">
              <label className="text-sm font-medium text-slate-700">Botão (opcional)</label>
              <p className="text-xs text-slate-400 -mt-1">
                O WhatsApp só deixa UM tipo por vez numa mensagem avulsa: ou até 3 botões de resposta rápida, ou 1 botão de link — nunca os dois juntos.
              </p>
              <select
                value={form.buttonType}
                onChange={e => setForm({ ...form, buttonType: e.target.value as typeof form.buttonType })}
                className="w-full px-3 py-2 text-sm border border-af-border rounded-lg focus:outline-none focus:ring-2 focus:ring-af-accent"
              >
                <option value="">Nenhum</option>
                <option value="QUICK_REPLY">Botões de resposta rápida (até 3)</option>
                <option value="URL">Botão de link</option>
              </select>

              {form.buttonType === 'QUICK_REPLY' && (
                <div className="grid grid-cols-3 gap-2">
                  {(['quickReply1', 'quickReply2', 'quickReply3'] as const).map((field, i) => (
                    <Input
                      key={field}
                      label={`Resposta rápida ${i + 1}`}
                      value={form[field]}
                      onChange={e => setForm({ ...form, [field]: e.target.value })}
                      placeholder="Ex: Quero saber mais"
                      maxLength={20}
                    />
                  ))}
                </div>
              )}

              {form.buttonType === 'URL' && (
                <div className="grid grid-cols-2 gap-2">
                  <Input
                    label="Texto do botão"
                    value={form.ctaUrlText}
                    onChange={e => setForm({ ...form, ctaUrlText: e.target.value })}
                    placeholder="Ex: Ver proposta"
                    maxLength={20}
                  />
                  <Input
                    label="URL"
                    value={form.ctaUrl}
                    onChange={e => setForm({ ...form, ctaUrl: e.target.value })}
                    placeholder="https://..."
                  />
                </div>
              )}
            </div>

            <div className="flex flex-col gap-2 p-3 bg-amber-50 border border-amber-200 rounded-lg">
              <label className="flex items-center gap-2 text-sm font-medium text-amber-800 cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.triggerActive}
                  onChange={e => setForm({ ...form, triggerActive: e.target.checked })}
                  className="rounded"
                />
                <Zap size={14} /> Disparar automaticamente ao receber uma mensagem
              </label>
              <p className="text-xs text-amber-700">
                Quando uma mensagem RECEBIDA no WhatsApp começar com o texto abaixo, este template é enviado sozinho como resposta.
              </p>
              <Input
                value={form.triggerText}
                onChange={e => setForm({ ...form, triggerText: e.target.value })}
                placeholder='Ex: "Olá! Vim pelo site da A&F..."'
                disabled={!form.triggerActive}
              />
            </div>
          </div>

          <div className="flex justify-end gap-2 mt-6 pt-4 border-t border-af-border">
            <Button variant="ghost" onClick={() => setShowModal(false)}>Cancelar</Button>
            <Button onClick={handleSave} disabled={saving}>
              <Send size={14} /> {saving ? 'Salvando...' : editingTemplate ? 'Salvar alterações' : 'Criar template'}
            </Button>
          </div>
        </Modal>
      )}
        </>}
      </div>
    </div>
  );
}
