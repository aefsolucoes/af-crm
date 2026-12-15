'use client';
import { useState, useEffect, useRef } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { LeadDetail, FieldDefinition } from '@/types';
import api from '@/lib/api';
import { Plus, Tag, Check, X, ExternalLink, Pencil } from 'lucide-react';
import { cn, formatCurrency, maskCPF, maskMoney, maskMoneyInput, maskDateBR, isoToBRDate, formatMoneyDisplay, valorParaEdicao } from '@/lib/utils';
import { LeadCreditAnalysis } from './lead-credit-analysis';
import { LeadFhAnalysis } from './lead-fh-analysis';
import { LeadCertidoes } from './lead-certidoes';
import { LeadCertidoesProcesso } from './lead-certidoes-processo';
import { LeadItbi } from './lead-itbi';
import { LeadCustasFh } from './lead-custas-fh';
import { LeadVistoria, LeadVistoriaSantander, LeadVistoriaCreditas, LeadVistoriaItau } from './lead-vistoria';
import { CaixaCardButtons } from './caixa-card-buttons';
import { useLeadAnalyses, FIELDS_FROM_ANALYSES } from '@/components/credit/shared';

interface LeadSidebarProps {
  lead: LeadDetail;
  onRefresh: () => void;
  className?: string;
  /** Mostra apenas os dados mais importantes, com opção de expandir para ver tudo */
  compact?: boolean;
}

const COMPACT_MAIN_KEYS = ['participante_1', 'falando_com', 'telefone_1', 'cpf_1'];

const VINCULO_OPTS = ['CLT', 'Autônomo', 'Empresário', 'Aposentado', 'Servidor Público', 'Profissional Liberal', 'Outro'];
// Estado civil (Fabio 09/12, Yngrid: "faz um campo no card, estado civil, a gente pode inserir ali ou o CRM lê nos documentos"): o que a equipe escolhe aqui
// (estado_civil_N) manda no da ficha no cadastro da CAIXA; vazio, o campo mostra o que a ficha leu dos documentos. Só os estados que a lista da CAIXA tem.
const ESTADO_CIVIL_OPTS = ['Solteiro(a)', 'Casado(a)', 'Divorciado(a)', 'Separado(a)', 'Viúvo(a)'];

/** Campos fixos dos participantes (aba Principal). */
const BUILTIN_MAIN_FIELDS: { key: string; label: string; type?: 'select'; options?: string[] }[] = [
  { key: 'participante_1', label: 'Participante 1' },
  // Nome social (Fabio 07/11): "Participante" fica com o nome de REGISTRO (documento/CPF — bancos, cartório, extensões); a IA e as mensagens chamam pelo nome social.
  { key: 'nome_social_1', label: 'Nome social' },
  // Quem escreve no WhatsApp quando NÃO é o titular (ex.: a esposa que preencheu a proposta): o CRM e a IA cumprimentam por esse nome.
  { key: 'falando_com',   label: 'Quem fala no WhatsApp' },
  { key: 'falando_com_relacao', label: 'Relação com o titular', type: 'select', options: ['Esposa', 'Marido', 'Filho(a)', 'Pai/Mãe', 'Sócio(a)', 'Contador(a)', 'Outro'] },
  { key: 'telefone_1',    label: 'Telefone' },
  { key: 'cpf_1',         label: 'CPF' },
  { key: 'nascimento_1',  label: 'Nascimento', type: undefined },
  // Gênero de cada participante (Fabio 06/11): vai pra ficha da CAIXA, Santander e Credimorar; vazio, o CRM preenche pela proposta do próprio participante ou pelo primeiro nome.
  { key: 'genero_1',      label: 'Gênero', type: 'select', options: ['Feminino', 'Masculino'] },
  { key: 'estado_civil_1', label: 'Estado civil', type: 'select', options: ESTADO_CIVIL_OPTS },
  { key: 'renda_1',       label: 'Renda' },
  { key: 'email_1',       label: 'E-mail' },
  { key: 'vinculo_1',     label: 'Tipo de vínculo', type: 'select', options: VINCULO_OPTS },
  { key: 'participante_2', label: 'Participante 2' },
  { key: 'nome_social_2', label: 'Nome social 2' },
  { key: 'telefone_2',    label: 'Telefone 2' },
  { key: 'cpf_2',         label: 'CPF 2' },
  { key: 'nascimento_2',  label: 'Nascimento 2' },
  { key: 'genero_2',      label: 'Gênero 2', type: 'select', options: ['Feminino', 'Masculino'] },
  { key: 'estado_civil_2', label: 'Estado civil 2', type: 'select', options: ESTADO_CIVIL_OPTS },
  { key: 'renda_2',       label: 'Renda 2' },
  { key: 'email_2',       label: 'E-mail 2' },
  { key: 'vinculo_2',     label: 'Tipo de vínculo 2', type: 'select', options: VINCULO_OPTS },
];
// Campo criado na tela com a MESMA chave de um fixo (Fabio 26/11: o "Gênero" criado em 06/11 ficou com a chave genero_1 e aparecia duas vezes, embaixo de
// "Tipo de vínculo 2"): não repete na aba Principal — é o mesmo valor do fixo.
const BUILTIN_MAIN_KEYS = new Set(BUILTIN_MAIN_FIELDS.map((f) => f.key));

