import { prisma } from '../lib/prisma';

/* ── DOCUMENTOS da proposta no SIOPI (Fabio 08/12: "precisamos finalizar a extensão"). O CRM monta o PLANO pela pasta do Drive (qual arquivo vai pra qual pessoa, em que
 * categoria/tipo da CAIXA), a IA lê a data de emissão (obrigatória na tela) e a extensão "SIOPI (A&F)" anexa um por um. Primeiro sempre SÓ CONFERE (preenche e sai sem gravar);
 * gravar usa exatamente o plano conferido e precisa da AUTENTICIDADE que a equipe escolher ("Conferido com o original" ou "Cliente se responsabiliza — MO30595"): é uma
 * declaração pra CAIXA, o CRM nunca escolhe. Um documento por tipo e por pessoa: dois contracheques viram um PDF só. Limite da tela: 4 MB por arquivo. */

type Cf = Record<string, any>;
const MODELO = 'claude-sonnet-5';
export const MAX_KB = 4096;
const norm = (s: unknown) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9 >.-]+/g, ' ').replace(/\s+/g, ' ').trim();
const DATA = /^\d{2}\/\d{2}\/\d{4}$/;

export type Pessoa = { nome: string; cpf: string; papel: 'COMPRADOR' | 'VENDEDOR'; emissaoId?: string | null; casado?: boolean };
/** `real` = nome do arquivo no Drive quando `name` foi trocado pelo do formulário que ele é (o organizador renomeia). `oque`/`quem` = lido DENTRO do arquivo. */
export type ArqPlano = { id: string; name: string; mimeType: string; size: number; path: string; createdTime: string; real?: string; oque?: string; quem?: string; motivo?: string; outraVersao?: boolean };
export type ItemPlano = { chave: string; cpf: string; pessoa: string; papel: string; categoria: string; tipo: string; noTipo: string; grupo: string; arquivos: { id: string; name: string; mimeType: string; size: number }[]; emissao: string | null; alertas: string[]; resultado?: string | null; erro?: string | null };
/** O que é cada arquivo da pasta (Fabio 08/12: "grava o que é cada documento para o CRM"). SE_PEDIR = tem tipo no SIOPI, mas só entra com `opcionais`. */
export type LinhaDoc = { id: string; arquivo: string; pasta: string; destino: 'VAI' | 'SE_PEDIR' | 'NAO_VAI' | 'NAO_SEI'; oque: string; quem: string; motivo?: string; chaves?: string[] };

/* ── TIPOS DO SIOPI (lidos na tela Novo Documento em 08/12, proposta Nato Digital) ──
 * Por PESSOA: dossiê do comprador 7609, do vendedor PF 7611. Estado civil do comprador e endereço não têm tipo no dossiê:
 * usam as categorias gerais 16 e 249. Outros tipos do dossiê, que nascem na CAIXA e não na pasta: 10696 avaliação do tomador, 10704/10720 CONRES, 10714 parecer jurídico.
 * Vendedor EMPRESA 7612 (a equipe anexa; a extensão só conhece participante com CPF): 10721 cartão CNPJ, 10722 certidão da junta, 10723 CRF do FGTS, 10724 documento
 * constitutivo, 10725 identificação do representante. Fora do dossiê existem 92 CND trabalhista, 279 CND INSS e 7553 negativa do cadastro: só se a CAIXA cobrar.
 * Na OPERAÇÃO (tabela "Operação", sem pessoa): MO30844 = 7742/10864, MO30595 = 7350/10414 e os opcionais de OPERACAO.
 * "Documentos do Imóvel": NADA é anexado ali. A matrícula e o laudo entram sozinhos pela OS da vistoria. "Outros Documentos" só lista os substituídos/excluídos. */
