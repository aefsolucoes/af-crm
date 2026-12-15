import fs from 'fs';
import path from 'path';
import { prisma } from '../lib/prisma';

/* ── DAMP — "Declaração para Enquadramento no Programa e Autorização para Movimentação… do FGTS" (MO29300 v039). Fabio 14/12, Windson (NPMCMV): "como é recurso
 * FGTS, ele precisa ter o DAMP feito, para enquadramento no MCMV"; sem saque do FGTS na compra é o "DAMP OFF"; "o CRM precisa fazer esse DAMP para encaminhar ao
 * cliente também". O CRM só gera o DAMP OFF: "o DAMP faz parte da documentação de quem financia pelo MCMV e NÃO vai usar FGTS" (Fabio 14/12). O CRM preenche o modelo Word da CAIXA (assets/caixa/MO29300039.docx — 86 campos de formulário do Word, na ordem abaixo), um por comprador,
 * converte em PDF pelo Drive e guarda na pasta FORMULARIOS do card (o anterior vai pra FORMULARIOS ANTIGOS). O cliente assina pelo gov.br (caixa-assinaturas,
 * chave damp:N) e o assinado entra no dossiê do SICTD ("DAMP FGTS do Proponente-conjuge-coobrigado").
 * Regras do Fabio (14/12):
 *  - solteiro, separado, divorciado, viúvo → "NÃO mantenho união estável"; "mantenho" SÓ quando é união estável; casado → regime e data do casamento;
 *  - município da ocupação principal = a cidade do imóvel que ele está comprando;
 *  - "Resido em … há XX anos e XX meses" = a idade da pessoa;
 *  - "Não possuo imóvel" sempre marcado ("senão ele não se enquadra");
 *  - "Possuo 36 meses de trabalho sob o regime do FGTS" do enquadramento: SEMPRE SIM ("precisa sempre marcar sim"); o da AMC fica em branco;
 *  - nº da operação do FGTS e a tabela das contas em branco (só existe quando pede o saque do FGTS);
 *  - Local e data = cidade/UF do cliente e a data de hoje; a assinatura da CAIXA fica em branco. */

type Cf = Record<string, any>;
const MODELO = path.resolve(__dirname, '../../assets/caixa/MO29300039.docx');
export const CAMPOS_DAMP = 86;
const VAZIO = ' ';
const CAIXA = '\u2002\u2002'; // caixinha "( )" desmarcada — o mesmo espaço do modelo
const CELULA = '\u2002'.repeat(5);
const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const so = (v: unknown) => String(v ?? '').replace(/\D/g, '');
const fmtCpf = (v: unknown) => { const d = so(v); return d.length === 11 ? `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}` : String(v ?? ''); };
const norm = (s: unknown) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
const vazio = (v: unknown) => v === undefined || v === null || String(v).trim() === '' || String(v).trim() === 'null';

export type DadosDamp = {
  ordem: number; nome: string; nascimento: string; cpf: string; pis: string;
  estadoCivil: string; casado: boolean; uniaoEstavel: boolean; regime: string; dataCasamento: string; dataUniao: string;
  profissao: string; municipioOcupacao: string;
  residencia: string; anos: number; meses: number;
  ir: { isento: boolean; anoBase: string; exercicio: string };
  enderecoImovel: string; valorCompraVenda: string;
  enquadramento: 'CCFGTS' | 'SBPE'; usaFgts: boolean;
  local: string; dia: string; mes: string; ano: string;
};

