// Juntar e compactar arquivos em UM PDF (Fabio 28/12: "crie uma ferramenta no CRM de juntar e compactar arquivos em PDF").
// Roda todo no navegador (pdfjs-dist pra desenhar as páginas + pdf-lib pra montar o PDF): nada de Ghostscript no Railway e o arquivo do
// cliente não precisa subir pro servidor só pra ser compactado.
//
// Como compacta:
// - Imagem (JPG/PNG/WebP…): reduz pro tamanho do nível e regrava em JPEG, numa página A4 (de pé ou deitada, como a foto).
// - PDF: cada página vira imagem JPEG na resolução do nível. Se o PDF original já for MENOR que isso (PDF de texto, gerado pelo sistema),
//   as páginas originais entram como estão — o texto continua selecionável e o arquivo não cresce.
// - Com "tamanho máximo", tenta o nível escolhido e vai apertando até caber (ou até o nível mais forte).

export type NivelCompactacao = 'leve' | 'media' | 'forte' | 'maxima';

export const NIVEIS: { id: NivelCompactacao; rotulo: string; dica: string; dpi: number; qualidade: number; maxPx: number }[] = [
  { id: 'leve', rotulo: 'Leve', dica: 'mais nítido', dpi: 150, qualidade: 0.78, maxPx: 2200 },
  { id: 'media', rotulo: 'Média', dica: 'recomendado', dpi: 120, qualidade: 0.62, maxPx: 1700 },
  { id: 'forte', rotulo: 'Forte', dica: 'bem pequeno, ainda legível', dpi: 96, qualidade: 0.5, maxPx: 1300 },
  { id: 'maxima', rotulo: 'Máxima', dica: 'o menor possível', dpi: 80, qualidade: 0.4, maxPx: 1100 },
];

/** `ref`: de onde veio (ex.: o anexo do e-mail) — volta em `aoUsar` pra saber quais arquivos entraram no PDF. */
export interface ArquivoEntrada { nome: string; tipo: string; blob: Blob; ref?: unknown }
export interface ResultadoPdf { blob: Blob; paginas: number; nivel: NivelCompactacao; tamanhoOriginal: number; avisos: string[] }

const A4: [number, number] = [595.28, 841.89];
const MARGEM = 18;

export const ehPdf = (a: { nome: string; tipo: string }) => /pdf/i.test(a.tipo) || /\.pdf$/i.test(a.nome);
export const ehImagem = (a: { nome: string; tipo: string }) => /^image\//i.test(a.tipo) || /\.(jpe?g|png|webp|gif|bmp|heic|heif)$/i.test(a.nome);
export const suportado = (a: { nome: string; tipo: string }) => ehPdf(a) || ehImagem(a);

/** PDF com assinatura digital (gov.br, certificado): juntar/compactar refaz o arquivo e a assinatura deixa de valer. */
export async function temAssinaturaDigital(blob: Blob): Promise<boolean> {
  if (blob.size > 40 * 1024 * 1024) return false;
  const txt = new TextDecoder('latin1').decode(await blob.arrayBuffer());
  return /\/ByteRange\s*\[/.test(txt) && /\/Sig\b|\/Type\s*\/Sig/.test(txt);
}

let workerOk = false;
async function pdfjs() {
  const lib = await import('pdfjs-dist');
  if (!workerOk) { lib.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs'; workerOk = true; }
  return lib;
}

function canvasParaJpeg(canvas: HTMLCanvasElement, qualidade: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(async (b) => {
      if (!b) return reject(new Error('não consegui gerar a imagem'));
      resolve(new Uint8Array(await b.arrayBuffer()));
    }, 'image/jpeg', qualidade);
  });
}

function canvasBranco(w: number, h: number) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w));
  canvas.height = Math.max(1, Math.round(h));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('o navegador não liberou o desenho (canvas)');
  ctx.fillStyle = '#ffffff'; // JPEG não tem transparência: fundo branco (PNG transparente ficaria preto)
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  return { canvas, ctx };
}

/** Imagem → JPEG reduzido (lado maior ≤ maxPx). */
async function imagemReduzida(blob: Blob, maxPx: number, qualidade: number): Promise<{ bytes: Uint8Array; w: number; h: number }> {
  let bmp: ImageBitmap;
  try { bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' } as ImageBitmapOptions); } catch {
    throw new Error('o navegador não abriu essa imagem (foto HEIC do iPhone? mande em JPG)');
  }
  const escala = Math.min(1, maxPx / Math.max(bmp.width, bmp.height));
  const { canvas, ctx } = canvasBranco(bmp.width * escala, bmp.height * escala);
  ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close?.();
  return { bytes: await canvasParaJpeg(canvas, qualidade), w: canvas.width, h: canvas.height };
}

/** Páginas de um PDF desenhadas como JPEG na resolução do nível. */
async function paginasComoImagem(bytes: ArrayBuffer, dpi: number, qualidade: number, aoAndar?: () => void) {
  const lib = await pdfjs();
  const doc = await lib.getDocument({ data: new Uint8Array(bytes.slice(0)) }).promise;
  const out: { bytes: Uint8Array; wPt: number; hPt: number }[] = [];
  try {
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const base = page.getViewport({ scale: 1 });
      let escala = dpi / 72;
      const MAX_LADO = 3500; // página enorme (planta, A0) não estoura a memória do celular
      if (Math.max(base.width, base.height) * escala > MAX_LADO) escala = MAX_LADO / Math.max(base.width, base.height);
      const vp = page.getViewport({ scale: escala });
      const { canvas, ctx } = canvasBranco(vp.width, vp.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      out.push({ bytes: await canvasParaJpeg(canvas, qualidade), wPt: base.width, hPt: base.height });
      canvas.width = 0; canvas.height = 0;
      page.cleanup();
      aoAndar?.();
    }
  } finally { await doc.destroy(); }
  return out;
}