type Regra = { grupo: string; re: RegExp; categoria: string; tipo: string; noTipo: string; casal?: boolean; pasta?: RegExp; soUltimo?: boolean; opcional?: boolean };
const ID_RE = /^(CNH|RG|CIN|IDENTIDADE|CARTEIRA (DE IDENTIDADE|NACIONAL|FUNCIONAL)|PASSAPORTE)\b/;
const ASSINADOS = /FORMULARIOS ASSINADOS$/;
const COMPRADOR: Regra[] = [
  { grupo: 'identidade', re: ID_RE, categoria: '7609', tipo: '10702', noTipo: 'Documento de identificacao proponente' },
  { grupo: 'ficha', re: /^FICHA CADASTRAL CAIXA/, pasta: ASSINADOS, categoria: '7609', tipo: '10703', noTipo: 'Ficha Cadastro', soUltimo: true },
  { grupo: 'renda', re: /^(CONTRACHEQUE|HOLERITE|NOTA FISCAL|EXTRATO(?! (DO |DE )?FGTS)|PRO ?LABORE|DECORE|COMPROVANTE DE RENDA|HISTORICO INSS)/, categoria: '7609', tipo: '10699', noTipo: 'Comprovante de renda' },
  { grupo: 'ir', re: /^(RECIBO )?(DO |DE )?(IMPOSTO DE RENDA|IRPF|DECLARACAO DE IMPOSTO)/, categoria: '7609', tipo: '10701', noTipo: 'Declaracao de Imposto de Renda PF' },
  { grupo: 'estado civil', re: /^CERTIDAO DE CASAMENTO/, categoria: '16', tipo: '58', noTipo: 'Cópia da certidão de casamento', casal: true },
  { grupo: 'estado civil', re: /^AVERBACAO/, categoria: '16', tipo: '58', noTipo: 'Cópia da certidão de casamento' }, // verso da certidão (divórcio, óbito): junta com ela num PDF
  { grupo: 'estado civil', re: /^CERTIDAO DE NASCIMENTO/, categoria: '16', tipo: '57', noTipo: 'Cópia da certidão de nascimento' },
  { grupo: 'estado civil', re: /^(ESCRITURA|CERTIDAO|DECLARACAO) (PUBLICA )?(DE )?UNIAO ESTAVEL/, categoria: '16', tipo: '11055', noTipo: 'União estável reconhecida em cartório', casal: true },
  { grupo: 'residência', re: /^COMPROVANTE DE (RESIDENCIA|ENDERECO)/, categoria: '249', tipo: '275', noTipo: 'Comprovante de Endereço' },
  // Opcionais: a equipe pede em `opcionais`. Conta e cartão são contratados no Caixa Aqui; FGTS só quando entra na compra.
  { grupo: 'conta', re: /^PROPOSTA ABERTURA DE CONTA/, pasta: ASSINADOS, categoria: '7099', tipo: '10144', noTipo: 'Formulário Conta Corrente assinado', soUltimo: true, opcional: true },
  { grupo: 'cartão', re: /^PROPOSTA CARTAO DE CREDITO/, pasta: ASSINADOS, categoria: '7098', tipo: '10143', noTipo: 'Formulário Cartão de Crédito assinado', soUltimo: true, opcional: true },
  { grupo: 'ctps', re: /^CTPS\b/, categoria: '7717', tipo: '10835', noTipo: 'CTPS', opcional: true },
  { grupo: 'seguro', re: /^(MO ?30\.?825|PROPOSTA (DE )?SEGURO)/, categoria: '8103', tipo: '11480', noTipo: 'Proposta de seguro habitacional (MO30825)', opcional: true },
  { grupo: 'fgts', re: /^(DAMP|MO ?29300)/, pasta: ASSINADOS, categoria: '7609', tipo: '10700', noTipo: 'DAMP Eletrônico/MO29300', soUltimo: true, opcional: true }, // o que o CRM gerou e voltou assinado (14/12)
  { grupo: 'fgts', re: /^(DAMP|MO ?29300)/, categoria: '7609', tipo: '10700', noTipo: 'DAMP Eletrônico/MO29300', opcional: true },
  { grupo: 'fgts', re: /^AUTORIZACAO (DE )?(MOVIMENTACAO|FGTS|SAQUE)/, categoria: '7609', tipo: '10695', noTipo: 'Autorização de movimentação da conta vinculada FGTS', opcional: true },
];
const VENDEDOR: Regra[] = [
  { grupo: 'identidade', re: ID_RE, categoria: '7611', tipo: '10718', noTipo: 'Documento identificacao vendedor PF' },
  { grupo: 'estado civil', re: /^CERTIDAO DE CASAMENTO|^(ESCRITURA|CERTIDAO|DECLARACAO) (PUBLICA )?(DE )?UNIAO ESTAVEL/, categoria: '7611', tipo: '10715', noTipo: 'Comprovante de estado civil e regime de bens', casal: true },
  { grupo: 'estado civil', re: /^(CERTIDAO DE NASCIMENTO|AVERBACAO)/, categoria: '7611', tipo: '10715', noTipo: 'Comprovante de estado civil e regime de bens' },
  { grupo: 'pacto', re: /^(PACTO|ESCRITURA (PUBLICA )?(DE )?PACTO)/, categoria: '7611', tipo: '10719', noTipo: 'Pacto Antenupcial dos Vendedores', casal: true },
  { grupo: 'descendentes', re: /^DECLARACAO (DE )?(CONSENTIMENTO|ANUENCIA)/, categoria: '7611', tipo: '10716', noTipo: 'Declaração de consentimento e anuência dos descendentes' },
  { grupo: 'herdeiros', re: /^DECLARACAO .*HERDEIROS/, categoria: '7611', tipo: '10717', noTipo: 'Declaração do vendedor com informação dos herdeiros' },
];
const OPERACAO: Regra[] = [
  { grupo: 'mo30844', re: /^MO ?30\.?844/, pasta: ASSINADOS, categoria: '7742', tipo: '10864', noTipo: 'MO30844 - Formulário Cliente Habitação', soUltimo: true },
  { grupo: 'mo30595', re: /^MO ?30\.?595/, pasta: ASSINADOS, categoria: '7350', tipo: '10414', noTipo: 'Declaração - Autenticidade - MO 30.595', soUltimo: true },
  // Têm tipo, mas a tela não exige: entram só quando a equipe pede (certidão mais nova que a da vistoria, por exemplo).
  { grupo: 'certidão de ônus', re: /^CERTIDAO (DE )?ONUS/, categoria: '2031', tipo: '5031', noTipo: 'Certidão de Ônus', soUltimo: true, opcional: true },
  { grupo: 'matrícula', re: /^(MATRICULA|CERTIDAO (DE )?(INTEIRO TEOR|MATRICULA))/, categoria: '2149', tipo: '10077', noTipo: 'Certidão Atualizada de Inteiro Teor', soUltimo: true, opcional: true },
  { grupo: 'cnd iptu', re: /^CND IPTU/, categoria: '7677', tipo: '10794', noTipo: 'CND Municipal', soUltimo: true, opcional: true },
  { grupo: 'dps', re: /^(DPS|DECLARACAO (PESSOAL )?(DE )?SAUDE)/, categoria: '2069', tipo: '5069', noTipo: 'DPS Seguradora', opcional: true },
  { grupo: 'termo sbpe', re: /^TERMO (DE )?CIENCIA/, categoria: '7133', tipo: '10181', noTipo: 'Termo de Ciência SBPE', soUltimo: true, opcional: true },
  { grupo: 'recursos próprios', re: /^DECLARACAO (DE )?ORIGEM/, categoria: '7130', tipo: '10178', noTipo: 'Declaração de origem de recursos próprios', soUltimo: true, opcional: true },
  { grupo: 'débito em conta', re: /^AUTORIZACAO (PARA |DE )?DEBITO/, categoria: '7132', tipo: '10180', noTipo: 'Autorização para débito em conta', soUltimo: true, opcional: true },
];
const POR_QUE: Record<string, string> = { conta: 'a conta é aberta no Caixa Aqui', cartão: 'o cartão é contratado no Caixa Aqui', fgts: 'só com FGTS na compra ou MCMV (DAMP OFF)', matrícula: 'a da vistoria já entra sozinha pela OS', 'certidão de ônus': 'a da vistoria já entra sozinha pela OS' };