/** Os 86 campos do modelo, na ordem do documento (mapa de 14/12). Pura. */
export function valoresDoDamp(d: DadosDamp): string[] {
  const x = (b: boolean) => (b ? 'X' : CAIXA);
  const ccfgts = d.enquadramento === 'CCFGTS';
  const semUniao = !d.casado && !d.uniaoEstavel;
  const v = [
    d.nome, d.nascimento, d.cpf, d.pis || VAZIO, // 0–3
    d.estadoCivil, // 4 "Sou …"
    d.casado ? d.regime || VAZIO : VAZIO, d.casado ? d.dataCasamento || VAZIO : VAZIO, // 5–6 regime / desde (casado)
    x(!d.casado && d.uniaoEstavel), !d.casado && d.uniaoEstavel ? d.dataUniao || VAZIO : VAZIO, // 7–8 mantenho união estável desde
    x(semUniao), // 9 NÃO mantenho união estável
    d.profissao || VAZIO, d.municipioOcupacao, // 10–11 profissão / município da ocupação principal
    CAIXA, CAIXA, // 12–13 desempregado / aposentado
    d.residencia, String(d.anos), String(d.meses), // 14–16 resido em … há XX anos e XX meses
    'X', CAIXA, VAZIO, // 17–19 Não possuo imóvel / Possuo imóvel em …
    x(d.ir.isento), d.ir.isento ? d.ir.anoBase : VAZIO, d.ir.isento ? d.ir.exercicio : VAZIO, // 20–22 isento do IR
    x(!d.ir.isento), d.ir.isento ? VAZIO : d.ir.anoBase, d.ir.isento ? VAZIO : d.ir.exercicio, // 23–25 cópia fiel da DIRPF
    d.enderecoImovel, // 26
    'X', CAIXA, // 27–28 Não sou usufrutuário / Renunciei
    'X', d.valorCompraVenda, // 29–30 Aquisição Imóvel Concluído — Venda e Compra R$
    ...Array.from({ length: 6 }, () => [CAIXA, VAZIO]).flat(), // 31–42 as outras modalidades
    CAIXA, // 43 à vista, sem financiamento
    x(ccfgts), // 44 CCFGTS/PMCMV
    'X', CAIXA, // 45–46 36 meses de FGTS: SEMPRE SIM (Fabio 14/12)
    CAIXA, x(ccfgts), // 47–48 já fui beneficiado com subsídio: NÃO
    CAIXA, // 49 Pró-Cotista
    x(!ccfgts), CAIXA, // 50–51 SBPE com uso do FGTS / SBPE do cônjuge
    CAIXA, CAIXA, CAIXA, // 52–54 AMC e os 36 meses dela: em branco (Fabio 14/12: "diz respeito à aquisição de material de construção")
    CAIXA, 'X', // 55–56 FGTS Futuro: NÃO
    x(d.usaFgts), x(!d.usaFgts), // 57–58 utilização de conta vinculada do FGTS
    VAZIO, // 59 nº da operação — em branco (Fabio 14/12)
    x(d.usaFgts), // 60 autorizo o saque
    ...Array.from({ length: 20 }, () => CELULA), CELULA, // 61–81 contas do FGTS e o total — em branco
    d.local, d.dia, d.mes, d.ano, // 82–85 local, dia de mês de ano
  ];
  if (v.length !== CAMPOS_DAMP) throw new Error(`DAMP: ${v.length} valores, esperava ${CAMPOS_DAMP}`);
  return v;
}

/** Idade em anos e meses completos ("Resido … há"). null = data inválida. Pura. */
export function idadeAnosMeses(nascimento: string, hoje: Date): { anos: number; meses: number } | null {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(nascimento || '').trim());
  if (!m) return null;
  const [d, mo, a] = [Number(m[1]), Number(m[2]), Number(m[3])];
  let meses = (hoje.getUTCFullYear() - a) * 12 + (hoje.getUTCMonth() + 1 - mo);
  if (hoje.getUTCDate() < d) meses--;
  if (meses < 0 || a < 1900) return null;
  return { anos: Math.floor(meses / 12), meses: meses % 12 };
}

/** "250.000,00", "250000", 250000 → "250.000,00". '' = sem valor. Pura. */
export function reais(v: unknown): string {
  if (vazio(v)) return '';
  const s = String(v).replace(/[R$\s]/g, '');
  const n = typeof v === 'number' ? v : /,\d{1,2}$/.test(s) ? Number(s.replace(/\./g, '').replace(',', '.')) : /^\d{1,3}(\.\d{3})+$/.test(s) ? Number(s.replace(/\./g, '')) : Number(s);
  return Number.isFinite(n) && n > 0 ? n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '';
}