export async function contarPaginas(a: ArquivoEntrada): Promise<number> {
  if (!ehPdf(a)) return 1;
  try {
    const lib = await pdfjs();
    const doc = await lib.getDocument({ data: new Uint8Array(await a.blob.arrayBuffer()) }).promise;
    const n = doc.numPages; await doc.destroy(); return n;
  } catch { return 1; }
}

async function montar(arquivos: ArquivoEntrada[], nivelId: NivelCompactacao, aoAndar: (feitas: number) => void) {
  const { PDFDocument } = await import('pdf-lib');
  const nivel = NIVEIS.find((n) => n.id === nivelId) || NIVEIS[1];
  const saida = await PDFDocument.create();
  const avisos: string[] = [];
  let feitas = 0;
  const andou = () => aoAndar(++feitas);
  for (const a of arquivos) {
    if (ehPdf(a)) {
      const original = await a.blob.arrayBuffer();
      let paginas: Awaited<ReturnType<typeof paginasComoImagem>>;
      try { paginas = await paginasComoImagem(original, nivel.dpi, nivel.qualidade, andou); } catch (e: any) {
        if (/password/i.test(String(e?.name || e?.message))) throw new Error(`"${a.nome}" tem senha — abra, salve sem senha e tente de novo`);
        throw new Error(`não consegui abrir "${a.nome}" (${e?.message || 'PDF danificado'})`);
      }
      const somaImagens = paginas.reduce((t, p) => t + p.bytes.length, 0);
      if (original.byteLength <= somaImagens) {
        // PDF de texto/leve: as páginas originais já são menores que a versão em imagem — entram como estão.
        try {
          const src = await PDFDocument.load(original, { ignoreEncryption: true });
          const copiadas = await saida.copyPages(src, src.getPageIndices());
          copiadas.forEach((p) => saida.addPage(p));
          continue;
        } catch { /* PDF que o pdf-lib não lê: vai como imagem */ }
      }
      for (const p of paginas) {
        const img = await saida.embedJpg(p.bytes);
        const page = saida.addPage([p.wPt, p.hPt]);
        page.drawImage(img, { x: 0, y: 0, width: p.wPt, height: p.hPt });
      }
    } else if (ehImagem(a)) {
      const { bytes, w, h } = await imagemReduzida(a.blob, nivel.maxPx, nivel.qualidade);
      const img = await saida.embedJpg(bytes);
      const [pw, ph] = w > h ? [A4[1], A4[0]] : A4; // foto deitada → página deitada
      const esc = Math.min((pw - 2 * MARGEM) / w, (ph - 2 * MARGEM) / h);
      const page = saida.addPage([pw, ph]);
      page.drawImage(img, { x: (pw - w * esc) / 2, y: (ph - h * esc) / 2, width: w * esc, height: h * esc });
      andou();
    } else {
      avisos.push(`"${a.nome}" ficou de fora (só PDF e imagem)`);
    }
  }
  if (!saida.getPageCount()) throw new Error('nenhum arquivo pôde entrar no PDF');
  saida.setTitle('Documentos'); saida.setProducer('AF CRM'); saida.setCreator('AF CRM');
  const bytes = await saida.save({ useObjectStreams: true });
  return { blob: new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/pdf' }), paginas: saida.getPageCount(), avisos };
}

/** Junta os arquivos na ordem dada e compacta. `maxBytes`: aperta o nível até caber (ou até o nível máximo). */
export async function juntarECompactar(arquivos: ArquivoEntrada[], opcoes: { nivel: NivelCompactacao; maxBytes?: number | null; aoAndar?: (texto: string) => void }): Promise<ResultadoPdf> {
  const tamanhoOriginal = arquivos.reduce((t, a) => t + a.blob.size, 0);
  const total = (await Promise.all(arquivos.map(contarPaginas))).reduce((t, n) => t + n, 0);
  let i = Math.max(0, NIVEIS.findIndex((n) => n.id === opcoes.nivel));
  for (;;) {
    const nivel = NIVEIS[i];
    opcoes.aoAndar?.(`Compactando (${nivel.rotulo.toLowerCase()})… 0 de ${total} páginas`);
    const r = await montar(arquivos, nivel.id, (feitas) => opcoes.aoAndar?.(`Compactando (${nivel.rotulo.toLowerCase()})… ${Math.min(feitas, total)} de ${total} páginas`));
    if (!opcoes.maxBytes || r.blob.size <= opcoes.maxBytes || i === NIVEIS.length - 1) {
      const avisos = [...r.avisos];
      if (opcoes.maxBytes && r.blob.size > opcoes.maxBytes) avisos.push(`Mesmo no nível máximo ficou com ${tamanhoTexto(r.blob.size)} — separe em mais de um PDF`);
      return { blob: r.blob, paginas: r.paginas, nivel: nivel.id, tamanhoOriginal, avisos };
    }
    i++;
  }
}

export function tamanhoTexto(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1).replace('.', ',')} MB`;
}

export function base64ParaBlob(b64: string, tipo: string): Blob {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: tipo || 'application/octet-stream' });
}

export function blobParaBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(new Error('não consegui ler o arquivo'));
    r.readAsDataURL(blob);
  });
}