// O que NÃO é anexado nos Documentos da proposta, e por quê. A ordem importa: a primeira que casar vale.
const NAO_VAI: { re: RegExp; pasta?: RegExp; oque: string; motivo: string }[] = [
  { pasta: /^FORMULARIOS$/, re: /^FICHA CADASTRAL CAIXA/, oque: 'Ficha cadastral sem assinatura', motivo: 'vai a assinada' },
  { pasta: /^FORMULARIOS$/, re: /^MO ?30\.?844/, oque: 'MO30844 (forma de pagamento) sem assinatura', motivo: 'só vai assinado' },
  { pasta: /^FORMULARIOS$/, re: /^MO ?30\.?595/, oque: 'MO30595 (autenticidade) sem assinatura', motivo: 'só vai assinado' },
  { pasta: /^FORMULARIOS$/, re: /^PROPOSTA (ABERTURA DE CONTA|CARTAO DE CREDITO) CAIXA/, oque: 'Proposta da conta/cartão sem assinatura', motivo: 'original pra assinar' },
  { re: /^LAUDO VISTORIA CAIXA/, oque: 'Laudo da vistoria da CAIXA', motivo: 'já entra sozinho pela OS da vistoria' },
  { re: /^BOLETO TAXA VISTORIA CAIXA/, oque: 'Boleto da taxa da vistoria', motivo: 'só pagamento' },
  { re: /^(CAPA|GUIA|NOTIFICACAO) IPTU|^CERTIDAO DE CADASTRO IMOBILIARIO/, oque: 'IPTU/cadastro do imóvel na prefeitura', motivo: 'não tem tipo na proposta; a certidão que vale é a CND IPTU' },
  { re: /^(CERTIDOES? NEGATIVAS?|CND (FEDERAL|FAZENDA)|CNDT|CERTIDAO (JUSTICA|CIVEL|CRIMINAL|TRABALHISTA|NEGATIVA))/, oque: 'Certidões negativas da pessoa', motivo: 'fora do dossiê da CAIXA, só se ela cobrar' },
  { re: /^CPF\b/, oque: 'CPF', motivo: 'o documento de identificação já vale' },
  { re: /^EXTRATO (DO |DE )?FGTS/, oque: 'Extrato do FGTS', motivo: 'com FGTS na compra vai o DAMP, não o extrato' },
  { re: /^(CONTRATO SOCIAL|CARTAO CNPJ|DEFIS|PGDAS)/, oque: 'Documento da empresa', motivo: 'só no dossiê de vendedor empresa, que a equipe anexa' },
  { re: /^(SALDO DEVEDOR|DESCRITIVO DA PARCELA)/, oque: 'Saldo/parcelas do financiamento atual', motivo: 'só serve pro cálculo' },
  { re: /^(SIMULACAO|EVOLUCAO)/, oque: 'Simulação', motivo: 'só do cliente' },
  { re: /^DECLARACAO .*(PRIMEIRA|1A?) AQUISICAO/, oque: 'Declaração de 1ª aquisição', motivo: 'vai pro cartório' },
  { re: /^DOSSIE DIGITAL/, oque: 'Dossiê Digital montado pelo CRM', motivo: 'é o próprio arquivo que vai pro SIOPI' },
];

/** De quem é o arquivo, pelo nome ("CNH JOAO PEDRO.pdf"): os dois primeiros nomes; só o primeiro quando ninguém mais do grupo o tem. Pura. */
export function donoDoArquivo(nomeArquivo: string, pessoas: Pessoa[]): Pessoa | null {
  const n = ` ${norm(nomeArquivo).replace(/\.(PDF|JPE?G|PNG)$/, '').replace(/[.>-]/g, ' ').replace(/\s+/g, ' ')} `;
  const partes = (p: Pessoa) => norm(p.nome).split(' ');
  const dois = pessoas.filter((p) => partes(p).length > 1 && n.includes(` ${partes(p).slice(0, 2).join(' ')} `));
  if (dois.length) return dois.length === 1 ? dois[0] : null;
  const um = pessoas.filter((p) => n.includes(` ${partes(p)[0]} `));
  return um.length === 1 && pessoas.filter((p) => partes(p)[0] === partes(um[0])[0]).length === 1 ? um[0] : null;
}

const FORMATO = /^(application\/pdf|image\/(jpeg|png))$/i;
const curto = (p: Pessoa) => { const x = p.nome.split(' '); return x.slice(0, /^(JOAO|JOSE|MARIA|ANA|LUIZ|LUIS|ROSA)$/.test(norm(x[0])) ? 2 : 1).join(' '); };

function oQueFalta(itens: ItemPlano[], pessoas: Pessoa[]): string[] {
  const faltando: string[] = [];
  for (const p of pessoas) for (const g of p.papel === 'COMPRADOR' ? ['identidade', 'ficha', 'estado civil'] : ['identidade', 'estado civil']) {
    if (!itens.some((i) => i.cpf === p.cpf && i.grupo === g)) faltando.push(`${g === 'ficha' ? 'ficha cadastral assinada' : g} de ${p.nome}`);
  }
  if (!itens.some((i) => i.papel === 'COMPRADOR' && (i.grupo === 'renda' || i.grupo === 'ir'))) faltando.push('comprovante de renda dos compradores');
  if (!itens.some((i) => i.grupo === 'residência')) faltando.push('comprovante de residência dos compradores');
  if (!itens.some((i) => i.grupo === 'mo30844')) faltando.push('MO30844 (forma de pagamento) assinado pelos compradores');
  return faltando;
}