/** "BRASILIA - DF", "Brasília/DF" → "BRASILIA/DF". Pura. */
function cidadeUf(v: unknown): string {
  const m = /^\s*(.+?)\s*(?:\/|\s-\s|–)\s*([A-Za-z]{2})\s*$/.exec(String(v ?? ''));
  return m ? `${m[1].trim()}/${m[2]}`.toUpperCase() : String(v ?? '').trim().toUpperCase();
}

/** Cidade/UF do imóvel que está sendo comprado: SIOPI (Imóvel) → campos do card → endereço do imóvel. */
async function cidadeDoImovel(leadId: string, cf: Cf): Promise<string> {
  const ei = require('./endereco-imovel.service') as typeof import('./endereco-imovel.service');
  const siopi = cf._siopiProposta?.imovel?.dados?.municipio;
  if (!vazio(siopi)) return cidadeUf(siopi);
  if (!vazio(cf.cidade_imovel)) return cidadeUf(`${cf.cidade_imovel}${vazio(cf.uf_imovel) ? '' : `/${cf.uf_imovel}`}`);
  const l = ei.localDeEndereco(cf.endereco_imovel);
  if (l.cidade) return ei.textoDoLocal(l).toUpperCase();
  const info = await ei.enderecoDoImovelInfo(leadId, cf).catch(() => null);
  return cidadeUf(info?.cidade || '');
}

/** Endereço do imóvel com cidade/UF e CEP ("Rua, nº, apto, bloco, Bairro, Cidade/UF - CEP"). */
async function enderecoCompleto(leadId: string, cf: Cf, cidade: string): Promise<string> {
  const ei = require('./endereco-imovel.service') as typeof import('./endereco-imovel.service');
  const d = cf._siopiProposta?.imovel?.dados || {};
  let txt = String(cf.endereco_imovel || '').replace(/\s+/g, ' ').trim()
    || (await ei.enderecoDoImovelInfo(leadId, cf).catch(() => null))?.texto
    || [d.logradouro, d.numero, d.bairro].filter((x: unknown) => !vazio(x)).join(', ');
  if (!txt) return '';
  const cidadeSo = cidade.split('/')[0];
  if (cidadeSo && !norm(txt).includes(norm(cidadeSo))) txt = `${txt}, ${cidade}`;
  const cep = so(cf.imovel_cep || d.cep);
  if (cep.length === 8 && !so(txt).includes(cep)) txt = `${txt} - CEP ${cep.slice(0, 5)}-${cep.slice(5)}`;
  return txt.toUpperCase();
}

