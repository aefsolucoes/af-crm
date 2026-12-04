/**
 * Jarvis → criar_card (Fabio 04/12: "ele precisa perguntar para mim, mesmo que tenha o telefone e e-mail nos documentos"):
 * telefone e e-mail só entram no card se a PESSOA disse na conversa, ou se o Jarvis mostrou e ela respondeu confirmando. Funções puras.
 */
export type Fala = { role: 'user' | 'assistant'; content: string };
export type Contato = 'telefone' | 'email';

// Marcador de anexos e links têm números/arrobas que não são fala da pessoa.
const limpa = (s: string) => String(s || '').replace(/\[Arquivos anexados no chat:[^\]]*\]/gi, ' ').replace(/https?:\/\/\S+/gi, ' ').toLowerCase();
const telefones = (s: string): string[] => (s.match(/\d[\d\s().\-]{6,}\d/g) || []).map((x) => x.replace(/\D/g, '')).filter((x) => x.length >= 8);
const emails = (s: string): string[] => s.match(/[\w.+\-]+@[\w\-]+(\.[\w\-]+)+/g) || [];
const contem = (s: string, tipo: Contato, valor: string) => (tipo === 'telefone'
  ? telefones(s).some((t) => t.includes(valor.replace(/\D/g, '').slice(-8)))
  : emails(s).includes(valor.trim().toLowerCase()));

const NEGA = /(^\s*n[ãa]o\s*[.!]?\s*$)|\berrad|\bincorret|n[ãa]o (est[áa]|t[áa]|[ée]) (cert|corret|ess[ea]|est[ea]|isso)/;
const SIM = /(^|[^a-zà-ú])(sim|isso|cert[oa]s?|corret[oa]s?|confirm[a-z]*|ok|okay|pode|exato|esses?( mesmos?)?|mesmo)($|[^a-zà-ú])/;
const NOME: Record<Contato, RegExp> = { telefone: /telefone|celular|whats|n[úu]mero/, email: /e-?mail/ };
const NAO_TEM = /n[ãa]o (tenho|tem|temos|sei|possui|informou)|\bsem\b|nenhum|em branco|depois/;

/** A pessoa confirmou este telefone/e-mail? */
export function confirmado(conversa: Fala[], tipo: Contato, valor: string): boolean {
  return conversa.some((m, i) => {
    const t = limpa(m.content);
    if (!contem(t, tipo, valor)) return false;
    if (m.role === 'user') return true;
    const resposta = conversa[i + 1];
    if (!resposta || resposta.role !== 'user') return false;
    const r = limpa(resposta.content);
    const outro = (tipo === 'telefone' ? telefones(r) : emails(r)).length > 0 && !contem(r, tipo, valor);
    return !outro && !NEGA.test(r) && SIM.test(r);
  });
}

/** A pessoa disse que NÃO tem (ou deixa pra depois)? */
export function dispensado(conversa: Fala[], tipo: Contato): boolean {
  return conversa.some((m, i) => {
    if (m.role !== 'user') return false;
    const t = limpa(m.content);
    if (!NAO_TEM.test(t)) return false;
    const antes = conversa[i - 1];
    return NOME[tipo].test(t) || (!!antes && antes.role === 'assistant' && NOME[tipo].test(limpa(antes.content)));
  });
}
