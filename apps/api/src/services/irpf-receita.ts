/* ── DIRPF no formato da Receita (Fabio 10/12, Fernanda: "confere se está certo e ensina o CRM a ler esse tipo de documento").
 * Os PDFs que o programa do IRPF gera ("CPF-IRPF-A-2026-2025-DEC.pdf" = declaração, "…-REC.pdf" = recibo) têm texto: dá pra ler sem IA.
 *  - Recibo: "RECIBO DE ENTREGA DA DECLARAÇÃO DE AJUSTE ANUAL", "DECLARAÇÃO ORIGINAL" ou "DECLARAÇÃO RETIFICADORA Nº 002", "O NÚMERO DO RECIBO … é: 07.24.99.57.22 - 80".
 *  - Declaração: "Tipo de declaração: Declaração de Ajuste Anual Original" ou "… Declaração Retificadora" + "Nº do recibo da declaração anterior do exercício
 *    de 2026: 13.02.40.91.13-09" (= o recibo da que ela corrige). A declaração NÃO traz o próprio número de retificação nem o próprio recibo: o número sai da
 *    cadeia (anterior = recibo da original → retificadora 1; = recibo da retificadora 1 → retificadora 2…).
 *  - "Nº do recibo da última declaração entregue do exercício de 2025" é do ANO ANTERIOR — nunca é o "recibo anterior". */

export type PecaReceita = {
  documento: 'declaracao' | 'recibo';
  exercicio: string;
  /** 0 = original, n = retificadora nº n; null = declaração retificadora (o número sai da cadeia). */
  numero: number | null;
  retificadora: boolean;
  /** Recibo DESTA declaração (só no recibo), só dígitos. */
  recibo: string | null;
  /** Recibo da declaração que esta retifica (só na declaração retificadora), só dígitos. */
  reciboAnterior: string | null;
  cpf: string | null;
  entregue: string | null;
};

const so = (s: string) => String(s || '').replace(/\D/g, '');
const RECIBO_NUM = /(\d{2}\.\d{2}\.\d{2}\.\d{2}\.\d{2}\s*-\s*\d{2})/;

/** Lê UMA página (ou o texto do arquivo) no formato da Receita. null = não é DIRPF da Receita com texto (foto/scan → IA). Pura. */
export function lerPaginaIrpf(texto: string): PecaReceita | null {
  const t = String(texto || '').replace(/\s+/g, ' ');
  if (!/IMPOSTO SOBRE A RENDA\s*-\s*PESSOA F[ÍI]SICA/i.test(t)) return null;
  const exercicio = (t.match(/EXERC[ÍI]CIO\s*(\d{4})/i) || [])[1] || '';
  const cpf = so((t.match(/(\d{3}\.\d{3}\.\d{3}-\d{2})/) || [])[1] || '') || null;
  if (/RECIBO DE ENTREGA DA DECLARA[ÇC][ÃA]O/i.test(t) || /O N[ÚU]MERO DO RECIBO/i.test(t)) {
    const ret = t.match(/DECLARA[ÇC][ÃA]O RETIFICADORA\s*N[ºo°.]*\s*(\d{1,3})/i);
    const original = /DECLARA[ÇC][ÃA]O ORIGINAL/i.test(t);
    const rec = t.match(new RegExp(`N[ÚU]MERO DO RECIBO[\\s\\S]{0,200}?${RECIBO_NUM.source}`, 'i'));
    const entregue = (t.match(/em (\d{2}\/\d{2}\/\d{4}) [àa]s (\d{2}:\d{2}:\d{2})/i) || []).slice(1).join(' ') || null;
    return { documento: 'recibo', exercicio, numero: ret ? Number(ret[1]) : original ? 0 : null, retificadora: !!ret, recibo: rec ? so(rec[1]) : null, reciboAnterior: null, cpf, entregue };
  }
  const tipo = t.match(/Tipo de declara[çc][ãa]o:\s*Declara[çc][ãa]o (Retificadora|de Ajuste Anual Original)/i);
  if (!tipo) return null;
  const retificadora = /Retificadora/i.test(tipo[1]);
  // Só "Nº do recibo da declaração ANTERIOR do exercício de <o mesmo exercício>": o da "última declaração entregue do exercício de <ano anterior>" é de outro ano.
  const ant = t.match(new RegExp(`recibo da declara[çc][ãa]o anterior do exerc[íi]cio de (\\d{4})\\s*:?\\s*${RECIBO_NUM.source}`, 'i'));
  const reciboAnterior = retificadora && ant && (!exercicio || ant[1] === exercicio) ? so(ant[2]) : null;
  return { documento: 'declaracao', exercicio, numero: retificadora ? null : 0, retificadora, recibo: null, reciboAnterior, cpf, entregue: null };
}