/** Ano base/exercício da DIRPF que está na pasta (a mais nova de cada CPF). Sem DIRPF = isento (ano base do ano passado). */
async function irDosCompradores(accountId: string, cf: Cf, hoje: Date): Promise<Record<string, { isento: boolean; anoBase: string; exercicio: string; aviso?: string }>> {
  const docs = await import('./siopi-documentos.service');
  const { extractFolderId, downloadDriveFile } = await import('./google.service');
  const { listar } = await import('./drive-de-fora.service');
  const { paginasDoPdf } = await import('./caixa-assinaturas.service');
  const { lerIrpfReceita } = await import('./irpf-receita');
  const pessoas = docs.pessoasDosDocumentos(cf).filter((p) => p.papel === 'COMPRADOR');
  const plano = docs.planoDeDocumentos((await listar(accountId, extractFolderId(String(cf.link_pasta_drive || '')) as string)) as any, pessoas);
  const ano = hoje.getUTCFullYear();
  const isento = { isento: true, anoBase: String(ano - 1), exercicio: String(ano) };
  const out: Record<string, any> = {};
  for (const p of pessoas) {
    const arqs = [...new Map(plano.itens.filter((i) => i.cpf === p.cpf && i.grupo === 'ir').flatMap((i) => i.arquivos).map((f) => [f.id, f])).values()];
    if (!arqs.length) { out[p.cpf] = isento; continue; }
    let exercicio = 0;
    for (const a of arqs.filter((f) => /pdf/i.test(f.mimeType))) {
      try {
        const pags = await paginasDoPdf(await downloadDriveFile(accountId, a.id, 'application/pdf'));
        for (const pc of lerIrpfReceita(pags)) if ((!pc.cpf || so(pc.cpf) === p.cpf) && Number(pc.exercicio) > exercicio) exercicio = Number(pc.exercicio);
        // Fora do formato que o leitor da Receita reconhece: o "EXERCÍCIO 2026" escrito no PDF.
        const m = /EXERC[ÍI]CIO\s*(?:DE\s*)?(20\d{2})/i.exec(pags.join(' '));
        if (!exercicio && m) exercicio = Number(m[1]);
      } catch { /* outro arquivo */ }
    }
    // Sem texto no PDF (foto/scan): a leitura do documento pelo CRM (_docReview: "declaração ORIGINAL do exercício 2026 (ano-calendário 2025)").
    if (!exercicio) {
      const [primeiro, ...resto] = norm(p.nome).split(' ');
      for (const r of Object.values((cf._docReview || {}) as Cf) as Cf[]) {
        if (!r || !/IMPOSTO|IRPF|DIRPF/.test(norm(r.tipo)) || (r.titular && !(norm(r.titular).includes(primeiro) && norm(r.titular).includes(resto[resto.length - 1] || primeiro)))) continue;
        const m = /exerc[íi]cio\s*(?:de\s*)?(20\d{2})/i.exec(String(r.observacao || ''));
        if (m && Number(m[1]) > exercicio) exercicio = Number(m[1]);
      }
    }
    out[p.cpf] = exercicio
      ? { isento: false, anoBase: String(exercicio - 1), exercicio: String(exercicio) }
      : { isento: false, anoBase: String(ano - 1), exercicio: String(ano), aviso: `não li o exercício na DIRPF de ${p.nome} — saiu ${ano} (ano base ${ano - 1}): conferir` };
  }
  return out;
}

