'use client';
import { useEffect, useState } from 'react';
import { ImageIcon } from 'lucide-react';
import api from '@/lib/api';

/** Imagem do topo de um template da Meta (Fabio 17/12). Primeiro a guardada no CRM
 *  (GET /settings/whatsapp/templates/:name/image, com o token); sem ela, o exemplo
 *  que a Meta guardou (link); sem nenhum dos dois, um quadro "imagem". */
export function TemplateImage({ name, link, className }: { name: string; link?: string | null; className?: string }) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let url: string | null = null;
    let alive = true;
    setSrc(null);
    setFailed(false);
    api.get(`/api/settings/whatsapp/templates/${encodeURIComponent(name)}/image`, { responseType: 'blob' })
      .then(({ data }) => {
        if (!alive) return;
        url = URL.createObjectURL(data as Blob);
        setSrc(url);
      })
      .catch(() => { if (alive) setSrc(link || null); });
    return () => { alive = false; if (url) URL.revokeObjectURL(url); };
  }, [name, link]);
  if (!src || failed) {
    return (
      <div className={`flex items-center justify-center gap-1.5 bg-slate-100 text-slate-400 text-xs rounded-md h-32 ${className || ''}`}>
        <ImageIcon size={14} /> imagem
      </div>
    );
  }
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={src} alt="" onError={() => setFailed(true)} className={`w-full max-h-64 object-cover rounded-md ${className || ''}`} />;
}

/** Arquivo → base64 sem o prefixo "data:…," (formato que a API de templates espera). */
export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || '').replace(/^data:[^,]*,/, ''));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}