/** Plano dos documentos pela lista da pasta do Drive e o que é CADA arquivo dela. `opcionais` = grupos que a equipe pediu ("cnd iptu", "matrícula", "fgts"…). Pura. */
export function planoDeDocumentos(arquivos: ArqPlano[], pessoas: Pessoa[], opcionais: string[] = []): { itens: ItemPlano[]; faltando: string[]; lista: LinhaDoc[]; antigos: number } {
  const itens: ItemPlano[] = []; const lista: LinhaDoc[] = [];
  const antigo = (a: ArqPlano) => /ANTIGO/.test(norm(a.path)) || /^ANTIGO\b/.test(norm(a.name));
  const pedidos = opcionais.map(norm);
  for (const a of arquivos.filter((x) => !antigo(x)).sort((x, y) => x.createdTime.localeCompare(y.createdTime))) {
    const n = norm(a.name); const pasta = norm(a.path); const casa = (r: { re: RegExp; pasta?: RegExp }) => r.re.test(n) && (!r.pasta || r.pasta.test(pasta));
    const linha = { id: a.id, arquivo: a.real || a.name, pasta: a.path || 'raiz' };
    const papel = /^VENDEDOR/.test(pasta) ? 'VENDEDOR' : /^COMPRADOR/.test(pasta) || ASSINADOS.test(pasta) ? 'COMPRADOR' : null;
    const grupo = papel ? pessoas.filter((p) => p.papel === papel) : pessoas;
    const dono = donoDoArquivo(a.name, grupo);
    const quem = a.quem || (dono ? curto(dono) : '');
    // Lido dentro do arquivo: cópia de formulário que não é a que vale.
    if (a.oque) { lista.push({ ...linha, destino: 'NAO_VAI', oque: a.oque, quem, motivo: a.motivo }); continue; }
    const daPessoa = papel ? (papel === 'COMPRADOR' ? COMPRADOR : VENDEDOR).find((r) => casa(r) && (r.pasta || !ASSINADOS.test(pasta))) : undefined;
    const r = daPessoa || OPERACAO.find(casa);
    if (!r) {
      const x = NAO_VAI.find(casa);
      lista.push(x ? { ...linha, destino: 'NAO_VAI', oque: x.oque, quem: quem || (/^IMOVEL/.test(pasta) ? 'imóvel' : ''), motivo: x.motivo } : { ...linha, destino: 'NAO_SEI', oque: 'não sei o que é', quem });
      continue;
    }
    if (r.opcional && !pedidos.includes(norm(r.grupo))) { lista.push({ ...linha, destino: 'SE_PEDIR', oque: `${r.noTipo} (${r.categoria}/${r.tipo})`, quem: quem || (daPessoa ? '' : 'imóvel'), motivo: POR_QUE[r.grupo] || 'só se a CAIXA pedir' }); continue; }
    // Certidão de casamento/pacto vale pros dois do casal (a leitura tira quem não está nela).
    const deDois = !!r.casal && grupo.length === 2;
    const ps = !daPessoa ? [null] : deDois ? grupo : dono ? [dono] : grupo.length === 1 ? grupo : [];
    if (!ps.length) { lista.push({ ...linha, destino: 'NAO_SEI', oque: `${r.noTipo}, mas não sei de quem é`, quem: '' }); continue; }
    if (!FORMATO.test(a.mimeType)) { lista.push({ ...linha, destino: 'NAO_VAI', oque: r.noTipo, quem, motivo: 'o arquivo não é PDF, JPG nem PNG: converter' }); continue; }
    const f = { id: a.id, name: linha.arquivo, mimeType: a.mimeType, size: a.size, ...(a.outraVersao ? { outraVersao: true } : {}) }; const chaves: string[] = [];
    for (const p of ps) {
      const chave = `${p ? `${p.cpf.slice(0, 3)}${p.cpf.slice(9)}` : 'op'}-${r.tipo}`; chaves.push(chave);
      const ja = itens.find((x) => x.chave === chave);
      if (!ja) { itens.push({ chave, cpf: p?.cpf || '', pessoa: p?.nome || 'Operação', papel: p ? p.papel : 'OPERACAO', categoria: r.categoria, tipo: r.tipo, noTipo: r.noTipo, grupo: r.grupo, arquivos: [f], emissao: null, alertas: [] }); continue; }
      // Outra VERSÃO do mesmo formulário (FC com e sem PIS — Fabio 14/12) não é "a mais nova": vão as duas.
      if (!r.soUltimo || f.outraVersao || ja.arquivos.some((x: any) => x.outraVersao)) { ja.arquivos.push(f); continue; }
      for (const v of lista.filter((l) => l.chaves?.includes(chave))) { v.destino = 'NAO_VAI'; v.motivo = 'tem uma mais nova na pasta'; delete v.chaves; }
      ja.arquivos = [f];
    }
    lista.push({ ...linha, destino: 'VAI', oque: `${r.noTipo} (${r.categoria}/${r.tipo})`, quem: daPessoa ? ps.map((p) => curto(p!)).join(' e ') : r.opcional ? quem || 'imóvel' : pessoas.filter((p) => p.papel === 'COMPRADOR').map(curto).join(' e '), chaves });
  }
  return { itens, faltando: oQueFalta(itens, pessoas), lista, antigos: arquivos.filter(antigo).length };
}

const TITULOS: [LinhaDoc['destino'], string][] = [['VAI', '📤 VAI NO DOSSIÊ DIGITAL'], ['SE_PEDIR', '📁 SÓ SE A CAIXA PEDIR'], ['NAO_VAI', '🚫 NÃO VAI'], ['NAO_SEI', '❓ NÃO SEI O QUE É']];
/** Texto da nota: arquivo → o que é → de quem, por destino. `status` = resultado da conferência por chave. Pura. */
export function textoDaLista(lista: LinhaDoc[], antigos: number, status: (chaves: string[]) => string): string {
  const blocos = TITULOS.map(([d, t]) => { const ls = lista.filter((l) => l.destino === d); return ls.length ? `${t}\n${ls.map((l) => `• ${l.arquivo} → ${l.oque}${l.quem ? ` → ${l.quem}` : ''}${l.motivo ? ` (${l.motivo})` : ''}${l.chaves ? status(l.chaves) : ''}`).join('\n')}` : ''; }).filter(Boolean);
  return `O que é cada arquivo da pasta (arquivo → o que é → de quem):\n\n${blocos.join('\n\n')}${antigos ? `\n\n${antigos} arquivo(s) antigo(s), já trocados, ficaram de fora.` : ''}`;
}

