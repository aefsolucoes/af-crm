'use client';
// Ferramenta "Juntar e compactar PDF" (Fabio 28/12). Usada na página /juntar-pdf, no e-mail (junta os anexos num PDF só) e nos documentos
// do card (pega da pasta do cliente no Drive e salva o resultado lá). O trabalho pesado é feito no navegador — ver lib/pdf-tools.ts.
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Download, FileText, FolderOpen, Image as ImageIcon, Loader2, Paperclip, Save, ShieldAlert, Upload, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { toast } from '@/components/ui/toast';
import api from '@/lib/api';
import {
  ArquivoEntrada, NIVEIS, NivelCompactacao, ResultadoPdf, blobParaBase64, contarPaginas, ehPdf, juntarECompactar, suportado, tamanhoTexto, temAssinaturaDigital,
} from '@/lib/pdf-tools';

interface Item extends ArquivoEntrada { id: string; paginas?: number; assinado?: boolean }
interface DriveFile { id: string; name: string; mimeType: string; path: string; size: number }

const LIMITES = [
  { v: '', r: 'Sem limite' },
  { v: '2', r: 'Até 2 MB' },
  { v: '5', r: 'Até 5 MB' },
  { v: '10', r: 'Até 10 MB' },
  { v: '15', r: 'Até 15 MB (e-mail)' },
];

let seq = 0;
const novoId = () => `f${Date.now().toString(36)}${(seq++).toString(36)}`;
const semExtensao = (n: string) => n.replace(/\.[a-z0-9]{2,5}$/i, '');
const nomeSeguro = (n: string) => (n.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim() || 'DOCUMENTOS').slice(0, 120);

export interface PdfToolProps {
  /** Card do cliente: libera "Da pasta do cliente" e "Salvar na pasta do cliente". */
  leadId?: string | null;
  leadName?: string | null;
  /** Arquivos que já entram na lista (ex.: anexos do e-mail). */
  inicial?: ArquivoEntrada[];
  /** E-mail: "Usar como anexo" troca os anexos pelo PDF juntado. */
  aoUsar?: (r: { nome: string; blob: Blob; refs: unknown[] }) => void;
  rotuloUsar?: string;
}