/** Peças de um PDF (um arquivo pode juntar declaração e recibo): no máximo uma de cada. [] = não é do formato da Receita. Pura. */
export function lerIrpfReceita(paginas: string[]): PecaReceita[] {
  const out: PecaReceita[] = [];
  for (const p of paginas) {
    const x = lerPaginaIrpf(p);
    if (!x) continue;
    const ja = out.find((y) => y.documento === x.documento);
    if (!ja) { out.push(x); continue; }
    // Páginas seguintes da mesma peça: completa o que faltou (o número do recibo fica na 2ª página do recibo).
    for (const k of Object.keys(x) as (keyof PecaReceita)[]) if ((ja[k] === null || ja[k] === '') && x[k] !== null && x[k] !== '') (ja as any)[k] = x[k];
  }
  return out;
}

/** Número de cada declaração pela cadeia dos recibos (original = 0; retificadora cujo anterior é o recibo nº k → k+1). Devolve as peças com `numero` preenchido
 *  quando dá. Pura. */
export function numerarIrpf<T extends Pick<PecaReceita, 'documento' | 'exercicio' | 'numero' | 'recibo' | 'reciboAnterior'>>(pecas: T[]): T[] {
  const porRecibo = new Map<string, number>();
  for (const p of pecas) if (p.documento === 'recibo' && p.recibo && p.numero !== null) porRecibo.set(`${p.exercicio}|${p.recibo}`, p.numero);
  return pecas.map((p) => {
    if (p.documento !== 'declaracao' || p.numero !== null || !p.reciboAnterior) return p;
    const k = porRecibo.get(`${p.exercicio}|${p.reciboAnterior}`);
    return k === undefined ? p : { ...p, numero: k + 1 };
  });
}

/** "ORIGINAL" / "RETIFICADORA 2" / "RETIFICADORA" (sem número conhecido). Pura. */
export const rotuloIrpf = (p: Pick<PecaReceita, 'numero' | 'retificadora'>) => (p.numero === 0 ? 'ORIGINAL' : p.numero ? `RETIFICADORA ${p.numero}` : p.retificadora ? 'RETIFICADORA' : 'ORIGINAL');

/** Nome dos arquivos de DIRPF da pasta (organizador do Drive): quando a pessoa tem retificadora no exercício, cada arquivo leva ORIGINAL / RETIFICADORA n
 *  ("IMPOSTO DE RENDA RETIFICADORA 2", "RECIBO IMPOSTO DE RENDA ORIGINAL"); sem retificadora fica como sempre. Devolve id → prefixo do nome. Pura. */
export function prefixosIrpf(arquivos: { id: string; pecas: PecaReceita[] }[]): Map<string, string> {
  const todas = numerarIrpf(arquivos.flatMap((a) => a.pecas.map((p) => ({ ...p, id: a.id }))));
  const grupo = (p: PecaReceita) => `${p.cpf || ''}|${p.exercicio}`;
  const comRet = new Set(todas.filter((p) => p.retificadora).map(grupo));
  const out = new Map<string, string>();
  for (const a of arquivos) {
    const ps = todas.filter((p) => p.id === a.id && comRet.has(grupo(p)));
    if (!ps.length) continue;
    const d = ps.find((p) => p.documento === 'declaracao'); const r = ps.find((p) => p.documento === 'recibo');
    out.set(a.id, d ? `IMPOSTO DE RENDA ${rotuloIrpf(d)}${r ? ' COM RECIBO' : ''}` : `RECIBO IMPOSTO DE RENDA ${rotuloIrpf(r!)}`);
  }
  return out;
}