type FieldValue = string | number | null | undefined;

function maskPhone(value: string): string {
  // Número estrangeiro (Fabio 15/12, cliente na Espanha): começando com "+", fica "+DDI número" sem a máscara do Brasil (que cortava em 11 dígitos).
  if (value.trim().startsWith('+')) return '+' + value.replace(/\D/g, '').slice(0, 15);
  const d = value.replace(/\D/g, '').slice(0, 11);
  if (d.length <= 10) return d.replace(/(\d{2})(\d{4})(\d{0,4})/, '($1) $2-$3').replace(/-$/, '');
  return d.replace(/(\d{2})(\d{5})(\d{0,4})/, '($1) $2-$3').replace(/-$/, '');
}

/** Converte string em número suportando formato BR (1.000.000,50) e EN (1000000.50) */
function parseBRNumber(raw: string): number {
  const t = raw.trim();
  // Valor cru do card ("10786.94", gravado pelo leitor de comprovante/cálculos): ponto com 1–2 casas no fim é DECIMAL, não milhar.
  // Sem isso, abrir o campo Renda e só clicar fora salvava 1078694 (Fabio 13/11, Deborah: renda virou R$ 1.078.694). A máscara de digitação
  // só põe ponto em grupos de 3 dígitos, então não colide.
  if (/^-?\d+\.\d{1,2}$/.test(t)) return parseFloat(t);
  const clean = t
    .replace(/\./g, '')   // remove pontos de milhar
    .replace(',', '.');   // vírgula decimal → ponto
  const n = parseFloat(clean);
  return isNaN(n) ? 0 : n;
}

function FieldEditor({
  fieldDef,
  value,
  onSave,
  onCancel,
}: {
  fieldDef: FieldDefinition;
  value: FieldValue;
  onSave: (v: string) => void;
  onCancel: () => void;
}) {
  const [val, setVal] = useState(fieldDef.type === 'NUMBER' ? valorParaEdicao(value) : String(value ?? '')); // número abre com máscara (139.403,95), não cru
  // Evita que o blur (disparado quando o campo some da tela ao confirmar/
  // cancelar pelo teclado) salve de novo ou desfaça o cancelamento.
  const suppressBlurRef = useRef(false);

  if (fieldDef.type === 'SELECT') {
    return (
      <select
        className="text-xs text-slate-800 border border-af-border rounded px-2 py-1 w-full bg-white focus:outline-none focus:border-af-mid"
        value={val}
        onChange={e => { setVal(e.target.value); onSave(e.target.value); }}
        autoFocus
      >
        <option value="">Selecione</option>
        {fieldDef.options.map(opt => (
          <option key={opt} value={opt}>{opt}</option>
        ))}
      </select>
    );
  }

  const inputType =
    fieldDef.type === 'EMAIL' ? 'email' :
    fieldDef.type === 'PHONE' ? 'tel' :
    'text'; // NUMBER/DATE usam text para aceitar máscara BR (1.000.000 / DD/MM/AAAA)

  return (
    <div className="flex items-center gap-1 flex-1">
      <input
        type={inputType}
        inputMode={fieldDef.type === 'NUMBER' ? 'numeric' : undefined}
        placeholder={fieldDef.type === 'NUMBER' ? 'Ex: 250.000' : fieldDef.type === 'DATE' ? 'DD/MM/AAAA' : undefined}
        className="text-xs text-slate-800 border border-af-border rounded px-2 py-1 flex-1 bg-white focus:outline-none focus:border-af-mid min-w-0"
        value={val}
        onChange={e => {
          const v = fieldDef.type === 'PHONE' ? maskPhone(e.target.value)
                  : fieldDef.type === 'NUMBER' ? maskMoneyInput(e.target.value)
                  : fieldDef.type === 'DATE' ? maskDateBR(e.target.value)
                  : e.target.value;
          setVal(v);
        }}
        onKeyDown={e => {
          if (e.key === 'Enter') { suppressBlurRef.current = true; onSave(normalizeForSave(fieldDef.type, val)); }
          if (e.key === 'Escape') { suppressBlurRef.current = true; onCancel(); }
        }}
        // Clicar fora também salva. Enter/Esc já resolveram antes (a trava
        // acima evita salvar de novo, ou desfazer o cancelamento, quando o
        // campo some da tela e dispara blur por conta própria).
        onBlur={() => {
          if (suppressBlurRef.current) { suppressBlurRef.current = false; return; }
          onSave(normalizeForSave(fieldDef.type, val));
        }}
        autoFocus
      />
      <button
        onMouseDown={e => e.preventDefault()}
        onClick={() => onSave(normalizeForSave(fieldDef.type, val))}
        className="text-green-600 hover:text-green-700 flex-shrink-0"
      >
        <Check size={12} />
      </button>
      <button
        onMouseDown={e => e.preventDefault()}
        onClick={onCancel}
        className="text-slate-400 hover:text-slate-600 flex-shrink-0"
      >
        <X size={12} />
      </button>
    </div>
  );
}