export function PdfTool({ leadId, leadName, inicial, aoUsar, rotuloUsar = 'Usar como anexo' }: PdfToolProps) {
  const [itens, setItens] = useState<Item[]>([]);
  const [nivel, setNivel] = useState<NivelCompactacao>('media');
  const [limite, setLimite] = useState('');
  const [nome, setNome] = useState(() => nomeSeguro(`DOCUMENTOS${leadName ? ` - ${leadName}` : ''}`));
  const [rodando, setRodando] = useState(false);
  const [progresso, setProgresso] = useState('');
  const [resultado, setResultado] = useState<ResultadoPdf | null>(null);
  const [salvando, setSalvando] = useState(false);
  const [arrastando, setArrastando] = useState(false);
  const [drive, setDrive] = useState<{ files: DriveFile[]; carregando: boolean } | null>(null);
  const [driveSel, setDriveSel] = useState<string[]>([]);
  const [baixandoDrive, setBaixandoDrive] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const urlResultado = useMemo(() => (resultado ? URL.createObjectURL(resultado.blob) : null), [resultado]);
  useEffect(() => () => { if (urlResultado) URL.revokeObjectURL(urlResultado); }, [urlResultado]);

  async function adicionar(lista: ArquivoEntrada[]) {
    const fora = lista.filter((a) => !suportado({ nome: a.nome, tipo: a.tipo }));
    if (fora.length) toast(`${fora.length === 1 ? `"${fora[0].nome}" ficou` : `${fora.length} arquivos ficaram`} de fora: só PDF e imagem`, 'warning');
    const ok = lista.filter((a) => suportado({ nome: a.nome, tipo: a.tipo }));
    if (!ok.length) return;
    const novos: Item[] = ok.map((a) => ({ ...a, id: novoId() }));
    setItens((prev) => [...prev, ...novos]);
    setResultado(null);
    // Páginas e assinatura digital: lidos depois, sem travar a tela.
    for (const it of novos) {
      const [paginas, assinado] = await Promise.all([contarPaginas(it), ehPdf(it) ? temAssinaturaDigital(it.blob).catch(() => false) : Promise.resolve(false)]);
      setItens((prev) => prev.map((x) => (x.id === it.id ? { ...x, paginas, assinado } : x)));
    }
  }

  useEffect(() => { if (inicial?.length) adicionar(inicial); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

  function doComputador(files: FileList | null) {
    if (!files?.length) return;
    adicionar(Array.from(files).map((f) => ({ nome: f.name, tipo: f.type || (/\.pdf$/i.test(f.name) ? 'application/pdf' : ''), blob: f })));
  }

  async function abrirDrive() {
    if (!leadId) return;
    setDrive({ files: [], carregando: true }); setDriveSel([]);
    try {
      const { data } = await api.get('/api/email/lead-drive-files', { params: { leadId } });
      const files = ((data?.files || []) as DriveFile[]).filter((f) => suportado({ nome: f.name, tipo: f.mimeType }));
      setDrive({ files, carregando: false });
      if (!data?.folderUrl) toast('O cliente ainda não tem pasta no Drive', 'warning');
    } catch (e: any) {
      toast(e?.response?.data?.error || 'Não consegui abrir a pasta do cliente', 'error');
      setDrive(null);
    }
  }

  async function trazerDoDrive() {
    const escolhidos = driveSel.map((id) => drive?.files.find((f) => f.id === id)).filter((f): f is DriveFile => !!f); // na ordem em que foram marcados
    if (!escolhidos.length) { setDrive(null); return; }
    setBaixandoDrive(true);
    try {
      const lidos: ArquivoEntrada[] = [];
      for (const f of escolhidos) {
        const r = await api.get(`/api/email/drive-file/${f.id}`, { responseType: 'blob' });
        lidos.push({ nome: f.name, tipo: f.mimeType, blob: r.data as Blob });
      }
      await adicionar(lidos);
      setDrive(null);
    } catch (e: any) {
      toast('Não consegui baixar um dos arquivos do Drive', 'error');
    } finally { setBaixandoDrive(false); }
  }

  function mover(i: number, d: -1 | 1) {
    setItens((prev) => {
      const j = i + d;
      if (j < 0 || j >= prev.length) return prev;
      const n = [...prev]; [n[i], n[j]] = [n[j], n[i]]; return n;
    });
    setResultado(null);
  }
  const remover = (id: string) => { setItens((prev) => prev.filter((x) => x.id !== id)); setResultado(null); };

  async function gerar() {
    if (!itens.length) return;
    setRodando(true); setResultado(null); setProgresso('Preparando…');
    try {
      const r = await juntarECompactar(itens, { nivel, maxBytes: limite ? Number(limite) * 1024 * 1024 : null, aoAndar: setProgresso });
      setResultado(r);
      r.avisos.forEach((a) => toast(a, 'warning'));
    } catch (e: any) {
      toast(`Não deu pra juntar: ${e?.message || 'erro'}`, 'error');
    } finally { setRodando(false); setProgresso(''); }
  }

  const nomeFinal = `${nomeSeguro(semExtensao(nome))}.pdf`;

  async function salvarNaPasta() {
    if (!resultado || !leadId) return;
    setSalvando(true);
    try {
      const dataBase64 = await blobParaBase64(resultado.blob);
      const { data } = await api.post('/api/email/lead-drive-upload', { leadId, nome: nomeFinal, dataBase64 });
      toast(`Salvo na pasta do cliente: ${data?.name || nomeFinal}`, 'success');
    } catch (e: any) {
      toast(e?.response?.data?.error || 'Não consegui salvar na pasta do cliente', 'error');
    } finally { setSalvando(false); }
  }

  const totalOriginal = itens.reduce((t, a) => t + a.blob.size, 0);
  const totalPaginas = itens.reduce((t, a) => t + (a.paginas || 0), 0);
  const algumAssinado = itens.some((a) => a.assinado);

  return (
    <div className="space-y-4">
      {/* Arquivos */}
      <div
        onDragOver={(e) => { e.preventDefault(); setArrastando(true); }}
        onDragLeave={() => setArrastando(false)}
        onDrop={(e) => { e.preventDefault(); setArrastando(false); doComputador(e.dataTransfer.files); }}
        className={`rounded-xl border-2 border-dashed p-4 text-center transition-colors ${arrastando ? 'border-af-accent bg-af-light' : 'border-af-border'}`}
      >
        <p className="text-sm text-slate-600">Arraste os arquivos aqui (PDF e foto), ou</p>
        <div className="mt-2 flex flex-wrap justify-center gap-2">
          <Button variant="secondary" size="sm" onClick={() => inputRef.current?.click()}><Upload size={14} /> Do computador</Button>
          {leadId && <Button variant="secondary" size="sm" onClick={abrirDrive}><FolderOpen size={14} /> Da pasta do cliente</Button>}
        </div>
        <input ref={inputRef} type="file" multiple accept="application/pdf,image/*,.pdf,.jpg,.jpeg,.png,.webp" className="hidden"
          onChange={(e) => { doComputador(e.target.files); e.target.value = ''; }} />
      </div>

      {itens.length > 0 && (
        <div className="rounded-xl border border-af-border divide-y divide-af-border">
          {itens.map((a, i) => (
            <div key={a.id} className="flex items-center gap-2 px-3 py-2">
              <span className="w-5 text-xs text-slate-400 text-right">{i + 1}</span>
              {ehPdf(a) ? <FileText size={16} className="text-red-500 flex-shrink-0" /> : <ImageIcon size={16} className="text-sky-500 flex-shrink-0" />}
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm text-slate-800" title={a.nome}>{a.nome}</p>
                <p className="text-xs text-slate-400">
                  {tamanhoTexto(a.blob.size)}{a.paginas ? ` · ${a.paginas} página${a.paginas > 1 ? 's' : ''}` : ''}
                  {a.assinado && <span className="ml-1 text-amber-600">· assinado digitalmente</span>}
                </p>
              </div>
              <button onClick={() => mover(i, -1)} disabled={i === 0 || rodando} className="p-1 text-slate-400 hover:text-af-mid disabled:opacity-30" title="Subir"><ArrowUp size={15} /></button>
              <button onClick={() => mover(i, 1)} disabled={i === itens.length - 1 || rodando} className="p-1 text-slate-400 hover:text-af-mid disabled:opacity-30" title="Descer"><ArrowDown size={15} /></button>
              <button onClick={() => remover(a.id)} disabled={rodando} className="p-1 text-slate-400 hover:text-red-600 disabled:opacity-30" title="Tirar"><X size={15} /></button>
            </div>
          ))}
          <div className="px-3 py-2 text-xs text-slate-500">{itens.length} arquivo{itens.length > 1 ? 's' : ''}{totalPaginas ? ` · ${totalPaginas} páginas` : ''} · {tamanhoTexto(totalOriginal)} no total</div>
        </div>
      )}

      {algumAssinado && (
        <div className="flex gap-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
          <ShieldAlert size={15} className="mt-0.5 flex-shrink-0" />
          <span>Tem PDF assinado digitalmente (gov.br/certificado). Ao juntar ou compactar, a assinatura deixa de valer — se o banco pede o documento assinado, mande esse arquivo separado, do jeito que veio.</span>
        </div>
      )}

      {/* Opções */}
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="text-xs font-medium text-slate-600">Compactação</span>
          <select value={nivel} onChange={(e) => { setNivel(e.target.value as NivelCompactacao); setResultado(null); }} disabled={rodando}
            className="mt-1 w-full rounded-lg border border-af-border bg-white px-3 py-2 text-sm">
            {NIVEIS.map((n) => <option key={n.id} value={n.id}>{n.rotulo} — {n.dica}</option>)}
          </select>
        </label>
        <label className="block">
          <span className="text-xs font-medium text-slate-600">Tamanho máximo</span>
          <select value={limite} onChange={(e) => { setLimite(e.target.value); setResultado(null); }} disabled={rodando}
            className="mt-1 w-full rounded-lg border border-af-border bg-white px-3 py-2 text-sm">
            {LIMITES.map((l) => <option key={l.v} value={l.v}>{l.r}</option>)}
          </select>
        </label>
        <label className="block sm:col-span-2">
          <span className="text-xs font-medium text-slate-600">Nome do PDF</span>
          <input value={nome} onChange={(e) => setNome(e.target.value)} disabled={rodando}
            className="mt-1 w-full rounded-lg border border-af-border px-3 py-2 text-sm" />
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button onClick={gerar} loading={rodando} disabled={!itens.length || rodando}>Juntar e compactar</Button>
        {rodando && <span className="flex items-center gap-1.5 text-xs text-slate-500"><Loader2 size={13} className="animate-spin" />{progresso}</span>}
      </div>

      {resultado && urlResultado && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3">
          <p className="text-sm font-medium text-emerald-900">
            Pronto: {resultado.paginas} página{resultado.paginas > 1 ? 's' : ''} · {tamanhoTexto(resultado.tamanhoOriginal)} → {tamanhoTexto(resultado.blob.size)}
            {resultado.blob.size < resultado.tamanhoOriginal ? ` (${Math.round((1 - resultado.blob.size / resultado.tamanhoOriginal) * 100)}% menor)` : ''}
          </p>
          <p className="text-xs text-emerald-800">Compactação usada: {NIVEIS.find((n) => n.id === resultado.nivel)?.rotulo}. Abra e confira se está legível antes de mandar.</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <a href={urlResultado} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 rounded-lg border border-af-border bg-white px-3 py-1.5 text-sm text-af-mid hover:bg-af-light"><FileText size={14} /> Abrir</a>
            <a href={urlResultado} download={nomeFinal} className="inline-flex items-center gap-1.5 rounded-lg border border-af-border bg-white px-3 py-1.5 text-sm text-af-mid hover:bg-af-light"><Download size={14} /> Baixar</a>
            {leadId && <Button variant="secondary" size="sm" onClick={salvarNaPasta} loading={salvando}><Save size={14} /> Salvar na pasta do cliente</Button>}
            {aoUsar && <Button size="sm" onClick={() => aoUsar({ nome: nomeFinal, blob: resultado.blob, refs: itens.map((x) => x.ref).filter((x) => x !== undefined) })}><Paperclip size={14} /> {rotuloUsar}</Button>}
          </div>
        </div>
      )}

      {drive && (
        <Modal title="Arquivos da pasta do cliente" onClose={() => setDrive(null)} size="md">
          {drive.carregando ? (
            <p className="flex items-center gap-2 text-sm text-slate-500"><Loader2 size={14} className="animate-spin" /> Abrindo a pasta…</p>
          ) : !drive.files.length ? (
            <p className="text-sm text-slate-500">Nenhum PDF ou imagem na pasta do cliente.</p>
          ) : (
            <div className="space-y-1">
              {drive.files.map((f) => (
                <label key={f.id} className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-af-light">
                  <input type="checkbox" checked={driveSel.includes(f.id)} onChange={(e) => setDriveSel((s) => (e.target.checked ? [...s, f.id] : s.filter((x) => x !== f.id)))} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm text-slate-800">{f.name}</span>
                    <span className="block truncate text-xs text-slate-400">{f.path}{f.size ? ` · ${tamanhoTexto(f.size)}` : ''}</span>
                  </span>
                </label>
              ))}
              <p className="pt-1 text-xs text-slate-400">Entram na ordem em que você marcar; dá pra mudar a ordem depois.</p>
            </div>
          )}
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setDrive(null)}>Cancelar</Button>
            <Button onClick={trazerDoDrive} loading={baixandoDrive} disabled={!driveSel.length}>Adicionar {driveSel.length || ''}</Button>
          </div>
        </Modal>
      )}
    </div>
  );
}

/** A ferramenta numa janela (e-mail, documentos do card). */
export function PdfToolModal({ onClose, ...props }: PdfToolProps & { onClose: () => void }) {
  return (
    <Modal title="Juntar e compactar PDF" onClose={onClose} size="lg">
      <PdfTool {...props} aoUsar={props.aoUsar ? (r) => { props.aoUsar!(r); onClose(); } : undefined} />
    </Modal>
  );
}