/** Compradores e vendedores da proposta, com a emissão da identidade que a ficha já tem. */
export function pessoasDosDocumentos(cf: Cf): Pessoa[] {
  const cc = require('./caixa-cadastro.service') as typeof import('./caixa-cadastro.service');
  const { vendedoresDaFicha } = require('./caixa-vendedores.service') as typeof import('./caixa-vendedores.service');
  const mk = (papel: Pessoa['papel']) => (p: any): Pessoa => ({ nome: String(p.nome || '').trim(), cpf: String(p.cpf || '').replace(/\D/g, ''), papel, emissaoId: DATA.test(String(p.identidade?.emissao || '')) ? p.identidade.emissao : null });
  return [...cc.participantesDa(cf).map(mk('COMPRADOR')), ...vendedoresDaFicha(cf).map(mk('VENDEDOR'))].filter((p) => p.cpf.length === 11 && p.nome).filter((p, i, a) => a.findIndex((q) => q.cpf === p.cpf) === i);
}

const SYSTEM = `Você lê UM documento de um processo de financiamento imobiliário e devolve só um JSON: {"dataEmissao":"dd/mm/aaaa" ou null,"titulares":["NOME COMPLETO"],"legivel":true|false,"oque":"o que é, em até 8 palavras, sem números de documento ou conta"}.
dataEmissao = a data em que ESTE documento foi emitido: CNH/RG/CIN = data de emissão/expedição (nunca nascimento, validade ou 1ª habilitação); certidão de casamento/nascimento = a data em que a certidão foi expedida pelo cartório (no fim, perto da assinatura), nunca a do casamento; contracheque = data de pagamento/emissão impressa ou, sem ela, o último dia do mês de referência; nota fiscal = data de emissão; imposto de renda = data da entrega/transmissão do recibo; conta de consumo = data de emissão; formulário assinado = data da assinatura. Não achou escrita no documento = null: nunca deduza nem invente.
titulares = de quem é o documento (certidão de casamento: os dois cônjuges). legivel = false quando não dá pra ler.`;

/** Dia da última assinatura digital do PDF (/M do dicionário da assinatura). Formulário assinado: vale ela, a IA confundia com a data impressa (Fernanda 08/12: 01/11 × 23/11). Pura. */
export function dataDaAssinatura(buf: Buffer): string | null {
  const s = buf.toString('latin1');
  if (!s.includes('/ByteRange')) return null;
  const d = [...s.matchAll(/\/M\s*\(D:(20\d{2})(\d{2})(\d{2})/g)].map((m) => `${m[1]}${m[2]}${m[3]}`).sort().pop();
  return d ? `${d.slice(6)}/${d.slice(4, 6)}/${d.slice(0, 4)}` : null;
}
const FORMULARIOS = ['ficha', 'mo30844', 'mo30595', 'conta', 'cartão'];

async function lerDocumento(accountId: string, f: { id: string; mimeType: string }, formulario = false): Promise<{ dataEmissao: string | null; titulares: string[]; legivel: boolean; oque: string } | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return null;
  const google = await import('./google.service');
  const buf = await google.downloadDriveFile(accountId, f.id, f.mimeType);
  const data = buf.toString('base64');
  const bloco = f.mimeType === 'application/pdf' ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } } : { type: 'image', source: { type: 'base64', media_type: f.mimeType, data } };
  for (let t = 0; t < 2; t++) {
    const res = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }, body: JSON.stringify({ model: MODELO, max_tokens: 1500, system: SYSTEM, messages: [{ role: 'user', content: [bloco, { type: 'text', text: 'Leia o documento e devolva o JSON.' }] }] }) }).catch(() => null);
    if (!res || !res.ok) { console.error('[SIOPI documentos] Anthropic', res?.status); continue; }
    const j = (await res.json()) as { content: { type: string; text?: string }[] };
    try {
      const o = JSON.parse((j.content?.find((b) => b.type === 'text')?.text || '').match(/\{[\s\S]*\}/)?.[0] || '');
      return { dataEmissao: (formulario && dataDaAssinatura(buf)) || (DATA.test(String(o.dataEmissao || '')) ? o.dataEmissao : null), titulares: Array.isArray(o.titulares) ? o.titulares.map(String).slice(0, 4) : [], legivel: o.legivel !== false, oque: String(o.oque || '').replace(/\d{4,}/g, '…').slice(0, 80) };
    } catch { /* JSON cortado: tenta de novo */ }
  }
  return null;
}

const ord = (d: string) => d.split('/').reverse().join('');
/** Formulário da CAIXA reconhecido por DENTRO (texto + assinatura do gov.br): o organizador troca o nome (Fernanda 26/11: a ficha assinada virou "AUTORIZACAO SCR BACEN …" em
 *  COMPRADOR). Vale como assinado pelo id guardado na conferência da assinatura ou, sem cópia guardada, com a assinatura de todos que precisam. Outra cópia = só diz o que é. */