/** Normaliza o valor antes de salvar: campos NUMBER são guardados como número puro (sem separador de milhar), evitando ambiguidade na exibição depois */
function normalizeForSave(fieldType: string, val: string): string {
  if (fieldType !== 'NUMBER') return val;
  if (!val.trim()) return '';
  return String(parseBRNumber(val));
}

function DisplayValue({ fieldDef, value }: { fieldDef: FieldDefinition; value: FieldValue }) {
  if (value == null || value === '') {
    return <span className="text-slate-300 text-xs">...</span>;
  }
  if (fieldDef.type === 'LINK') {
    return (
      <a
        href={String(value)}
        target="_blank"
        rel="noopener noreferrer"
        className="text-xs text-af-mid hover:underline flex items-center gap-1"
        onClick={e => e.stopPropagation()}
      >
        Abrir <ExternalLink size={10} />
      </a>
    );
  }
  if (fieldDef.type === 'NUMBER') {
    const formatted = formatMoneyDisplay(String(value));
    return <span className="text-xs font-medium text-slate-800">{formatted || String(value)}</span>;
  }
  if (fieldDef.type === 'DATE') {
    return <span className="text-xs font-medium text-slate-800">{isoToBRDate(String(value))}</span>;
  }
  return <span className="text-xs font-medium text-slate-800 text-right whitespace-normal break-words">{String(value)}</span>;
}