/** Monta o DAMP de cada comprador pelo card. Erro em texto. */
export async function dadosDoDamp(leadId: string, accountId: string, hoje = new Date(Date.now() - 3 * 3600_000)): Promise<{ pessoas: DadosDamp[]; avisos: string[] } | string> {
  const l = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { customFields: true } });
  if (!l) return 'Lead não encontrado';
  const cf = (l.customFields || {}) as Cf;
  if (!String(cf.link_pasta_drive || '').trim()) return 'O card não tem a pasta do Drive';
  const st = (cf._siopiProposta || {}) as Cf;
  // Fabio 14/12: "o DAMP faz parte da documentação de quem financia pelo MCMV e NÃO vai usar FGTS" — o CRM só gera o DAMP OFF (MCMV sem FGTS na compra).
  // Com FGTS na compra, o DAMP sai do pedido do FGTS (nº da operação, contas), não deste formulário.
  const usaFgts = String(st.valores?.dados?.fgts || '') === 'S';
  const mcmv = /MCMV/i.test(`${st.complementar?.feito?.apolice || ''} ${st.sictdDocs?.dados?.modalidade || ''} ${st.sictd?.dados?.modalidade || ''}`);
  if (!mcmv) return 'o CRM só gera o DAMP OFF, que é de quem financia pelo MCMV sem usar o FGTS — a proposta deste card não é MCMV';
  if (usaFgts) return 'a proposta usa o FGTS na compra — o CRM só gera o DAMP OFF (MCMV sem FGTS); com FGTS o DAMP sai do pedido do FGTS';
  const cc = require('./caixa-cadastro.service') as typeof import('./caixa-cadastro.service');
  const ps = (cc.participantesDa(cf) as any[]).filter((p) => so(p.cpf).length === 11);
  if (!ps.length) return 'o card não tem os compradores com CPF (ficha de cadastro)';
  const cidadeImovel = await cidadeDoImovel(leadId, cf);
  if (!cidadeImovel) return 'não achei a cidade do imóvel (SIOPI, campos do card ou endereço) — é o município da ocupação no DAMP';
  const enderecoImovel = await enderecoCompleto(leadId, cf, cidadeImovel);
  if (!enderecoImovel) return 'não achei o endereço do imóvel no card';
  const valor = reais(st.valores?.dados?.compraVenda) || reais(st.imovel?.dados?.compraVenda) || reais(cf.valor_imovel);
  if (!valor) return 'não achei o valor de compra e venda (Valores do SIOPI ou valor do imóvel no card)';
  const { localDaAssinatura, textoDoLocal } = require('./endereco-imovel.service') as typeof import('./endereco-imovel.service');
  const local = textoDoLocal(await localDaAssinatura(leadId, cf, [])).toUpperCase();
  if (!local) return 'não achei a cidade/UF do cliente pro "Local" do DAMP';
  const ir = await irDosCompradores(accountId, cf, hoje);
  const avisos: string[] = [];
  const pessoas: DadosDamp[] = [];
  for (const p of ps) {
    const cpf = so(p.cpf);
    const nome = String(p.nome || '').toUpperCase().trim();
    const idade = idadeAnosMeses(String(p.nascimento || ''), hoje);
    if (!idade) return `${nome}: sem a data de nascimento na ficha`;
    const estadoCivil = String(p.estadoCivil || '').toUpperCase().trim();
    if (!estadoCivil) return `${nome}: sem o estado civil na ficha`;
    const casado = /CASAD/.test(norm(estadoCivil));
    const uniaoEstavel = !casado && /UNIAO|CONVIVENTE|COMPANHEIR/.test(norm(estadoCivil));
    if (uniaoEstavel) avisos.push(`${nome}: união estável — no "Sou …" saiu "${estadoCivil}"; confira o estado civil (solteiro/divorciado…) e a data da união`);
    if (casado && (vazio(p.regimeBens) || vazio(p.dataCasamento))) avisos.push(`${nome}: casado sem ${vazio(p.regimeBens) ? 'o regime' : 'a data do casamento'} na ficha — ficou em branco`);
    const pis = so(p.pis || cf[`pis_${p.ordem}`]);
    if (pis.length !== 11) avisos.push(`${nome}: sem o PIS — o campo ficou em branco`);
    const profissao = String(p.profissao || p.trabalho?.cargo || '').toUpperCase().trim();
    if (!profissao) avisos.push(`${nome}: sem a profissão na ficha — ficou em branco`);
    const residencia = !vazio(p.endereco?.cidade) ? cidadeUf(`${p.endereco.cidade}${vazio(p.endereco?.uf) ? '' : `/${p.endereco.uf}`}`) : local;
    const i = ir[cpf] || { isento: true, anoBase: String(hoje.getUTCFullYear() - 1), exercicio: String(hoje.getUTCFullYear()) };
    if (i.aviso) avisos.push(i.aviso);
    pessoas.push({
      ordem: Number(p.ordem) || pessoas.length + 1, nome, nascimento: String(p.nascimento).trim(), cpf: fmtCpf(cpf), pis: pis.length === 11 ? pis : '',
      estadoCivil, casado, uniaoEstavel, regime: String(p.regimeBens || '').toUpperCase(), dataCasamento: String(p.dataCasamento || '').trim(), dataUniao: uniaoEstavel ? String(p.dataCasamento || '').trim() : '',
      profissao, municipioOcupacao: cidadeImovel, residencia, anos: idade.anos, meses: idade.meses,
      ir: { isento: i.isento, anoBase: i.anoBase, exercicio: i.exercicio },
      enderecoImovel, valorCompraVenda: valor,
      enquadramento: mcmv ? 'CCFGTS' : 'SBPE', usaFgts,
      local, dia: String(hoje.getUTCDate()).padStart(2, '0'), mes: MESES[hoje.getUTCMonth()], ano: String(hoje.getUTCFullYear()),
    });
  }
  return { pessoas, avisos };
}

export const nomeDoDamp = (nome: string) => `DAMP MO29300 - ${norm(nome)}.pdf`;

/** Gera o DAMP de cada comprador e guarda na pasta FORMULARIOS (o anterior vai pra FORMULARIOS ANTIGOS). Devolve as chaves pra assinatura (damp:N). `previa`: só
 *  devolve os PDFs (nada vai pra pasta nem pro card). Erro em texto. */