async function reconhecerFormularios(accountId: string, cf: Cf, lista: ArqPlano[], pessoas: Pessoa[]): Promise<ArqPlano[]> {
  const { paginasDoPdf, qualFormulario, assinaturasComPagina, assinou } = await import('./caixa-assinaturas.service');
  const google = await import('./google.service');
  const guardados = (cf._caixaAssinaturas?.assinados || {}) as Record<string, any>;
  const porId = new Map(Object.values(guardados).filter((a) => a?.arquivoId && a?.nome).map((a) => [String(a.arquivoId), String(a.nome)]));
  const compradores = pessoas.filter((p) => p.papel === 'COMPRADOR');
  const temGuardado = (chave: string, p?: Pessoa) => Object.entries(guardados).some(([k, v]) => k.split(':')[0] === chave && lista.some((x) => x.id === v?.arquivoId) && (!p || norm(v?.nome).includes(norm(p.nome))));
  const TITULO: Record<string, string> = { ficha: 'Ficha cadastral CAIXA', conta: 'Proposta de abertura de conta', cartao: 'Proposta do cartão de crédito', mo30844: 'MO30844 (forma de pagamento)', damp: 'DAMP (MO29300)' };
  const ASSINADO = 'FORMULARIOS > FORMULARIOS ASSINADOS';
  return Promise.all(lista.map(async (a): Promise<ArqPlano> => {
    if (porId.has(a.id)) return { ...a, name: porId.get(a.id)!, real: a.name, path: ASSINADO };
    const n = norm(a.name);
    if (a.mimeType !== 'application/pdf' || !/^COMPRADOR/.test(norm(a.path)) || !/^(AUTORIZACAO|CADASTRO|PROPOSTA|FICHA|FORMULARIO|MO ?30|DADOS CADASTRAIS|DOCUMENTO NAO)/.test(n)) return a;
    try {
      const buf = await google.downloadDriveFile(accountId, a.id, a.mimeType);
      const q = qualFormulario((await paginasDoPdf(buf)).join(' '));
      if (!q) return a;
      const assin = await assinaturasComPagina(buf);
      const p = q.chave === 'ficha' || q.chave === 'damp' ? compradores.find((x) => x.cpf === q.cpf) : undefined;
      const por = compradores.filter((x) => assinou(assin, x));
      const precisam = q.chave === 'mo30844' ? compradores : p ? [p] : [];
      // FC assinada de quem já tem a conferida, mas com OUTRO PIS (Windson 14/12: a ficha refeita só pra incluir o PIS): é outra versão, não cópia — vão as duas.
      if (q.chave === 'ficha' && p && por.includes(p) && temGuardado('ficha', p)) {
        const g = Object.entries(guardados).find(([k, v]) => k.split(':')[0] === 'ficha' && lista.some((x) => x.id === v?.arquivoId) && norm(v?.nome).includes(norm(p.nome)));
        const gq = g && g[1].arquivoId !== a.id ? qualFormulario((await paginasDoPdf(await google.downloadDriveFile(accountId, String(g[1].arquivoId), 'application/pdf'))).join(' ')) : null;
        if (gq && gq.chave === 'ficha' && (gq.pis || '') !== (q.pis || '')) return { ...a, real: a.name, path: ASSINADO, name: `FICHA CADASTRAL CAIXA - ${p.nome} - ${q.pis ? 'COM' : 'SEM'} PIS.pdf`, quem: curto(p), outraVersao: true };
      }
      if (precisam.length && precisam.every((x) => por.includes(x)) && !temGuardado(q.chave, p)) return { ...a, real: a.name, path: ASSINADO, name: q.chave === 'ficha' ? `FICHA CADASTRAL CAIXA - ${p!.nome}.pdf` : q.chave === 'damp' ? `DAMP MO29300 - ${p!.nome}.pdf` : 'MO30844 AUTORIZACAO FORMA DE PAGAMENTO CAIXA.pdf', quem: precisam.map(curto).join(' e ') };
      const todos = precisam.length > 0 && precisam.every((x) => por.includes(x));
      return { ...a, oque: `${TITULO[q.chave]} — ${!assin.length ? 'sem assinatura digital' : `assinatura de ${por.map(curto).join(' e ') || 'outra pessoa'}`}`, quem: p ? curto(p) : por.map(curto).join(' e '), motivo: temGuardado(q.chave, p) ? 'cópia; vale a que o CRM já conferiu' : precisam.length && !todos ? 'só vai com a assinatura de todos' : 'conta e cartão são no Caixa Aqui' };
    } catch (e: any) { console.error('[SIOPI documentos] formulário', a.name, e?.message); return a; }
  }));
}

/** Monta o plano lendo a pasta e os documentos. `emissoes` = datas que a equipe informou (por chave), mandam em tudo. */
export async function montarPlano(accountId: string, cf: Cf, emissoes: Record<string, string> = {}, opcionais: string[] = []): Promise<ReturnType<typeof planoDeDocumentos>> {
  const { extractFolderId } = await import('./google.service');
  const { listar } = await import('./drive-de-fora.service');
  const pessoas = pessoasDosDocumentos(cf);
  const arquivos = await reconhecerFormularios(accountId, cf, await listar(accountId, extractFolderId(String(cf.link_pasta_drive || ''))), pessoas);
  const plano = planoDeDocumentos(arquivos, pessoas, opcionais);
  const hoje = ord(new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }));
  // O que o CRM não conhece também é lido, só pra dar a pista na nota (nunca entra no plano).
  const semRegra = plano.lista.filter((l) => l.destino === 'NAO_SEI').map((l) => ({ l, f: arquivos.find((a) => a.id === l.id)! })).filter((x) => FORMATO.test(x.f.mimeType)).slice(0, 12);
  const arqs = [...new Map([...plano.itens.flatMap((i) => i.arquivos), ...semRegra.map((x) => x.f)].map((f) => [f.id, f])).values()];
  const lidos = new Map<string, Awaited<ReturnType<typeof lerDocumento>>>();
  for (let i = 0; i < arqs.length; i += 4) await Promise.all(arqs.slice(i, i + 4).map(async (f) => { lidos.set(f.id, await lerDocumento(accountId, f, plano.itens.some((i) => FORMULARIOS.includes(i.grupo) && i.arquivos.some((x) => x.id === f.id))).catch((e) => { console.error('[SIOPI documentos]', f.name, e?.message); return null; })); }));
  for (const { l, f } of semRegra) { const o = lidos.get(f.id); if (o?.oque) l.motivo = `pela leitura parece: ${o.oque}${o.titulares.length ? `, de ${o.titulares.join(' e ')}` : ''}`; }
  // Certidão "do casal" que não traz a pessoa (compradores que não são casados entre si): sai dela.
  const eDela = (titulares: string[], p: Pessoa) => titulares.some((t) => norm(t).split(' ')[0] === norm(p.nome).split(' ')[0]);
  for (const linha of plano.lista.filter((x) => (x.chaves || []).length > 1)) {
    const tit = lidos.get(linha.id)?.titulares || [];
    const donos = plano.itens.filter((i) => linha.chaves!.includes(i.chave)).map((it) => ({ it, p: pessoas.find((x) => x.cpf === it.cpf)! }));
    const dentro = donos.filter((d) => eDela(tit, d.p));
    if (!dentro.length || dentro.length === donos.length) continue;
    for (const { it } of donos.filter((d) => !dentro.includes(d))) it.arquivos = it.arquivos.filter((f) => f.id !== linha.id);
    linha.chaves = dentro.map((d) => d.it.chave); linha.quem = dentro.map((d) => curto(d.p)).join(' e ');
  }
  plano.itens = plano.itens.filter((i) => i.arquivos.length);
  plano.faltando = oQueFalta(plano.itens, pessoas);
  for (const it of plano.itens) {
    const ls = it.arquivos.map((f) => ({ f, l: lidos.get(f.id) || null }));
    const p = pessoas.find((x) => x.cpf === it.cpf);
    const datas = ls.map((x) => x.l?.dataEmissao).filter((d): d is string => !!d && ord(d) <= hoje).sort((a, b) => ord(b).localeCompare(ord(a)));
    const daFicha = it.grupo === 'identidade' ? p?.emissaoId || null : null;
    it.emissao = DATA.test(String(emissoes[it.chave] || '')) ? emissoes[it.chave] : datas[0] || daFicha;
    if (!emissoes[it.chave] && daFicha && datas[0] && daFicha !== datas[0]) it.alertas.push(`emissão: li ${datas[0]} no documento e a ficha diz ${daFicha}`);
    if (!it.emissao) it.alertas.push('sem a data de emissão (informe a data)');
    for (const { f, l } of ls) {
      if (!l) it.alertas.push(`não consegui ler ${f.name}`);
      else if (!l.legivel) it.alertas.push(`${f.name} está difícil de ler`);
      else if (p && l.titulares.length && !eDela(l.titulares, p)) it.alertas.push(`${f.name} parece ser de ${l.titulares.join(' e ')}`);
    }
  }
  return plano;
}