export function LeadSidebar({ lead, onRefresh, className, compact = false }: LeadSidebarProps) {
  const [activeTab, setActiveTab] = useState('Principal');
  const [expanded, setExpanded] = useState(!compact);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editingValue, setEditingValue] = useState(false);
  const [valueInput, setValueInput] = useState(String(lead.value ?? 0));
  // Evita que o blur (disparado quando o campo some da tela ao confirmar/
  // cancelar pelo teclado) salve de novo ou desfaça o cancelamento — só um
  // campo built-in é editado por vez, então um único ref serve para os dois.
  const suppressBlurRef = useRef(false);
  const [customValues, setCustomValues] = useState<Record<string, FieldValue>>(
    (lead.customFields as Record<string, FieldValue>) || {}
  );
  const [showAddField, setShowAddField] = useState(false);
  const [showAddTab, setShowAddTab] = useState(false);
  const [newTabName, setNewTabName] = useState('');
  const [newField, setNewField] = useState({ name: '', type: 'TEXT', options: '' });
  const [editingField, setEditingField] = useState<FieldDefinition | null>(null);
  const [editField, setEditField] = useState({ name: '', type: 'TEXT', options: '' });
  const [saving, setSaving] = useState(false);
  const [tags, setTags] = useState<string[]>(lead.tags);
  const [tagInput, setTagInput] = useState('');

  const queryClient = useQueryClient();

  // Estado civil que a ficha de cadastro leu dos documentos (certidão de casamento/nascimento) — aparece no campo vazio "Estado civil".
  const estadoCivilDaFicha = (key: string): string => {
    const n = Number(/^estado_civil_(\d)$/.exec(key)?.[1]);
    const ps = (lead.customFields as Record<string, any> | null)?._fichaCadastral?.participantes;
    const p = n && Array.isArray(ps) ? ps.find((x: any) => Number(x?.ordem) === n) : null;
    const v = String(p?.estadoCivil || '').trim();
    return v ? v.charAt(0).toUpperCase() + v.slice(1).toLowerCase() : '';
  };

  // ── Sincroniza estado local quando os dados do servidor chegam (refetch) ──
  const prevCustomFieldsRef = useRef(JSON.stringify(lead.customFields));
  useEffect(() => {
    const newStr = JSON.stringify(lead.customFields);
    if (prevCustomFieldsRef.current !== newStr && !editingKey) {
      prevCustomFieldsRef.current = newStr;
      setCustomValues((lead.customFields as Record<string, FieldValue>) || {});
    }
  });

  const saveTags = async (newTags: string[]) => {
    setTags(newTags);
    await api.put(`/api/leads/${lead.id}`, { tags: newTags });
    onRefresh();
  };

  const { data: fieldDefs = [] } = useQuery<FieldDefinition[]>({
    queryKey: ['fieldDefinitions'],
    queryFn: async () => {
      const { data } = await api.get('/api/fields');
      return data;
    },
  });

  // preserva a ordem de criação vinda da API
  const allTabs = ['Principal', ...fieldDefs
    .filter(f => f.tab !== 'Principal')
    .reduce<string[]>((acc, f) => { if (!acc.includes(f.tab)) acc.push(f.tab); return acc; }, [])];
  // Cliente com análise de crédito: a carta de aprovação (bloco acima dos campos) já mostra instituição, taxa, parcelas e nº da proposta —
  // esses campos soltos não aparecem de novo (o dado continua guardado; cliente sem análise segue com os campos).
  const { data: creditAnalyses } = useLeadAnalyses(lead.id);
  const hideDuplicated = activeTab === 'Financiamento' && !!creditAnalyses && creditAnalyses.history.length > 0;
  // Home Equity não tem entrada (Fabio 28/10: "o card de Home Equity não deve ter o campo Entrada, porque não tem") — só Financiamento usa.
  const semEntrada = /home equity/i.test(lead.pipeline?.department?.name || '');
  const fieldsForTab = fieldDefs.filter(f => f.tab === activeTab && !(activeTab === 'Principal' && BUILTIN_MAIN_KEYS.has(f.key)) && !(hideDuplicated && FIELDS_FROM_ANALYSES.includes(f.key)) && !(semEntrada && f.key === 'valor_entrada')).sort((a, b) => a.order - b.order);

  const saveFieldValue = async (key: string, value: string) => {
    setSaving(true);
    const baseValues = { ...customValues, [key]: value };

    // ── Cálculo triangular: imóvel = crédito + entrada ──
    // Quaisquer dois campos preenchidos calculam o terceiro automaticamente
    let newValues = baseValues;
    if (key === 'valor_imovel' || key === 'valor_credito' || key === 'valor_entrada') {
      const imovel  = parseBRNumber(String(key === 'valor_imovel'  ? value : (customValues.valor_imovel  ?? '0')));
      const credito = parseBRNumber(String(key === 'valor_credito' ? value : (customValues.valor_credito ?? '0')));
      const entrada = parseBRNumber(String(key === 'valor_entrada' ? value : (customValues.valor_entrada ?? '0')));

      if (key === 'valor_imovel') {
        if (credito > 0) {
          newValues = { ...baseValues, valor_entrada: String(Math.max(0, imovel - credito)) };
        } else if (entrada > 0) {
          newValues = { ...baseValues, valor_credito: String(Math.max(0, imovel - entrada)) };
        }
      } else if (key === 'valor_credito') {
        if (imovel > 0) {
          newValues = { ...baseValues, valor_entrada: String(Math.max(0, imovel - credito)) };
        } else if (entrada > 0) {
          newValues = { ...baseValues, valor_imovel: String(entrada + credito) };
        }
      } else if (key === 'valor_entrada') {
        if (credito > 0) {
          newValues = { ...baseValues, valor_imovel: String(entrada + credito) };
        } else if (imovel > 0) {
          newValues = { ...baseValues, valor_credito: String(Math.max(0, imovel - entrada)) };
        }
      }
    }

    setCustomValues(newValues);
    setEditingKey(null);
    try {
      // Só o que mudou (Fabio 18/11, Lorena): mandar o card inteiro, copiado de quando abriu, passava por cima do que o CRM gravou no meio tempo.
      const mudou = Object.fromEntries(Object.entries(newValues).filter(([k, v]) => k === key || v !== customValues[k]));
      await api.patch(`/api/leads/${lead.id}/custom-fields`, { customFields: mudou });

      // Sincroniza: valor do crédito → valor da venda
      if (key === 'valor_credito') {
        const numeric = parseBRNumber(value);
        await api.put(`/api/leads/${lead.id}`, { value: numeric });
        setValueInput(String(numeric));
      }

      // Sincroniza nome do lead quando participante_1 ou participante_2 muda — pelo NOME SOCIAL quando houver (é o nome que aparece na Inbox e nas mensagens)
      if (['participante_1', 'participante_2', 'nome_social_1', 'nome_social_2'].includes(key)) {
        const v = (k: string) => String(key === k ? value : (customValues[k] ?? '')).trim();
        const p1 = v('nome_social_1') || v('participante_1');
        const p2 = v('nome_social_2') || v('participante_2');
        const newName = p2 ? `${p1} / ${p2}` : p1;
        if (newName) {
          await api.put(`/api/leads/${lead.id}`, { name: newName });
        }
      }

      onRefresh(); // sempre atualiza o lead após qualquer edição
    } finally {
      setSaving(false);
    }
  };

  // Salva "Valor da venda" (lead.value + customFields.valor_credito juntos) —
  // usado pelo Enter, pelo check verde e ao clicar fora (onBlur).
  const saveValueField = async () => {
    const numeric = parseBRNumber(valueInput);
    const newCF = { ...customValues, valor_credito: String(numeric) };
    setCustomValues(newCF);
    setEditingValue(false);
    await Promise.all([
      api.put(`/api/leads/${lead.id}`, { value: numeric }),
      api.patch(`/api/leads/${lead.id}/custom-fields`, { customFields: { valor_credito: String(numeric) } }),
    ]);
    onRefresh();
  };

  const addFieldMutation = useMutation({
    mutationFn: async () => {
      if (!newField.name.trim()) return;
      await api.post('/api/fields', {
        name: newField.name.trim(),
        type: newField.type,
        tab: activeTab,
        options: newField.type === 'SELECT' ? newField.options.split(',').map(o => o.trim()).filter(Boolean) : [],
        order: fieldsForTab.length,
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['fieldDefinitions'] });
      setShowAddField(false);
      setNewField({ name: '', type: 'TEXT', options: '' });
    },
  });

  const editFieldMutation = useMutation({
    mutationFn: async () => {
      if (!editingField || !editField.name.trim()) return;
      await api.put(`/api/fields/${editingField.id}`, {
        name: editField.name.trim(),
        type: editField.type,
        tab: editingField.tab,
        options: editField.type === 'SELECT' ? editField.options.split(',').map(o => o.trim()).filter(Boolean) : [],
        order: editingField.order,
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['fieldDefinitions'] });
      setEditingField(null);
    },
  });

  const addTab = () => {
    if (!newTabName.trim()) return;
    // tabs are created implicitly when a field is added to them
    setActiveTab(newTabName.trim());
    setShowAddTab(false);
    setNewTabName('');
    setShowAddField(true);
  };

  return (
    <aside className={cn('w-80 flex-shrink-0 border-r border-af-border bg-white overflow-y-auto flex flex-col', className)}>
      {/* Tab bar */}
      {expanded && (
        <div className="flex border-b border-af-border overflow-x-auto scrollbar-none flex-shrink-0">
          {allTabs.map(tab => (
            <button
              key={tab}
              onClick={() => { setActiveTab(tab); setShowAddField(false); }}
              className={`px-3 py-2.5 text-xs font-medium whitespace-nowrap flex-shrink-0 border-b-2 transition-colors ${
                activeTab === tab
                  ? 'border-af-mid text-af-mid'
                  : 'border-transparent text-slate-500 hover:text-slate-700'
              }`}
            >
              {tab}
            </button>
          ))}
          {showAddTab ? (
            <div className="flex items-center gap-1 px-2 py-1">
              <input
                autoFocus
                placeholder="Nome da aba"
                className="text-xs border border-af-border rounded px-2 py-0.5 w-24 focus:outline-none"
                value={newTabName}
                onChange={e => setNewTabName(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') addTab(); if (e.key === 'Escape') setShowAddTab(false); }}
              />
              <button onClick={addTab} className="text-green-600"><Check size={12} /></button>
              <button onClick={() => setShowAddTab(false)} className="text-slate-400"><X size={12} /></button>
            </div>
          ) : (
            <button
              onClick={() => setShowAddTab(true)}
              className="px-2 py-2.5 text-slate-400 hover:text-af-mid flex-shrink-0 transition-colors"
              title="Nova aba"
            >
              <Plus size={13} />
            </button>
          )}
        </div>
      )}
      {!expanded && (
        <div className="px-4 py-2.5 border-b border-af-border flex-shrink-0">
          <p className="text-xs font-semibold text-slate-400 uppercase tracking-wider">Dados principais</p>
        </div>
      )}

      {/* Fields list */}
      <div className="flex-1 overflow-y-auto">
        <div className="px-4 py-2 space-y-0">
          {/* Built-in fields only on Principal tab */}
          {activeTab === 'Principal' && (
            <>
              <div className="flex items-center justify-between py-2 border-b border-slate-100 gap-2">
                <span className="text-xs text-slate-500 flex-shrink-0 w-36 leading-tight">Usuário responsável</span>
                <div className="flex items-center gap-1 flex-1 justify-end min-w-0">
                  <span className="text-xs font-medium text-slate-800 text-right block whitespace-normal break-words">{lead.user.name}</span>
                </div>
              </div>
              <div className="flex items-center justify-between py-2 border-b border-slate-100 gap-2">
                <span className="text-xs text-slate-500 flex-shrink-0 w-36 leading-tight">Valor da venda</span>
                {editingValue ? (
                  <div className="flex items-center gap-1 flex-1">
                    <input
                      type="text"
                      inputMode="numeric"
                      placeholder="Ex: 250000"
                      className="text-xs text-slate-800 border border-af-border rounded px-2 py-1 flex-1 bg-white focus:outline-none focus:border-af-mid min-w-0"
                      value={valueInput}
                      onChange={e => setValueInput(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter') { suppressBlurRef.current = true; saveValueField(); }
                        if (e.key === 'Escape') { suppressBlurRef.current = true; setEditingValue(false); }
                      }}
                      onBlur={() => {
                        if (suppressBlurRef.current) { suppressBlurRef.current = false; return; }
                        saveValueField();
                      }}
                      autoFocus
                    />
                    <button onMouseDown={e => e.preventDefault()} onClick={saveValueField} className="text-green-600 hover:text-green-700 flex-shrink-0">
                      <Check size={12} />
                    </button>
                    <button onMouseDown={e => e.preventDefault()} onClick={() => setEditingValue(false)} className="text-slate-400 hover:text-slate-600 flex-shrink-0">
                      <X size={12} />
                    </button>
                  </div>
                ) : (
                  <div className="flex items-center gap-1 flex-1 justify-end min-w-0">
                    <button
                      onClick={() => { setValueInput(String(lead.value ?? '')); setEditingValue(true); }}
                      className="text-xs font-medium text-slate-800 hover:text-af-mid transition-colors text-right whitespace-normal break-words"
                    >
                      {lead.value ? formatCurrency(lead.value) : <span className="text-slate-300">...</span>}
                    </button>
                  </div>
                )}
              </div>
            </>
          )}

          {/* ── Campos built-in de Participantes (aba Principal) ── */}
          {activeTab === 'Principal' && (() => {
            const builtinFields = BUILTIN_MAIN_FIELDS;

            const visibleFields = expanded
              ? builtinFields
              : builtinFields.filter(f => COMPACT_MAIN_KEYS.includes(f.key));

            return visibleFields.map(({ key, label, type, options }) => (
              <div key={key} className="group flex items-center justify-between py-2 border-b border-slate-100 gap-2">
                <span className="text-xs text-slate-500 flex-shrink-0 w-36 leading-tight flex items-center gap-1.5">
                  {label}
                </span>
                <div className="flex items-center gap-1 flex-1 justify-end min-w-0">
                  {editingKey === key ? (
                    type === 'select' ? (
                      <select
                        autoFocus
                        className="text-xs text-slate-800 border border-af-border rounded px-2 py-1 w-full bg-white focus:outline-none focus:border-af-mid"
                        value={String(customValues[key] ?? '')}
                        onChange={e => saveFieldValue(key, e.target.value)}
                      >
                        <option value="">Selecione</option>
                        {options?.map(o => <option key={o} value={o}>{o}</option>)}
                      </select>
                    ) : (
                      <div className="flex items-center gap-1 flex-1">
                        <input
                          autoFocus
                          type={key.includes('email') ? 'email' : 'text'}
                          inputMode={key.includes('renda') ? 'numeric' : undefined}
                          placeholder={key.includes('nascimento') ? 'DD/MM/AAAA' : undefined}
                          className="text-xs text-slate-800 border border-af-border rounded px-2 py-1 flex-1 bg-white focus:outline-none focus:border-af-mid min-w-0"
                          value={key.includes('nascimento') ? isoToBRDate(String(customValues[key] ?? '')) : String(customValues[key] ?? '')}
                          onChange={e => {
                            const v = (key === 'telefone_1' || key === 'telefone_2')
                              ? maskPhone(e.target.value)
                              : (key === 'cpf_1' || key === 'cpf_2')
                              ? maskCPF(e.target.value)
                              : (key === 'renda_1' || key === 'renda_2')
                              ? maskMoneyInput(e.target.value)
                              : key.includes('nascimento')
                              ? maskDateBR(e.target.value)
                              : e.target.value;
                            setCustomValues(prev => ({ ...prev, [key]: v }));
                          }}
                          onKeyDown={e => {
                            if (e.key === 'Enter') { suppressBlurRef.current = true; saveFieldValue(key, normalizeForSave(key.includes('renda') ? 'NUMBER' : 'TEXT', String(customValues[key] ?? ''))); }
                            if (e.key === 'Escape') { suppressBlurRef.current = true; setEditingKey(null); }
                          }}
                          onBlur={() => {
                            if (suppressBlurRef.current) { suppressBlurRef.current = false; return; }
                            saveFieldValue(key, normalizeForSave(key.includes('renda') ? 'NUMBER' : 'TEXT', String(customValues[key] ?? '')));
                          }}
                        />
                        <button onMouseDown={e => e.preventDefault()} onClick={() => saveFieldValue(key, normalizeForSave(key.includes('renda') ? 'NUMBER' : 'TEXT', String(customValues[key] ?? '')))} className="text-green-600 hover:text-green-700 flex-shrink-0"><Check size={12} /></button>
                        <button onMouseDown={e => e.preventDefault()} onClick={() => setEditingKey(null)} className="text-slate-400 hover:text-slate-600 flex-shrink-0"><X size={12} /></button>
                      </div>
                    )
                  ) : (
                    <button onClick={() => setEditingKey(key)} className="flex-1 text-right hover:text-af-mid transition-colors min-w-0">
                      {customValues[key]
                        ? <span className="text-xs font-medium text-slate-800 text-right block whitespace-normal break-words">
                            {(key === 'renda_1' || key === 'renda_2')
                              ? formatMoneyDisplay(String(customValues[key]))
                              : (key === 'cpf_1' || key === 'cpf_2')
                              ? maskCPF(String(customValues[key]))
                              : key.includes('nascimento')
                              ? isoToBRDate(String(customValues[key]))
                              : String(customValues[key])}
                          </span>
                        : estadoCivilDaFicha(key)
                        ? <span className="text-xs text-slate-600 text-right block" title="Lido dos documentos pela ficha de cadastro — escolha aqui pra trocar">
                            {estadoCivilDaFicha(key)} <span className="text-[10px] text-slate-400">(documentos)</span>
                          </span>
                        : <span className="text-slate-300 text-xs">...</span>}
                    </button>
                  )}
                </div>
              </div>
            ));
          })()}

          {/* Análises de crédito dos bancos (extensões) — só na aba Financiamento */}
          {/* Financiamento Habitacional tem os seus bancos (Credimorar + nosso Inter); o bloco do Home Equity mostrava Santander/Creditas/Inter com "—" (Fabio 29/10, Jaime). */}
          {/* CAIXA (Fabio 03/11: "OS BOTÕES DEVEM FICAR DENTRO DA ABA DE FINANCIAMENTO, ONDE FICA A PARTE DA CAIXA") — cadastro e Avaliação de Risco pela extensão; some sem nada da CAIXA */}
          {expanded && activeTab === 'Financiamento' && <CaixaCardButtons leadId={lead.id} onDone={onRefresh} />}
          {expanded && activeTab === 'Financiamento' && (/habitacional/i.test(lead.pipeline?.department?.name || '') ? <LeadFhAnalysis leadId={lead.id} /> : <LeadCreditAnalysis leadId={lead.id} onChanged={onRefresh} />)}
          {expanded && activeTab === 'Financiamento' && <LeadCertidoes leadId={lead.id} />}
          {expanded && activeTab === 'Financiamento' && <LeadCertidoesProcesso leadId={lead.id} />}
          {expanded && activeTab === 'Financiamento' && <LeadItbi leadId={lead.id} />}
          {expanded && activeTab === 'Financiamento' && /habitacional/i.test(lead.pipeline?.department?.name || '') && <LeadCustasFh leadId={lead.id} />}
          {expanded && activeTab === 'Financiamento' && <LeadVistoria leadId={lead.id} proposta={customValues.num_proposta} instituicao={customValues.instituicao} bancoEscolhido={(lead as any).customFields?._optouCaixa?.banco || (lead as any).customFields?._fhChosen?.bank} solicitadaEm={(lead as any).customFields?._vistoriaRequestedAt} />}
          {expanded && activeTab === 'Financiamento' && <LeadVistoriaSantander leadId={lead.id} />}
          {expanded && activeTab === 'Financiamento' && <LeadVistoriaCreditas leadId={lead.id} />}
          {expanded && activeTab === 'Financiamento' && <LeadVistoriaItau leadId={lead.id} />}

          {/* Custom fields for this tab (ocultos no modo compacto) */}
          {expanded && fieldsForTab.map(field => (
            <div
              key={field.id}
              className="group flex flex-col py-2 border-b border-slate-100 gap-2"
            >
              {editingField?.id === field.id ? (
                <div className="space-y-2">
                  <input
                    autoFocus
                    placeholder="Nome do campo"
                    className="w-full text-xs border border-af-border rounded px-2 py-1.5 focus:outline-none focus:border-af-mid"
                    value={editField.name}
                    onChange={e => setEditField(p => ({ ...p, name: e.target.value }))}
                  />
                  <select
                    className="w-full text-xs border border-af-border rounded px-2 py-1.5 bg-white focus:outline-none"
                    value={editField.type}
                    onChange={e => setEditField(p => ({ ...p, type: e.target.value }))}
                  >
                    <option value="TEXT">Texto</option>
                    <option value="NUMBER">Número</option>
                    <option value="DATE">Data</option>
                    <option value="SELECT">Seleção (dropdown)</option>
                    <option value="EMAIL">E-mail</option>
                    <option value="PHONE">Telefone</option>
                    <option value="LINK">Link</option>
                  </select>
                  {editField.type === 'SELECT' && (
                    <input
                      placeholder="Opções separadas por vírgula"
                      className="w-full text-xs border border-af-border rounded px-2 py-1.5 focus:outline-none focus:border-af-mid"
                      value={editField.options}
                      onChange={e => setEditField(p => ({ ...p, options: e.target.value }))}
                    />
                  )}
                  <div className="flex gap-2">
                    <button
                      onClick={() => editFieldMutation.mutate()}
                      disabled={!editField.name.trim() || editFieldMutation.isPending}
                      className="flex-1 text-xs bg-af-mid text-white rounded py-1.5 hover:bg-af-dark disabled:opacity-50 transition-colors"
                    >
                      {editFieldMutation.isPending ? 'Salvando...' : 'Salvar campo'}
                    </button>
                    <button
                      onClick={() => setEditingField(null)}
                      className="text-xs text-slate-500 hover:text-slate-700 px-3 border border-af-border rounded"
                    >
                      Cancelar
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-slate-500 flex-shrink-0 w-36 leading-tight">{field.name}</span>
                  <div className="flex items-center gap-1 flex-1 justify-end min-w-0">
                    {editingKey === field.key ? (
                      <FieldEditor
                        fieldDef={field}
                        value={customValues[field.key]}
                        onSave={(v) => saveFieldValue(field.key, v)}
                        onCancel={() => setEditingKey(null)}
                      />
                    ) : (
                      <>
                        <button
                          onClick={() => setEditingKey(field.key)}
                          className="flex-1 text-right hover:text-af-mid transition-colors min-w-0"
                        >
                          <DisplayValue fieldDef={field} value={customValues[field.key]} />
                        </button>
                        {/* Link (ex.: "Pasta no Drive"): o "Abrir" abre o link, então o lápis é o jeito de TROCAR (Fabio 29/10: "precisa ter a opção de trocar link"). */}
                        {field.type === 'LINK' && customValues[field.key] ? (
                          <button onClick={() => setEditingKey(field.key)} className="text-slate-400 hover:text-af-mid flex-shrink-0" title="Trocar o link">
                            <Pencil size={11} />
                          </button>
                        ) : null}
                        <button
                          onClick={() => {
                            setEditingField(field);
                            setEditField({ name: field.name, type: field.type, options: (field.options || []).join(', ') });
                          }}
                          className="opacity-0 group-hover:opacity-100 text-slate-400 hover:text-af-mid flex-shrink-0 transition-opacity ml-1"
                          title="Editar campo"
                        >
                          <Pencil size={10} />
                        </button>
                      </>
                    )}
                  </div>
                </div>
              )}
            </div>
          ))}

          {expanded && fieldsForTab.length === 0 && !showAddField && (
            <p className="text-xs text-slate-400 py-4 text-center">Nenhum campo nesta aba</p>
          )}

          {/* Add field form */}
          {expanded && (showAddField ? (
            <div className="py-3 space-y-2">
              <input
                autoFocus
                placeholder="Nome do campo"
                className="w-full text-xs border border-af-border rounded px-2 py-1.5 focus:outline-none focus:border-af-mid"
                value={newField.name}
                onChange={e => setNewField(p => ({ ...p, name: e.target.value }))}
                onKeyDown={e => { if (e.key === 'Escape') setShowAddField(false); }}
              />
              <select
                className="w-full text-xs border border-af-border rounded px-2 py-1.5 bg-white focus:outline-none"
                value={newField.type}
                onChange={e => setNewField(p => ({ ...p, type: e.target.value }))}
              >
                <option value="TEXT">Texto</option>
                <option value="NUMBER">Número</option>
                <option value="DATE">Data</option>
                <option value="SELECT">Seleção (dropdown)</option>
                <option value="EMAIL">E-mail</option>
                <option value="PHONE">Telefone</option>
                <option value="LINK">Link</option>
              </select>
              {newField.type === 'SELECT' && (
                <input
                  placeholder="Opções separadas por vírgula"
                  className="w-full text-xs border border-af-border rounded px-2 py-1.5 focus:outline-none focus:border-af-mid"
                  value={newField.options}
                  onChange={e => setNewField(p => ({ ...p, options: e.target.value }))}
                />
              )}
              <div className="flex gap-2">
                <button
                  onClick={() => addFieldMutation.mutate()}
                  disabled={!newField.name.trim() || addFieldMutation.isPending}
                  className="flex-1 text-xs bg-af-mid text-white rounded py-1.5 hover:bg-af-dark disabled:opacity-50 transition-colors"
                >
                  {addFieldMutation.isPending ? 'Salvando...' : 'Adicionar'}
                </button>
                <button
                  onClick={() => { setShowAddField(false); setNewField({ name: '', type: 'TEXT', options: '' }); }}
                  className="text-xs text-slate-500 hover:text-slate-700 px-3 border border-af-border rounded"
                >
                  Cancelar
                </button>
              </div>
            </div>
          ) : (
            <button
              onClick={() => setShowAddField(true)}
              className="flex items-center gap-1 text-xs text-af-mid hover:text-af-dark py-3 transition-colors"
            >
              <Plus size={12} />
              Adicionar campo
            </button>
          ))}

          {/* Alternar entre visão compacta e completa */}
          {compact && (
            <button
              onClick={() => setExpanded(e => !e)}
              className="w-full text-xs font-medium text-af-mid hover:text-af-dark py-3 border-t border-slate-100 mt-1 transition-colors"
            >
              {expanded ? 'Mostrar apenas dados principais' : 'Mostrar todos os dados →'}
            </button>
          )}
        </div>
      </div>

      {/* Tags */}
      <div className="px-4 py-3 border-t border-af-border flex-shrink-0">
        <div className="flex items-center gap-1.5 mb-2">
          <Tag size={11} className="text-slate-400" />
          <span className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Tags</span>
        </div>
        <div className="flex flex-wrap gap-1 mb-2">
          {tags.map(tag => (
            <span
              key={tag}
              className="group flex items-center gap-1 text-xs bg-af-light text-af-mid px-2 py-0.5 rounded-full cursor-pointer hover:bg-red-50 hover:text-red-500 transition-colors"
              onClick={() => saveTags(tags.filter(t => t !== tag))}
              title="Clique para remover"
            >
              {tag}
              <X size={9} className="opacity-0 group-hover:opacity-100" />
            </span>
          ))}
          {tags.length === 0 && <span className="text-xs text-slate-300">Nenhuma tag</span>}
        </div>
        {/* Add tag input */}
        <div className="flex items-center gap-1">
          <input
            value={tagInput}
            onChange={e => setTagInput(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') {
                const t = tagInput.trim();
                if (t && !tags.includes(t)) { saveTags([...tags, t]); setTagInput(''); }
              }
              if (e.key === 'Escape') setTagInput('');
            }}
            placeholder="+ Adicionar tag"
            className="flex-1 text-xs border border-dashed border-af-border rounded px-2 py-1 focus:outline-none focus:border-af-mid bg-transparent placeholder:text-slate-400"
          />
          {tagInput.trim() && (
            <button
              onClick={() => {
                const t = tagInput.trim();
                if (t && !tags.includes(t)) { saveTags([...tags, t]); setTagInput(''); }
              }}
              className="text-af-mid hover:text-af-dark"
            >
              <Plus size={14} />
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