export async function gerarDamp(accountId: string, leadId: string, opts: { por?: string; previa?: boolean } = {}): Promise<{ chaves: string[]; arquivos: string[]; avisos: string[]; pdfs?: { nome: string; base64: string }[] } | string> {
  const r = await dadosDoDamp(leadId, accountId);
  if (typeof r === 'string') return r;
  const l = await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true } });
  const link = String(((l?.customFields || {}) as Cf).link_pasta_drive || '').trim();
  const { preencherDocx, docxParaPdf } = await import('./mo30844.service');
  const google = await import('./google.service');
  const pasta = await google.createFolder(accountId, 'FORMULARIOS', google.extractFolderId(link));
  const modelo = fs.readFileSync(MODELO);
  const feitos: { ordem: number; nome: string; id: string }[] = [];
  const pdfs: { nome: string; base64: string }[] = [];
  for (const d of r.pessoas) {
    const { docx, campos } = await preencherDocx(modelo, valoresDoDamp(d));
    if (campos !== CAMPOS_DAMP) return `o modelo do DAMP mudou (${campos} campos, esperava ${CAMPOS_DAMP}) — não preenchi`;
    const nome = nomeDoDamp(d.nome);
    const pdf = await docxParaPdf(accountId, docx, nome);
    if (pdf.length < 1000 || pdf.subarray(0, 4).toString('latin1') !== '%PDF') return `o Drive não devolveu o PDF do DAMP de ${d.nome}`;
    if (opts.previa) { pdfs.push({ nome, base64: pdf.toString('base64') }); continue; }
    await google.arquivarFormulariosAntigos(accountId, pasta.id, nome).catch(() => 0);
    const up = await google.uploadFile(accountId, { name: nome, mimeType: 'application/pdf', parentId: pasta.id, data: pdf });
    feitos.push({ ordem: d.ordem, nome, id: up.id });
  }
  if (opts.previa) return { chaves: [], arquivos: pdfs.map((p) => p.nome), avisos: r.avisos, pdfs };
  const estado = JSON.stringify({ em: new Date().toISOString(), por: opts.por || null, arquivos: feitos, off: !r.pessoas[0]?.usaFgts });
  await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = jsonb_set(COALESCE("customFields", '{}'::jsonb), '{_caixaDamp}', ${estado}::jsonb, true) WHERE id = ${leadId}`;
  const linhas = r.pessoas.map((d) => `• ${d.nome}: ${d.estadoCivil}${d.casado ? ` (${d.regime || 'regime ?'})` : d.uniaoEstavel ? ' — mantenho união estável' : ' — NÃO mantenho união estável'} · ${d.profissao || 'profissão ?'} em ${d.municipioOcupacao} · reside em ${d.residencia} há ${d.anos} anos e ${d.meses} meses · ${d.ir.isento ? 'isento do IR' : 'DIRPF'} ano base ${d.ir.anoBase}/exercício ${d.ir.exercicio}`);
  const d0 = r.pessoas[0];
  await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `📄 DAMP (MO29300 v039)${d0.usaFgts ? '' : ' OFF'} preenchido${opts.por ? ` a pedido de ${opts.por}` : ''} e salvo na pasta FORMULARIOS — ${feitos.length > 1 ? 'cada comprador assina o seu' : 'o cliente precisa assinar'}:\n${linhas.join('\n')}\nImóvel: ${d0.enderecoImovel} · Aquisição de imóvel concluído R$ ${d0.valorCompraVenda} · ${d0.enquadramento === 'CCFGTS' ? 'CCFGTS/PMCMV (36 meses de FGTS: SIM; subsídio anterior: NÃO)' : 'SBPE com uso do FGTS'} · FGTS Futuro: NÃO · uso do FGTS: ${d0.usaFgts ? 'SIM (contas e nº da operação em branco pra equipe)' : 'NÃO'} · Não possuo imóvel · Não sou usufrutuário · ${d0.local}, ${d0.dia} de ${d0.mes} de ${d0.ano}${r.avisos.length ? `\n⚠️ ${r.avisos.join('\n⚠️ ')}` : ''}` } }).catch(() => {});
  return { chaves: feitos.map((f) => `damp:${f.ordem}`), arquivos: feitos.map((f) => f.nome), avisos: r.avisos };
}