/** Arquivo do item do plano pra extensão anexar (vários do mesmo tipo = um PDF só). Só arquivos que estão no plano do card. */
export async function arquivoDoPlano(accountId: string, leadId: string, chave: string): Promise<{ nome: string; mimeType: string; base64: string } | null> {
  const l = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { customFields: true } });
  const it = ((((l?.customFields || {}) as Cf)._siopiProposta?.documentos?.plano || []) as ItemPlano[]).find((x) => x.chave === chave);
  if (!it?.arquivos?.length) return null;
  const google = await import('./google.service');
  // Dossiê Digital sobe com o próprio nome ("DOSSIE DIGITAL_NOME_Nº PROPOSTA_CPF"), não o do tipo (Fabio 09/12, print da tela: "DOSSIE DIGITAL HABITACIONAL OPERACAO.pdf").
  if (it.grupo === 'dossiê') { const f = it.arquivos[0]; return { nome: f.name, mimeType: f.mimeType, base64: (await (await import('./google.service')).downloadDriveFile(accountId, f.id, f.mimeType)).toString('base64') }; }
  const nome = norm(`${it.noTipo.slice(0, 40)} ${it.pessoa.split(' ').slice(0, 2).join(' ')}`).replace(/[>.]/g, ' ');
  const bufs: { b: Buffer; m: string }[] = [];
  for (const f of it.arquivos) bufs.push({ b: await google.downloadDriveFile(accountId, f.id, f.mimeType), m: f.mimeType });
  if (bufs.length === 1) return { nome: `${nome}.${bufs[0].m === 'application/pdf' ? 'pdf' : bufs[0].m === 'image/png' ? 'png' : 'jpg'}`, mimeType: bufs[0].m, base64: bufs[0].b.toString('base64') }; // assinado pelo gov.br vai como está
  const { PDFDocument } = await import('pdf-lib');
  const out = await PDFDocument.create();
  for (const { b, m } of bufs) await juntarNoPdf(out, b, m);
  return { nome: `${nome}.pdf`, mimeType: 'application/pdf', base64: Buffer.from(await out.save()).toString('base64') };
}

/** Põe um arquivo (PDF ou imagem, numa folha A4) no fim do PDF `out`. */
export async function juntarNoPdf(out: import('pdf-lib').PDFDocument, b: Buffer, m: string): Promise<number> {
  const { PDFDocument } = await import('pdf-lib');
  if (m === 'application/pdf') { const src = await PDFDocument.load(b, { ignoreEncryption: true }); const ps = await out.copyPages(src, src.getPageIndices()); ps.forEach((p) => out.addPage(p)); return ps.length; }
  const img = m === 'image/png' ? await out.embedPng(b) : await out.embedJpg(b); const k = Math.min(1, 800 / img.height, 560 / img.width);
  const pg = out.addPage([595, 842]); pg.drawImage(img, { x: (595 - img.width * k) / 2, y: (842 - img.height * k) / 2, width: img.width * k, height: img.height * k });
  return 1;
}

/* ── DOSSIÊ DIGITAL (Fabio 09/12: "ESSA FASE É APENAS O DOSSIE DIGITAL"; "FICARÁ SALVO NA PASTA PRINCIPAL DO CLIENTE ESCRITO DOSSIE DIGITAL E O NOME DO CLIENTE COM O
 * NUMERO DA PROPOSTA E CPF, TUDO SEPARADO POR _"). Os documentos do plano viram UM PDF, na ordem compradores → vendedores → imóvel → formulários da CAIXA (cada arquivo uma
 * vez só), salvo na pasta principal do cliente e anexado na tabela OPERAÇÃO da proposta como DOSSIE DIGITAL HABITACIONAL (lido na tela em 09/12, até 40960 KB). */
export const DOSSIE = { categoria: '7487', tipo: '10557', noTipo: 'DOSSIE DIGITAL HABITACIONAL', chave: 'op-10557', maxKb: 40960 };
const ORDEM_PESSOA = ['identidade', 'estado civil', 'pacto', 'descendentes', 'herdeiros', 'residência', 'renda', 'ir', 'ctps', 'fgts'];
const ORDEM_IMOVEL = ['matrícula', 'certidão de ônus', 'cnd iptu'];
const ORDEM_FORMULARIOS = ['ficha', 'mo30844', 'mo30595', 'conta', 'cartão', 'seguro', 'dps', 'termo sbpe', 'recursos próprios', 'débito em conta'];

