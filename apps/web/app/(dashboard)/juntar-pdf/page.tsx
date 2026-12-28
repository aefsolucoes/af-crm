'use client';
import { Topbar } from '@/components/ui/topbar';
import { PdfTool } from '@/components/pdf/pdf-tool';

// Juntar e compactar arquivos em PDF (Fabio 28/12). Tudo é feito no navegador: os arquivos não sobem pro servidor.
export default function JuntarPdfPage() {
  return (
    <div className="flex flex-col h-full overflow-hidden">
      <Topbar title="Juntar e compactar PDF" subtitle="Junte PDFs e fotos num PDF só e deixe o arquivo menor pra mandar ao banco ou por e-mail" />
      <div className="flex-1 overflow-y-auto p-6 scrollbar-thin">
        <div className="max-w-2xl mx-auto rounded-xl border border-af-border bg-white p-5">
          <PdfTool />
          <p className="mt-4 text-xs text-slate-400">Os arquivos são processados aqui no seu navegador e não ficam salvos no CRM. Pra pegar da pasta do cliente e salvar lá, use o botão “Juntar PDF” nos documentos do card ou no e-mail.</p>
        </div>
      </div>
    </div>
  );
}
