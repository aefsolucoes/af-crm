'use client';
// Fabio 10/12 (SICTD, pesquisa cadastral que falta): "O CRM DEVE FORNECER COM OPÇÃO DE COPIAR OS CPF DE CADA UM". Todo CPF escrito numa anotação
// (000.000.000-00) vira um botão: um toque copia só os números, pra colar no SIOPI/SICOW/Caixa Aqui.
import { Fragment } from 'react';
import { Copy } from 'lucide-react';
import { toast } from '@/components/ui/toast';

const CPF = /(\d{3}\.\d{3}\.\d{3}-\d{2})/g;

export function TextoComCpf({ texto }: { texto: string }) {
  const partes = String(texto || '').split(CPF);
  if (partes.length === 1) return <>{texto}</>;
  return (
    <>
      {partes.map((p, i) => (i % 2 === 1 ? (
        <button
          key={i}
          type="button"
          title="Copiar o CPF (só números)"
          onClick={(e) => { e.stopPropagation(); navigator.clipboard.writeText(p.replace(/\D/g, '')).then(() => toast(`CPF ${p} copiado`)).catch(() => toast('Não deu pra copiar: selecione o número', 'error')); }}
          className="inline-flex items-center gap-1 px-1.5 py-0.5 mx-0.5 rounded-md bg-black/10 hover:bg-black/20 underline decoration-dotted font-mono whitespace-nowrap"
        >
          {p}<Copy size={11} className="opacity-70" />
        </button>
      ) : <Fragment key={i}>{p}</Fragment>))}
    </>
  );
}