/** Ordem do dossiê: cada comprador (documentos pessoais), cada vendedor, imóvel e, no fim, os formulários da CAIXA (ficha de cada comprador, MO30844, MO30595…). Pura. */
export function ordemDoDossie(itens: ItemPlano[], pessoas: Pessoa[]): ItemPlano[] {
  const pos = (lista: string[], g: string) => { const i = lista.indexOf(g); return i < 0 ? lista.length : i; };
  const daPessoa = (p: Pessoa) => itens.filter((i) => i.cpf === p.cpf && !ORDEM_FORMULARIOS.includes(i.grupo)).sort((a, b) => pos(ORDEM_PESSOA, a.grupo) - pos(ORDEM_PESSOA, b.grupo));
  const compradores = pessoas.filter((p) => p.papel === 'COMPRADOR'); const vendedores = pessoas.filter((p) => p.papel === 'VENDEDOR');
  const imovel = itens.filter((i) => !i.cpf && ORDEM_IMOVEL.includes(i.grupo)).sort((a, b) => pos(ORDEM_IMOVEL, a.grupo) - pos(ORDEM_IMOVEL, b.grupo));
  const forms = [...compradores.flatMap((p) => itens.filter((i) => i.cpf === p.cpf && i.grupo === 'ficha')), ...itens.filter((i) => ORDEM_FORMULARIOS.includes(i.grupo) && i.grupo !== 'ficha').sort((a, b) => pos(ORDEM_FORMULARIOS, a.grupo) - pos(ORDEM_FORMULARIOS, b.grupo))];
  const ordem = [...compradores.flatMap(daPessoa), ...vendedores.flatMap(daPessoa), ...imovel, ...forms];
  return [...ordem, ...itens.filter((i) => !ordem.includes(i))];
}

/** Nome do arquivo: "DOSSIE DIGITAL_NOME_Nº PROPOSTA_CPF.pdf" (proponente = 1º comprador). Pura. */
export function nomeDoDossie(proponente: { nome: string; cpf: string }, numero: string): string {
  const nome = String(proponente.nome || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z ]+/g, ' ').replace(/\s+/g, ' ').trim();
  return `DOSSIE DIGITAL_${nome}_${String(numero || '').trim()}_${String(proponente.cpf || '').replace(/\D/g, '')}.pdf`;
}

/** Monta o dossiê com os itens do plano, grava na pasta principal do cliente (troca o conteúdo do dossiê que já estiver lá) e devolve o item único do plano. */
export async function montarDossie(accountId: string, cf: Cf, itens: ItemPlano[], numero: string): Promise<{ item: ItemPlano; dentro: ItemPlano[]; nome: string; paginas: number; kb: number; link: string | null }> {
  const google = await import('./google.service');
  const { PDFDocument } = await import('pdf-lib');
  const pessoas = pessoasDosDocumentos(cf);
  const proponente = pessoas.find((p) => p.papel === 'COMPRADOR');
  if (!proponente) throw new Error('sem o comprador na ficha do card');
  const pastaId = google.extractFolderId(String(cf.link_pasta_drive || ''));
  if (!pastaId) throw new Error('o card não tem a pasta do Drive');
  const dentro = ordemDoDossie(itens, pessoas);
  const out = await PDFDocument.create(); const vistos = new Set<string>(); const alertas: string[] = []; let paginas = 0;
  for (const it of dentro) for (const f of it.arquivos) {
    if (vistos.has(f.id)) continue; vistos.add(f.id);
    try { paginas += await juntarNoPdf(out, await google.downloadDriveFile(accountId, f.id, f.mimeType), f.mimeType); } catch (e: any) { alertas.push(`não consegui pôr ${f.name} no dossiê (${String(e?.message || e).slice(0, 80)})`); }
  }
  if (!paginas) throw new Error('nenhum documento entrou no dossiê');
  out.setTitle(`Dossiê Digital — proposta ${numero}`);
  const data = Buffer.from(await out.save());
  const kb = Math.round(data.length / 1024);
  if (kb > DOSSIE.maxKb) alertas.push(`${kb} KB: passa do limite de ${DOSSIE.maxKb} KB do SIOPI`);
  if (dentro.some((i) => FORMULARIOS.includes(i.grupo))) alertas.push('formulário assinado no gov.br entra como página; a assinatura digital não vai junto no PDF único');
  const nome = nomeDoDossie(proponente, numero);
  // Um dossiê por pasta: o que já existe (mesmo de outra montagem) recebe o conteúdo novo e o nome certo, sem duplicar.
  const drive = await google.getDrive(accountId);
  const ja = ((await drive.files.list({ q: `'${pastaId}' in parents and trashed = false and name contains 'DOSSIE DIGITAL'`, fields: 'files(id, name)', supportsAllDrives: true, includeItemsFromAllDrives: true })).data.files || [])[0];
  let id: string; let link: string | null;
  if (ja?.id) {
    const { Readable } = await import('stream');
    const r = await drive.files.update({ fileId: ja.id, requestBody: { name: nome }, media: { mimeType: 'application/pdf', body: Readable.from(data) }, fields: 'id, webViewLink', supportsAllDrives: true });
    id = r.data.id || ja.id; link = r.data.webViewLink || null;
  } else { const up = await google.uploadFile(accountId, { name: nome, mimeType: 'application/pdf', data, parentId: pastaId }); id = up.id; link = up.webViewLink; }
  const hoje = new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  const item: ItemPlano = { chave: DOSSIE.chave, cpf: '', pessoa: 'Operação', papel: 'OPERACAO', categoria: DOSSIE.categoria, tipo: DOSSIE.tipo, noTipo: DOSSIE.noTipo, grupo: 'dossiê', arquivos: [{ id, name: nome, mimeType: 'application/pdf', size: data.length }], emissao: hoje, alertas };
  return { item, dentro, nome, paginas, kb, link };
}
