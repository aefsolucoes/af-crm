import { cachedSystem } from '../lib/anthropic-usage';
import { PrismaClient } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { nomeSocialNota } from '../lib/text';
import { downloadDriveFileForVision } from './google.service';
import { getDocInfo, isStickerAttachment, isScreenshotAttachment, isPropertyDocType, isDescritivoParcela } from './received-docs.service';
import { todayContextLine } from './ai-shared.service';

/** Documento do imóvel que diz quem são os donos — no Financiamento Habitacional, os VENDEDORES (Fabio 11/11). Testado no tipo sem acento. */
const DOC_DO_VENDEDOR = /^(MATRICULA|CERTIDAO DE ONUS|ESCRITURA)/;


/* A IA LÊ o conteúdo de cada documento que o cliente manda (imagem ou PDF) e diz se está CORRETO pra ir ao banco: legível, atualizado, no nome certo,
 * com frente e verso quando é RG/CNH (Fabio 14/10: "preciso que a IA também passe a ler os documentos e saiba se estão corretos ou não").
 * A conferência de "chegou tudo?" (docs-checker) só olhava tipo e titular; aqui é a qualidade. Cada arquivo é lido uma vez e fica guardado no card
 * (customFields._docReview, por id do anexo). */

/** PDF até 50 MB (Fabio 12/11: contracheques escaneados de 12,8 MB ficavam sem leitura; pediu 20 e depois 50). Em base64 dá ~67 MB, abaixo dos 128 MB por pedido
 *  da API da Anthropic (o limite de páginas, 600, continua valendo: acima disso a leitura falha e o arquivo fica pra conferir à mão).
 *  Foto continua em 10 MB: a API não aceita imagem acima de 5 MB, então mandar maior só gasta a chamada. */
const MAX_REVIEW_BYTES = { pdf: 50_000_000, imagem: 10_000_000 };

export interface DocReview {
  tipo: string;
  titular: string;
  /** RG/CNH/CIN de uma pessoa: pai e mãe impressos, separados por ";" (Fabio 14/11: comprovante de residência vale no nome dos pais). */
  filiacao?: string;
  resultado: 'OK' | 'PROBLEMA' | 'NAO_DOCUMENTO' | 'DUVIDA';
  problemas: string[];
  lado: 'frente' | 'verso' | 'ambos' | '';
  emissao: string;
  /** Só documento de IDENTIDADE (RG, CNH, CIN, RNE/CRNM, certidão de nascimento): sexo IMPRESSO no documento; '' = o documento não traz o campo (Fabio 07/11: "usar o gênero do
   *  documento" — vai pro Gênero do card e manda nos formulários dos bancos). Sem a chave = leitura antiga, de antes de ler o sexo. */
  sexo?: 'M' | 'F' | '';
  /** Só documento de identidade de UMA pessoa: o número do CPF está impresso (RG novo/CIN/CNH/carteira funcional). Com ele o CPF NÃO é pedido à parte (Fabio 14/11: regra geral,
   *  FH, HE e qualquer produto). Sem a chave = leitura antiga (a conferência ainda considera a CNH/CIN, que sempre trazem o CPF). */
  cpfNoDoc?: boolean;
  observacao: string;
  /** OUTROS documentos que vieram no MESMO arquivo além do principal ("ESCRITURA", "RG - Fulano"): Wagner 28/10 — escritura + matrícula num PDF só e o CRM pediu a matrícula que já tinha chegado. */
  outros?: string[];
  /** Só AUTORIZACAO SCR BACEN: GOVBR = assinatura eletrônica do gov.br (não precisa de identidade); PUNHO = assinada à mão (precisa do documento com foto). */
  assinatura?: 'GOVBR' | 'PUNHO';
  /** Documento do imóvel: nome do proprietário ATUAL e como ele se relaciona com os participantes (Home Equity). OUTRO_SEM_RELACAO = dono é outra pessoa e a conversa ainda não explica o vínculo → a conferência pergunta ao cliente.
   *  EMPRESA = dono é pessoa jurídica (loteadora, construtora, empresa…): nunca vira pergunta de parentesco — a conferência pergunta se ele tem a matrícula individual no nome dele (Fabio 27/10, Diego). */
  dono?: string;
  donoSituacao?: 'PARTICIPANTE' | 'OUTRO_SEM_RELACAO' | 'PARENTE_1GRAU' | 'EMPRESA';
  /** Documento do imóvel com proprietário atual MENOR de 18 anos (nomes): nenhum banco segue — vira DÚVIDA pra equipe (Fabio 12/11). */
  donoMenor?: string;
  /** A leitura já viu o que o cliente disse sobre o dono na conversa inteira (donoDitoNaConversa) — não relê de novo por isso. */
  leuDonoDito?: boolean;
  /** Financiamento Habitacional: ônus/matrícula/escritura já lida pedindo TODOS os donos (os vendedores — Fabio 11/11) — não relê de novo por isso. */
  leuVendedor?: boolean;
  /** Só MATRICULA/CERTIDAO DE ONUS aceita COM RESSALVA: CONSULTA (marca "para simples consulta", não é certidão oficial) ou ANTIGA (emissão há mais de 30 dias) — o banco pode não aceitar; o cliente recebe uma observação. */
  ressalva?: 'CONSULTA' | 'ANTIGA';
  /** Documento do imóvel: número da matrícula e cartório de registro como aparecem (vão pro card — servem pra emitir a certidão). */
  matricula?: string;
  cartorio?: string;
  /** Só MATRICULA/CERTIDAO DE ONUS: alienação fiduciária/hipoteca/penhora VIGENTE (sem cancelamento) que a leitura achou — ex.: "ALIENACAO FIDUCIARIA - CAIXA - R$ 86.692 (11/06/2024)". Vazio = nada vigente. */
  gravame?: string;
  /** MATRICULA/CERTIDAO DE ONUS: a matrícula foi ENCERRADA (averbação "Encerramento de matrícula": o imóvel foi desmembrado/renumerado e ganhou matrícula(s) nova(s)). A certidão NÃO serve — precisa de uma nova com o número novo. */
  encerrada?: { quando?: string; novas: string[] };
  /** MATRICULA: números ANTERIORES da mesma matrícula (renumeração: "renumerada de Matrícula nº 159") — pra conferir com o número que o cliente mandou. */
  anteriores?: string[];
  /** Documento do imóvel: endereço do imóvel como aparece (logradouro, número, complemento) e, no IPTU/cadastro imobiliário, a inscrição imobiliária — a conferência compara o IPTU com o imóvel do cliente (caso Pedro 19/10: guia de IPTU de OUTRO imóvel, nº 1834). */
  endereco?: string;
  inscricao?: string;
  /** Documento OFICIAL DA PREFEITURA (capa/guia de IPTU, certidão de IPTU, cadastro imobiliário) que MOSTRA as metragens (área do terreno/construída) — a conferência aceita a capa ou outro documento da prefeitura; matrícula/escritura NÃO valem pra esse item (Fabio 20/10). */
  metragens?: boolean;
  /** DUVIDA: a pergunta pra equipe (a IA não tem segurança se o documento serve). */
  duvida?: string;
  /** Depois da resposta da equipe: regra geral que vale pra outros clientes (vazio = foi só desse caso). */
  regra?: string;
  /** Só DESCRITIVO DA PARCELA: parcela do financiamento vencida sem pagamento / com mora — com parcela em atraso não fazemos Home Equity (a equipe é avisada). */
  atraso?: string;
  /** A EQUIPE corrigiu esta leitura no painel de documentos do card (Fabio 03/11): quem e quando. Leitura corrigida NUNCA é relida pela IA — a correção vale. */
  corrigidoPor?: string;
  corrigidoEm?: string;
  /** O que a IA tinha lido antes da 1ª correção (pra conferir depois). */
  antesDaCorrecao?: { tipo?: string; titular?: string; resultado?: string; donoSituacao?: string; dono?: string; lado?: string };
  /** Leitura com a regra do papel fotografado (capa / folha ou verso faltando — Fabio 04/11, todo documento de papel 05/11) E a 2ª conferência (05/11).
   *  Sem ela, o botão "Conferir documentos" relê 1x a matrícula/ônus/escritura/certidão/contrato. */
  dupla?: boolean;
  /** Documento de renda: renda BRUTA mensal, fonte e competência (Fabio 05/11 — vira a renda do card). */
  renda?: { bruta: number; fonte: string; competencia: string };
  /** A 2ª conferência mudou o tipo ou o resultado: o que a 1ª leitura tinha dito. */
  primeiraLeitura?: { tipo: string; resultado: string };
}

const SYSTEM = `Você é a conferente de documentos de um correspondente bancário (crédito com garantia de imóvel e financiamento habitacional). Olhe o ARQUIVO que o cliente mandou pelo WhatsApp e diga se ele está CORRETO para seguir ao banco. Responda SOMENTE com JSON:
{"tipo":"<nome curto: RG, CNH, CPF, CERTIDAO DE NASCIMENTO, CERTIDAO DE CASAMENTO, AUTORIZACAO SCR BACEN, COMPROVANTE DE RESIDENCIA, CONTRACHEQUE, EXTRATO BANCARIO, IMPOSTO DE RENDA, CERTIDAO DE ONUS REAIS (SÓ a do CARTÓRIO de Registro de Imóveis), CERTIDAO DE CADASTRO IMOBILIARIO (da PREFEITURA), MATRICULA, CND IPTU (SÓ a certidão negativa), GUIA IPTU (guia/carnê de pagamento), CAPA IPTU, ESCRITURA, SALDO DEVEDOR, DESCRITIVO DA PARCELA (extrato/demonstrativo das prestações do financiamento do imóvel) ou outro nome curto>","titular":"<nome completo como está no documento; se o arquivo traz documentos de MAIS DE UMA pessoa (ex.: RG do casal no mesmo PDF), TODOS os nomes separados por ponto e vírgula; ou vazio>","outros":"<SÓ se o MESMO arquivo traz OUTRO documento além do principal (ex.: escritura + matrícula juntas, RG + comprovante de residência): os tipos, com o titular quando for documento pessoal, separados por ponto e vírgula (ex.: ESCRITURA; COMPROVANTE DE RESIDENCIA - Fulano); senão vazio>","resultado":"OK|PROBLEMA|NAO_DOCUMENTO|DUVIDA","problemas":["<frase dirigida AO CLIENTE (você), gentil e curta, em forma de pedido, dizendo o que ajustar — ex.: \"Consegue me mandar uma foto um pouco mais nítida? A data ficou difícil de ler.\" Nunca escreva \"peça ao cliente\">"],"lado":"<só RG/CNH: frente, verso ou ambos (o que aparece nesta imagem); senão vazio>","emissao":"<AAAA-MM-DD da emissão/competência se aparecer, senão vazio>","sexo":"<SÓ documento de IDENTIDADE de UMA pessoa (RG, CNH, CIN/carteira de identidade nacional, RNE/CRNM, CERTIDAO DE NASCIMENTO): M ou F conforme o campo SEXO impresso no documento; vazio se o documento não tem esse campo (RG antigo de vários estados não tem) ou se não dá pra ler — NUNCA deduza pelo nome nem pela foto. Com nome social no documento, vale o sexo impresso>","cpfNoDocumento":<SÓ documento de IDENTIDADE/identificação de UMA pessoa (RG, CIN, CNH, carteira funcional/profissional, RNE/CRNM): true se o NÚMERO DO CPF está impresso e legível no documento (campo CPF, ou o número da CIN, que é o próprio CPF); senão false>,"filiacao":"<SÓ documento de IDENTIDADE de UMA pessoa (RG, CNH, CIN): os nomes do PAI e da MÃE como impressos (filiação), separados por ponto e vírgula; vazio se não aparecer>","renda":<SÓ documento de RENDA, senão null: {"bruta":<renda BRUTA MENSAL em número, ex. 6700.5>,"fonte":"<empregador/pagador/empresa>","competencia":"<MM/AAAA>"} — CONTRACHEQUE/HOLERITE: o total BRUTO de vencimentos do mês SEM verbas eventuais (férias, 1/3, 13º, rescisão, PLR, adiantamento, saque/resgate de plano), competência = mês de referência; EXTRATO DE BENEFÍCIO (INSS/aposentadoria/pensão): valor bruto mensal (MR); IMPOSTO DE RENDA: (rendimentos tributáveis recebidos de pessoa jurídica + lucros e dividendos recebidos) ÷ 12, SEM aluguel nem rendimentos de aplicação, fonte = principal pagador, competência = 12/ano-calendário; DECORE/pró-labore: o valor mensal declarado. EXTRATO BANCÁRIO não é comprovante de renda aqui: null.>,"assinatura":"<só AUTORIZACAO SCR BACEN assinada: GOVBR (assinatura eletrônica/carimbo do gov.br) ou PUNHO (assinatura à mão); senão vazio>","ressalva":"<SÓ MATRICULA ou CERTIDAO DE ONUS aceita mesmo assim: CONSULTA (tem a marca \"para simples consulta\"/não vale como certidão) ou ANTIGA (emissão há mais de 30 dias); senão vazio>",
"matricula":"<SÓ documento do imóvel: número da matrícula como aparece (ex.: 36.267); senão vazio>","matriculasAnteriores":"<SÓ MATRICULA: se houver averbação de RENUMERAÇÃO, o(s) número(s) anterior(es) da matrícula separados por ponto e vírgula (ex.: 159); senão vazio>","matriculaEncerrada":<true SÓ se MATRICULA/CERTIDAO DE ONUS traz averbação de ENCERRAMENTO DA MATRÍCULA (sem reabertura); senão false>","encerradaEm":"<data do encerramento DD/MM/AAAA, ou vazio>","matriculasNovas":"<se encerrada: as matrículas NOVAS que a averbação diz que foram abertas, separadas por ponto e vírgula, com a descrição, ex.: 438.308 (Apartamento 203); 438.309 (Vaga de garagem); senão vazio>","cartorio":"<SÓ documento do imóvel: cartório de registro de imóveis (nome/cidade); senão vazio>",
"dono":"<SÓ documento do IMÓVEL (matrícula, ônus, IPTU, escritura): nome do proprietário ATUAL — se forem vários (casal, herdeiros, sócios), TODOS, separados por ponto e vírgula; senão vazio>","donoSituacao":"<SÓ documento do imóvel em Home Equity: PARTICIPANTE | OUTRO_SEM_RELACAO | PARENTE_1GRAU | EMPRESA; senão vazio>","donoMenor":"<SÓ documento do IMÓVEL (matrícula, ônus, escritura): nome(s) do(s) proprietário(s) ATUAL(is) que o documento mostra ser MENOR de 18 anos, separados por ponto e vírgula; senão vazio>",
"enderecoImovel":"<SÓ documento do IMÓVEL (matrícula, ônus, IPTU, cadastro imobiliário, escritura): endereço do imóvel como está escrito (logradouro, número, complemento/apto, bairro); senão vazio>","inscricao":"<SÓ IPTU/guia/carnê/cadastro imobiliário: inscrição imobiliária exatamente como aparece; senão vazio>",
"metragens":<true SÓ se o documento é OFICIAL DA PREFEITURA do município (capa/guia/carnê de IPTU, certidão de IPTU, cadastro imobiliário/BCI) E MOSTRA a área do terreno e/ou a área construída; matrícula, escritura e qualquer documento de cartório NÃO contam; senão false>,
"atraso":"<SÓ DESCRITIVO DA PARCELA: SÓ quando o atraso é RELEVANTE — a parcela vencida sem pagamento MAIS ANTIGA venceu há 6 MESES ou mais, ou há 6 ou mais parcelas vencidas em aberto (Fabio 14/11: atraso de poucos dias/meses é irrelevante). Descreva curto começando pela data da MAIS ANTIGA (ex.: venc. 24/03/2026, 7 parcelas em aberto); atraso menor que isso: vazio>",
"gravame":"<SÓ MATRICULA ou CERTIDAO DE ONUS: se constar alienação fiduciária, hipoteca ou penhora ainda VIGENTE (sem averbação de cancelamento/baixa), escreva curto: TIPO - CREDOR - valor original (data), ex.: ALIENACAO FIDUCIARIA - CAIXA - R$ 86.692 (11/06/2024); senão vazio>",
"observacao":"<detalhe INTERNO útil pra equipe (ex.: constam ônus ou alienação fiduciária na matrícula, validade do documento); senão vazio>","duvida":"<SÓ se resultado DUVIDA: a pergunta objetiva pra equipe, 1 a 2 frases, dizendo o que você viu e o que precisa saber; senão vazio>","regra":"<SÓ quando a equipe já respondeu: a regra geral, em 1 frase, que vale pra OUTROS clientes; se foi só sobre este caso, vazio>"}

Critérios — aponte PROBLEMA só quando for real; documento legível e correto é OK, não invente defeito:
- COMO PEDIR (Fabio 05/11: "pedir de forma sutil"): cada frase de "problemas" é um PEDIDO gentil, em tom de conversa — "Consegue me mandar…?", "Pode tirar uma foto…?", "Pelo que vi, faltou…" —, com o motivo em poucas palavras quando ajuda ("assim o banco aceita sem pedir de novo"). Nunca "está errado", "inválido", "não serve", nunca bronca, ordem seca ou CAIXA ALTA.
- Legibilidade: foto desfocada, escura, com reflexo, cortada nas bordas, com dedo/objeto por cima ou com dado importante ilegível → PROBLEMA ("Consegue me mandar uma foto um pouco mais nítida, com o documento inteiro aparecendo? Ficou difícil de ler a data.").
- RG/CNH: NÃO dê problema por mostrar só um lado (o cliente pode mandar frente e verso em fotos separadas): só preencha "lado". CNH digital (print do app) conta como "ambos". CNH vencida → PROBLEMA.
- QUAL É O LADO (Fabio 27/10: as duas fotos do RG saíam como "frente" e o cliente era cobrado do verso que já tinha mandado): RG modelo antigo — FRENTE = lado com a FOTO, a DIGITAL (polegar) e a assinatura do titular; VERSO = lado com os DADOS ("Válida em todo o território nacional", Registro Geral, nome, filiação, naturalidade, data de nascimento, assinatura do diretor). Carteira de Identidade Nacional (CIN, modelo novo) — FRENTE = foto + nome; VERSO = QR code e dados complementares. CNH física — FRENTE = foto e dados; VERSO = observações/local e data de emissão/QR. Documento aberto mostrando os dois lados na mesma foto = "ambos" — a CNH de PAPEL fotografada inteira/aberta (em cima foto e dados, embaixo observações, local e data de emissão) é "ambos", NUNCA "frente".
- COMPROVANTE DE RESIDÊNCIA (Fabio 16/11, Francisco): conta, fatura, boleto ou carnê de consumo (luz, água, gás, telefone, INTERNET, TV) com o nome e o endereço do pagador É comprovante de residência (tipo COMPROVANTE DE RESIDENCIA), mesmo sendo boleto de cobrança (Efí/Gerencianet etc.) e mesmo sem estar pago — não é "boleto, não é documento". A data que vale é o período de referência/uso ou o vencimento da parcela, NÃO a "Data do documento"/"Data de processamento" do carnê (é a de quando o carnê inteiro foi emitido, meses antes).
- Atualização (use a data de hoje): comprovante de residência com mais de 90 dias (EXCETO o do VENDEDOR no Financiamento Habitacional — quem não é participante do card e é dono do imóvel/está na pasta VENDEDOR: não tem prazo, nunca PROBLEMA por data — Fabio 18/11); CND de IPTU vencida; contracheque que não seja dos últimos 3 meses → PROBLEMA, dizendo o prazo exigido. Para a A&F, certidão de ônus reais e matrícula (inteiro teor) são o MESMO tipo de documento: número da matrícula, metragens e todos os REGISTROS (R-) e AVERBAÇÕES (AV-) — um histórico completo do imóvel. CERTIDÃO DE ÔNUS REAIS e MATRÍCULA NÃO têm prazo: a A&F aceita antiga/vencida, aceita a versão "PARA SIMPLES CONSULTA, NÃO VALE COMO CERTIDÃO" (consulta do ONR) (Fabio 15/10). NUNCA marque PROBLEMA nem peça ao cliente pra tirar outra no cartório por causa de data ou marca de consulta: aceite, preencha "ressalva" (CONSULTA ou ANTIGA) quando for o caso — o banco decide e o cliente recebe uma observação — e anote detalhes em "observacao" (a A&F emite a certidão pelo endereço ou número da matrícula). A data que vale na matrícula/certidão é a de EMISSÃO da certidão (carimbo/linha "certidão emitida em…", em geral no topo ou no fim), NÃO as datas dos registros e averbações dentro dela (um registro de 2011 não torna a certidão antiga). Se a data de emissão/validade não aparecer mas o documento parece inteiro e legível, é OK: anote "sem data de emissão visível" na observação.
- DOCUMENTO DE PAPEL FOTOGRAFADO (Fabio 04/11, Milena: a foto era da folha 02 da certidão dentro da capa do cartório e faltava o resto — revoga o "aceita com páginas faltando" de 15/10; 05/11: vale pra TODO documento de papel, não só matrícula/ônus). Vale pra qualquer documento de papel fotografado ou escaneado (EXCETO a escritura — ver ESCRITURA PÚBLICA abaixo) (matrícula, certidão de ônus, certidão de casamento/nascimento, contrato, contracheque, comprovante, capa/carnê de IPTU, declaração…). RG/CNH seguem só a regra de frente e verso deles (acima):
  · DENTRO DE CAPA: o documento aparece dentro de capa/pasta/encadernação/envelope, preso num livro, fichário ou saco plástico, ou com outros papéis por cima cobrindo parte dele → PROBLEMA, com o nome do documento: "Consegue tirar a certidão da capa e fotografar ela sozinha, em cima de uma mesa, com a folha inteira aparecendo? Assim o banco aceita sem pedir de novo." (documento de mais de uma folha: acrescente "todas as folhas, frente e verso"). Documento PLASTIFICADO (selado no plástico, não sai) NÃO é capa: aceite se estiver legível.
  · FALTA FOLHA OU VERSO: a folha começa no MEIO do texto (o topo continua uma frase, uma cláusula ou um R-/AV- que começou antes), a folha/ficha/página tem número maior que 1 (ex.: "FICHA 02", "FLS. 03", "Página 2 de 4") e as anteriores não estão neste arquivo, o texto para no meio sem o final (sem encerramento/assinaturas), ou termina em "continua no verso"/"segue" sem a continuação → PROBLEMA, com o nome do documento: "Pelo que vi, faltou o verso e as outras folhas da escritura. Consegue me mandar foto de todas as folhas, frente e verso?" Se as duas coisas acontecem, junte num pedido só.
  · Não vale pra PDF digital (gerado no sistema: ONR, cartório, Receita, app/site de banco) nem pra documento inteiro (do começo ao fim, sem salto). Verso em branco não precisa vir. Na dúvida se falta algo, OK com a observação "parece parcial".
- MATRÍCULA ENCERRADA (Fabio 16/10): se a MATRICULA/CERTIDAO DE ONUS tem averbação de "ENCERRAMENTO DE MATRÍCULA" (imóvel desmembrado/renumerado: "foram ABERTAS as matrículas nº …"), a certidão NÃO serve pro banco — marque "matriculaEncerrada": true, preencha "encerradaEm" e "matriculasNovas" e dê resultado PROBLEMA com o texto: "a matrícula nº X foi encerrada em DD/MM; o imóvel agora tem a matrícula nº Y — precisa da certidão da matrícula nova". Renumeração ("Av. … RENUMERAÇÃO", só muda o número) NÃO é encerramento.
- Titular: compare com os participantes do card. RG/CNH/CPF/certidão/documento de renda em nome de OUTRA pessoa → PROBLEMA ("está no nome de X; o participante é Y"). Comprovante de residência em nome de parente/outra pessoa NÃO é problema por si só. DOCUMENTOS DO IMÓVEL (matrícula, ônus, IPTU, escritura): olhe o PROPRIETÁRIO ATUAL (o último registro de propriedade, não os antigos) e preencha "dono". Em Home Equity ele precisa ser um dos participantes do card OU parente de 1º grau deles (pai, mãe, filho/a; cônjuge também vale): participante → donoSituacao PARTICIPANTE (resultado OK). Outra pessoa e a "CONVERSA RECENTE" (se vier) NÃO explica quem ela é → donoSituacao OUTRO_SEM_RELACAO e resultado OK (o documento em si está certo; a conferência vai perguntar ao cliente de quem é o imóvel — não chute parentesco por sobrenome). Se a CONVERSA RECENTE traz o cliente explicando o vínculo: pai/mãe/filho/filha/cônjuge → PARENTE_1GRAU (OK); qualquer outro vínculo (irmão, tio, amigo, empresa, ex-cônjuge…) ou resposta confusa → resultado DUVIDA, com a pergunta pra equipe citando o que o cliente disse. No Financiamento Habitacional o imóvel é do VENDEDOR e isso é normal (deixe donoSituacao vazio; não é problema nem dúvida) — mesmo assim preencha "dono" com TODOS os proprietários atuais: são os VENDEDORES, e os documentos do vendedor têm que ser dessas pessoas.
- IPTU NO NOME DO ANTIGO PROPRIETÁRIO (Fabio 13/11: "IPTU no nome do antigo proprietário não tem problema — em alguns casos faz a transferência e continua com o IPTU no nome do antigo proprietário, isso não é impedimento"): capa/guia/carnê/CND de IPTU e cadastro imobiliário NÃO dizem quem é o dono hoje — o nome que aparece neles NUNCA é PROBLEMA nem DUVIDA, não peça documento "no nome certo" e deixe donoSituacao vazio (quem mostra o dono é a matrícula/certidão de ônus). Também não use o IPTU como sinal de que a transferência não foi registrada.
- IMÓVEL COMPRADO AINDA NO NOME DO ANTIGO DONO (Fabio 13/11, Vicente — vale ACIMA da regra do vínculo acima): matrícula/certidão de ônus cujo proprietário atual é a pessoa de quem o cliente diz, na CONVERSA RECENTE, que COMPROU o imóvel (vendedor/antigo dono) → NÃO é dúvida pra equipe: resultado PROBLEMA com este pedido ao cliente (troque o nome): "Essa certidão ainda mostra <antigo dono> como proprietário(a). Você fez o pagamento do ITBI para transferir o imóvel e já deu entrada na escritura no cartório de registro? Se sim, a gente emite uma certidão de ônus atualizada pra conferir se você já consta como proprietário." NUNCA peça comprovante do ITBI nem do registro (é só pra saber). Se a CONVERSA RECENTE já traz a resposta dele (registrou e pagou), o pedido vira só o aviso de que a gente vai emitir a certidão atualizada pra conferir, seguido de "Enquanto isso, irei solicitar a vistoria do imóvel. Tudo bem?" (ele já encaminhou esta certidão).
- PROPRIETÁRIO EMPRESA (Fabio 27/10: a IA perguntou "quem é essa pessoa pra você (pai, mãe…)?" sobre uma loteadora LTDA): se o proprietário atual é PESSOA JURÍDICA (LTDA, S/A, EIRELI, ME, EPP, SPE, Empreendimentos, Incorporadora, Construtora, Loteadora, Urbanismo, Imobiliária, Participações, Holding, Banco, Cooperativa, Condomínio, Prefeitura, CNPJ…) → donoSituacao EMPRESA e resultado OK — NUNCA OUTRO_SEM_RELACAO nem PARENTE_1GRAU (empresa não é parente). Quase sempre é a matrícula ainda no nome da loteadora/construtora (a venda não foi registrada) ou a matrícula-mãe do empreendimento: diga isso em "observacao". Se a CONVERSA RECENTE traz a resposta do cliente: mandou/vai mandar a matrícula individual no nome dele → EMPRESA (OK); disse que o imóvel ainda não está no nome dele, que só tem contrato/escritura sem registro, ou que a empresa é DELE → resultado DUVIDA, com a pergunta pra equipe citando o que ele disse.
- PROPRIETÁRIO MENOR DE IDADE (Fabio 12/11: "se o menor estiver na certidão de ônus, o banco não aceita prosseguir — isso é uma regra para todos os bancos"; vale no Home Equity e no Financiamento): em MATRÍCULA, CERTIDÃO DE ÔNUS ou ESCRITURA, se algum PROPRIETÁRIO ATUAL é menor de 18 anos — o documento diz "menor", "menor impúbere", "menor púbere", "incapaz", "representado(a)/assistido(a) por seu pai/sua mãe/seus pais", ou traz a data de nascimento dele e ela dá menos de 18 anos HOJE — preencha "donoMenor" com o(s) nome(s) e devolva resultado DUVIDA, com "duvida" assim: "Proprietário MENOR de idade na <documento>: <nome> (<o que o documento diz>). Nenhum banco segue com menor entre os donos do imóvel — encerramos, ou o cliente tem outro imóvel?". NÃO é problema pra cobrar do cliente e a conferência não pergunta nada a ele sobre isso. Não conta: menor citado só como filho/dependente, dono de registro ANTIGO já transferido, e quem já fez 18 anos (a data de nascimento mostra).
- CERTIDÃO DE CADASTRO IMOBILIÁRIO (Fabio 19/10): documento da PREFEITURA/município (ex.: "Certidão de Cadastro de Imóvel", Departamento de Tributos) com inscrição imobiliária, proprietários e endereço. NÃO é certidão de ônus nem matrícula (essas são do CARTÓRIO de Registro de Imóveis) e NUNCA entra como "CERTIDAO DE ONUS REAIS": use o tipo CERTIDAO DE CADASTRO IMOBILIARIO. Ela traz a inscrição imobiliária, mas não substitui a matrícula/ônus.
- GUIA/CARNÊ DE PAGAMENTO do IPTU (parcelas com vencimento e código de barras) NÃO é CND: use o tipo GUIA IPTU, sem regra de validade de CND (não dê PROBLEMA por "vencida"). Só é CND IPTU o documento escrito "Certidão" negativa de débitos.
- CAPA IPTU (Home Equity: capa do IPTU/carnê com as metragens e a inscrição imobiliária): precisa mostrar as METRAGENS (área do terreno/construída) e a inscrição; se a capa NÃO mostrar as metragens, NÃO dê PROBLEMA (Fabio 20/10: as metragens podem estar em OUTRO documento OFICIAL DA PREFEITURA — certidão de IPTU ou cadastro imobiliário): só marque "metragens": false (a conferência aceita as metragens de outro documento OFICIAL DA PREFEITURA: certidão de IPTU ou cadastro imobiliário; matrícula e escritura não servem pra esse item). Não exija CND de IPTU no Home Equity (a lista agora pede a capa e a inscrição; a A&F emite a CND). Na capa/guia/carnê de IPTU e no cadastro imobiliário SÓ importam a INSCRIÇÃO IMOBILIÁRIA e as METRAGENS (quando houver) (Fabio 05/11): nome do proprietário/compromissário coberto, cortado ou ilegível, valores, vencimentos e o resto do papel NÃO são problema — nunca peça foto nova por isso. PROBLEMA só se a inscrição estiver ilegível/cortada ou se as metragens aparecem mas não dá pra ler.
- CESSÃO DE DIREITOS (Home Equity; Fabio 28/10: "imóvel com cessão de direito a gente não faz de jeito nenhum"): contrato, instrumento ou escritura de CESSÃO DE DIREITOS (possessórios, hereditários, aquisitivos) do imóvel em garantia, sem matrícula registrada em nome do participante → tipo "CESSAO DE DIREITOS", resultado PROBLEMA, problema: "Esse imóvel é de cessão de direitos, sem matrícula registrada em cartório — e assim ele não serve de garantia em nenhum banco. Você tem outro imóvel com certidão de matrícula pra colocar em garantia?".
- ESCRITURA PÚBLICA de compra e venda (Home Equity): é válida como documento do imóvel — resultado OK; leia nela o número da matrícula e o cartório ("matricula"/"cartorio") e o proprietário. CONTRATO DE COMPRA E VENDA particular ("de gaveta", sem registro em cartório) ou documento do imóvel que você não sabe se serve: resultado DUVIDA, pergunta pra equipe analisar. Nenhum dos dois substitui a certidão de ônus/matrícula; só ajudam a emiti-la. A ESCRITURA NÃO PRECISA VIR COMPLETA (Fabio 13/11: "a escritura completa a gente não precisa — a gente precisa dela apenas para saber" se houve a transferência): NUNCA dê PROBLEMA por folha/página faltando, capa, frente e verso, foto torta ou livro do cartório na escritura — leia o que der (matrícula, cartório, partes, se mostra a venda/transferência) e devolva OK.
- ARQUIVO COM VÁRIOS DOCUMENTOS (Fabio 28/10: o PDF trazia os RGs do casal, e a escritura vinha com a matrícula, e o cliente foi cobrado do que já tinha mandado): leia TODAS as páginas. Mais de uma pessoa → todos os nomes em "titular"; mais de um tipo de documento → o principal em "tipo" e os demais em "outros".
- Documento DIGITAL de várias páginas (PDF do IR, extrato gerado no sistema) que parece parcial: NÃO marque PROBLEMA; escreva em "observacao" que parece parcial. Documento de PAPEL fotografado/escaneado segue a regra "DOCUMENTO DE PAPEL FOTOGRAFADO" acima.
- IR RETIFICADO (Fabio 19/11, Marcos Rodrigo: "IRPF retificado, quando for assim, precisa ter o original também"): a DECLARAÇÃO de IR que diz "Tipo de declaração: Declaração Retificadora" (ou "RETIFICADORA") vale, mas o banco pede também a declaração ORIGINAL do mesmo exercício. Se ESTE arquivo não traz também a original, resultado PROBLEMA com o pedido: "Essa declaração de imposto de renda é a retificadora. Consegue me mandar também a declaração original de <exercício> (a primeira que foi entregue), com o recibo? O banco pede as duas." e "observacao": "RETIFICADORA do exercício <ano> — falta a ORIGINAL (recibo da anterior nº <nº, se aparecer>)". RECIBO de retificadora sozinho: resultado OK, só a observacao "recibo da RETIFICADORA do exercício <ano>" (o pedido da original sai da declaração). Declaração ORIGINAL (tipo "Original"): escreva em "observacao" "declaração ORIGINAL do exercício <ano>" — assim a conferência sabe que a original já chegou.
- DESCRITIVO DA PARCELA (Home Equity com imóvel financiado — Fabio 30/10): o banco pede, junto com o print do saldo devedor, o extrato/demonstrativo das PRESTAÇÕES do financiamento (dados do contrato e as últimas parcelas com vencimento, pagamento e valores), em PDF gerado pelo app/site do banco do financiamento. Qualquer banco e qualquer layout servem (o da CAIXA é só um exemplo): PDF legível, do contrato do participante → OK; nunca DUVIDA só por ser formato que você não conhece. FOTO ou PRINT da tela (imagem) → PROBLEMA: "O banco pede o descritivo da parcela em PDF, gerado no próprio app do banco do financiamento (extrato das prestações). Consegue me mandar o PDF?". Parcela vencida sem pagamento ou mora/multa cobrada → preencha "atraso" (o resultado continua OK; a equipe é avisada). Pagamento poucos dias depois do vencimento, sem mora/multa, NÃO é atraso.
- Se não for documento (selfie, figurinha, print de conversa, foto qualquer, ou print de tela de celular que não mostra documento nem dado do financiamento/imóvel — tela pedindo SENHA pra abrir um arquivo, tela de troca de senha ou dados da conta do app do banco, busca na internet, mapa — Fabio 24/11): resultado NAO_DOCUMENTO. Print da tela pedindo senha NÃO é "PDF protegido": o arquivo protegido seria um PDF de verdade, não a foto da tela.
- AUTORIZACAO SCR BACEN (formulário "Autorização SCR Bacen" que a Creditas pede): só vale ASSINADA. Assinada = carimbo/assinatura eletrônica do gov.br ("Assinado digitalmente/de forma digital por NOME … gov.br", com CPF) ou assinatura de próprio punho no campo de assinatura; "titular" = a PESSOA QUE ASSINOU/preencheu (nome do participante). Preencha "assinatura" com GOVBR ou PUNHO. Formulário em branco ou sem assinatura → PROBLEMA (diga ao cliente: "assine pelo gov.br e me devolva o PDF assinado"; se for assinar à mão, "assine igual ao seu documento de identidade e mande o formulário junto com a foto do documento"). O CRM já manda o formulário preenchido (local, data de hoje, nome e CPF no campo do proponente); o cliente só assina. Sem o nome do participante ou sem data → PROBLEMA ("esse formulário veio sem data/nome; assine o que eu te mandei, já preenchido"). Assinatura legível e nome batendo com o participante → OK.
- DÚVIDA: se você NÃO tem segurança pra dizer que o documento serve ou não (documento raro ou que você não reconhece; nome com grafia diferente que pode ou não ser a mesma pessoa; suspeita de montagem ou adulteração; documento que contradiz o card; regra do banco que você não conhece), NÃO chute: resultado DUVIDA e escreva a pergunta pra equipe em "duvida". Não use DUVIDA por preguiça — documento legível e claro é OK ou PROBLEMA. A equipe vai abrir ESTE arquivo e responder; as respostas anteriores aparecem em "REGRAS APRENDIDAS COM A EQUIPE" (siga-as antes de perguntar de novo).`;

/** Pedido da 2ª conferência (Fabio 05/11): o leitor revê o arquivo com a 1ª leitura na mão. Pura (testável). */
export function segundaConferencia(primeira: Record<string, any>): string {
  return `SEGUNDA CONFERÊNCIA (Fabio 05/11: "sempre conferir mais de uma vez"): uma 1ª leitura DESTE arquivo deu o JSON abaixo. Antes de qualquer pedido ao cliente, olhe o arquivo DE NOVO, com calma — todas as páginas, os cantos e as bordas — e confira:
1. QUE DOCUMENTO É (tipo, titular, se há outro documento junto) — corrija se a 1ª errou.
2. Está NÍTIDO e INTEIRO? Desfocado, escuro, com reflexo, cortado nas bordas, com dedo ou papel por cima.
3. Está COMPLETO? Folha, página ou verso faltando; dentro de capa/pasta/plástico (regra "DOCUMENTO DE PAPEL FOTOGRAFADO").
4. Cada item de "problemas" é REAL? O que não se confirma SAI (não incomode o cliente à toa); problema real que a 1ª não viu ENTRA.
Devolva o JSON COMPLETO, no mesmo formato, já corrigido — esta é a leitura que vale. Os "problemas" vão pro cliente: pedido gentil (regra "COMO PEDIR").
1ª leitura: ${JSON.stringify(primeira).slice(0, 3500)}`;
}

type Att = { id: string; driveFileId: string | null; data?: Uint8Array | null; mimeType: string; fileName?: string; createdAt?: Date };

function cleanText(v: unknown, max: number): string {
  const t = String(v ?? '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  // corta no fim da última frase/palavra inteira (a mensagem ao cliente saía cortada no meio da palavra: "…não essa consulta informat")
  const cut = t.slice(0, max);
  const frase = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return frase > max * 0.5 ? cut.slice(0, frase + 1) : cut.slice(0, cut.lastIndexOf(' ') > 0 ? cut.lastIndexOf(' ') : max).replace(/[,;:\s]+$/, '') + '…';
}

/** Nome de PESSOA JURÍDICA (proprietário do imóvel): LTDA, S/A, ME, construtora, loteadora, banco, CNPJ… "Sá" (sobrenome) não conta. Pura (testável). */
export function ehPessoaJuridica(nome: string | null | undefined): boolean {
  const t = String(nome || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
  if (!t) return false;
  if (/\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}/.test(t)) return true; // CNPJ
  if (/\bS\/A\b|\bS\.\s?A\b|[\s-](ME|MEI|EPP|SPE|SS)\.?$/.test(t)) return true;
  return /\b(LTDA|EIRELI|EMPREENDIMENTOS?|INCORPORA(DORA|DORES|COES|CAO)|CONSTRUTORA|CONSTRUCOES|ENGENHARIA|LOTEADORA|LOTEAMENTOS?|URBANISMO|URBANIZADORA|IMOBILIARIA|IMOBILIARIOS?|PARTICIPACOES|HOLDING|COMERCIO|INDUSTRIA|SERVICOS|COOPERATIVA|ASSOCIACAO|FUNDACAO|BANCO|CAIXA ECONOMICA|COMPANHIA|CIA|CONDOMINIO|PREFEITURA|MUNICIPIO|UNIAO FEDERAL|COHAB|CDHU|TERRACAP|INVESTIMENTOS|ADMINISTRADORA|PATRIMONIAL|EMPRESA)\b/.test(t);
}

/** PDF em base64 dentro do pedido: a API recusa acima de 32 MiB de base64 (~25 MB de arquivo; testado 12/11 com um PDF de 45 MB: "PDF exceeds 32 MB maximum").
 *  Maior que isso vai pela Files API: sobe uma vez, as duas leituras usam o file_id (com cache) e o arquivo é apagado no fim (e expira em 1 h, se o reinício cortar). */
const PDF_INLINE_MAX = 24_000_000;
const ANTHROPIC_FILES_BETA = 'files-api-2025-04-14';

async function subirPdfNaAnthropic(apiKey: string, buffer: Buffer, nome: string): Promise<string | null> {
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: 'application/pdf' }), nome);
  form.append('expires_in_seconds', '3600');
  const res = await fetch('https://api.anthropic.com/v1/files', {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'anthropic-beta': ANTHROPIC_FILES_BETA },
    body: form,
  }).catch(() => null);
  if (!res || !res.ok) {
    if (res) console.error('[DocReview] Erro ao subir PDF grande:', res.status, (await res.text()).slice(0, 200));
    return null;
  }
  const j = (await res.json().catch(() => null)) as { id?: string } | null;
  return j?.id || null;
}

/** Lê UM arquivo. undefined = não deu pra ler (tipo, tamanho, erro de rede/API) — tenta de novo na próxima conferência. */
export async function reviewAttachment(accountId: string, att: Att, context: string, opts: { learned?: string; teamAnswer?: { pergunta: string; resposta: string } } = {}): Promise<DocReview | undefined> {
  const subido: { fileId?: string } = {};
  try {
    return await lerAnexo(accountId, att, context, opts, subido);
  } finally {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (subido.fileId && apiKey) {
      void fetch(`https://api.anthropic.com/v1/files/${subido.fileId}`, { method: 'DELETE', headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'anthropic-beta': ANTHROPIC_FILES_BETA } })
        .catch(() => { /* expira sozinho em 1 h */ });
    }
  }
}

async function lerAnexo(accountId: string, att: Att, context: string, opts: { learned?: string; teamAnswer?: { pergunta: string; resposta: string } }, subido: { fileId?: string }): Promise<DocReview | undefined> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return undefined;
  const isPdf = att.mimeType === 'application/pdf';
  const isImage = /^image\//.test(att.mimeType);
  if (!isPdf && !isImage) return undefined;
  let buffer: Buffer;
  let mimeType = att.mimeType;
  try {
    if (att.data && att.data.length) buffer = Buffer.from(att.data);
    else if (att.driveFileId) ({ buffer, mimeType } = await downloadDriveFileForVision(accountId, att.driveFileId, att.mimeType));
    else return undefined;
  } catch { return undefined; }
  if (buffer.length > (isPdf ? MAX_REVIEW_BYTES.pdf : MAX_REVIEW_BYTES.imagem)) return undefined;
  const mediaType = isPdf ? 'application/pdf' : mimeType;
  if (!isPdf && !['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(mediaType)) return undefined;
  if (isPdf && buffer.length > PDF_INLINE_MAX) {
    subido.fileId = (await subirPdfNaAnthropic(apiKey, buffer, att.fileName || 'documento.pdf')) || undefined;
    if (!subido.fileId) return undefined;
  }
  const source = subido.fileId ? { type: 'file', file_id: subido.fileId } : { type: 'base64', media_type: mediaType, data: buffer.toString('base64') };
  const system = cachedSystem(SYSTEM, opts.learned ? `REGRAS APRENDIDAS COM A EQUIPE (respostas anteriores a dúvidas de documento — valem pra qualquer cliente):\n${opts.learned}` : undefined);
  /** Uma leitura do arquivo: o JSON do leitor, ou null (erro de rede/API ou resposta sem JSON válido). */
  const ler = async (texto: string): Promise<Record<string, any> | null> => {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', ...(subido.fileId ? { 'anthropic-beta': ANTHROPIC_FILES_BETA } : {}) },
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        max_tokens: 4096, // o raciocínio do modelo conta nesse limite: com 700 matrícula e foto de IPTU saíam cortadas e ficavam sem leitura (Maria Antônia, 15/10)
        system,
        // arquivo em cache: a 2ª conferência lê a imagem/PDF por ~10% do preço
        messages: [{ role: 'user', content: [{ type: isPdf ? 'document' : 'image', source, cache_control: { type: 'ephemeral' } }, { type: 'text', text: texto }] }],
      }),
    }).catch(() => null);
    if (!res || !res.ok) {
      if (res) console.error('[DocReview] Erro Anthropic:', res.status, (await res.text()).slice(0, 200));
      return null;
    }
    const data = (await res.json().catch(() => null)) as { content?: { type: string; text?: string }[] } | null;
    const raw = data?.content?.find((b) => b.type === 'text')?.text || '';
    try {
      const j = JSON.parse(raw.match(/\{[\s\S]*\}/)?.[0] || '{}');
      if (!['OK', 'PROBLEMA', 'NAO_DOCUMENTO', 'DUVIDA'].includes(j.resultado)) return null;
      if (j.resultado === 'DUVIDA' && (opts.teamAnswer || !cleanText(j.duvida, 400))) return null; // com a resposta da equipe não pode voltar a duvidar; sem pergunta não dá pra levar pra equipe
      return j;
    } catch { return null; }
  };
  const j1 = await ler(opts.teamAnswer
    ? `${context}\n\nVocê teve uma dúvida sobre ESTE arquivo e a EQUIPE já olhou e respondeu. Dúvida: ${opts.teamAnswer.pergunta}\nResposta da equipe: ${opts.teamAnswer.resposta}\nDecida agora: resultado OK (a equipe aceitou o documento) ou PROBLEMA (a equipe disse que não serve — em "problemas" escreva o que o cliente deve fazer). NÃO devolva DUVIDA. Preencha "regra" se a resposta vale pra outros clientes.`
    : context);
  if (!j1) return undefined;
  // SEGUNDA CONFERÊNCIA (Fabio 05/11: "sempre conferir mais de uma vez para saber que documento é e o que está faltando ou se está desfocado, cortado ou incompleto"):
  // o leitor olha o arquivo de novo com a 1ª leitura na mão e devolve a leitura final — problema que não se confirma não vai pro cliente, o que a 1ª não viu entra.
  // Com a resposta da equipe não tem 2ª (a equipe já decidiu). Se a 2ª não sair, vale a 1ª.
  const j2 = opts.teamAnswer ? null : await ler(`${context}\n\n${segundaConferencia(j1)}`);
  const j = j2 || j1;
  const semAcento = (v: unknown) => String(v ?? '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
  const primeiraLeitura = j2 && (j2.resultado !== j1.resultado || semAcento(j2.tipo) !== semAcento(j1.tipo)) ? { tipo: cleanText(j1.tipo, 50).toUpperCase(), resultado: String(j1.resultado) } : undefined;
  try {
    const resultado = j.resultado as DocReview['resultado'];
    const duvida = cleanText(j.duvida, 400);
    const lado = j.lado === 'frente' || j.lado === 'verso' || j.lado === 'ambos' ? j.lado : '';
    // Capa/guia/carnê de IPTU e cadastro imobiliário: pra A&F só importam a INSCRIÇÃO e as METRAGENS (Fabio 05/11, Diego: a IA pediu foto nova "com os nomes completos").
    // Problema que não fala da inscrição, das metragens/área ou do imóvel (nome coberto, valores, datas, foto torta) cai; a CND (validade) fica de fora.
    const ehCapaIptu = /^(CAPA IPTU|GUIA IPTU|IPTU|CERTIDAO DE CADASTRO IMOBILIARIO|CADASTRO IMOBILIARIO)/.test(cleanText(j.tipo, 50).toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
    const problemas = (Array.isArray(j.problemas) ? j.problemas : []).map((p: unknown) => cleanText(p, 320)).filter(Boolean)
      .filter((p: string) => !ehCapaIptu || /inscri|metrag|[áa]rea|outro im[óo]vel|endere[çc]o do im[óo]vel|n[ãa]o [ée] (o )?iptu|de outro/i.test(p))
      // Qualquer IPTU (inclusive a CND): o NOME do proprietário nele não é problema (Fabio 13/11) — cai o pedido que só fala disso.
      .filter((p: string) => !/IPTU|CADASTRO IMOBILIARIO/.test(cleanText(j.tipo, 50).toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')) || !/(no nome|em nome|propriet[áa]ri|antig[oa] (dono|dona))/i.test(p) || /venc|validade|inscri|metrag|[áa]rea/i.test(p)).slice(0, 4);
    const assinatura = j.assinatura === 'GOVBR' || j.assinatura === 'PUNHO' ? j.assinatura : undefined;
    const matricula = cleanText(j.matricula, 40), cartorio = cleanText(j.cartorio, 80);
    const ressalva = j.ressalva === 'CONSULTA' || j.ressalva === 'ANTIGA' ? j.ressalva : undefined;
    const dono = cleanText(j.dono, 200);
    const sitLida = j.donoSituacao === 'PARTICIPANTE' || j.donoSituacao === 'OUTRO_SEM_RELACAO' || j.donoSituacao === 'PARENTE_1GRAU' || j.donoSituacao === 'EMPRESA' ? j.donoSituacao : undefined;
    // Nome de empresa nunca é "outra pessoa"/parente, mesmo que o modelo escorregue.
    // IPTU/cadastro imobiliário não diz quem é o dono hoje (Fabio 13/11: pode continuar no nome do antigo proprietário depois da transferência) — nunca entra na pergunta do dono.
    const ehDocIptu = /IPTU|CADASTRO IMOBILIARIO/.test(cleanText(j.tipo, 50).toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
    const donoSituacao = ehDocIptu ? undefined : (sitLida === 'OUTRO_SEM_RELACAO' || sitLida === 'PARENTE_1GRAU') && ehPessoaJuridica(dono) ? 'EMPRESA' : sitLida;
    const donoMenor = cleanText(j.donoMenor, 160);
    const endereco = cleanText(j.enderecoImovel, 140), inscricao = cleanText(j.inscricao, 40);
    // Sexo impresso no documento de identidade de UMA pessoa (arquivo com o RG do casal não diz de quem é).
    const ehIdentidade = /^(RG|CNH|CIN|CARTEIRA DE IDENTIDADE|RNE|CRNM|CERTIDAO DE NASCIMENTO)/.test(cleanText(j.tipo, 50).toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
    const sexoLido = String(j.sexo || '').trim().toUpperCase();
    const sexo: 'M' | 'F' | '' | undefined = ehIdentidade ? ((sexoLido === 'M' || sexoLido === 'F') && !/;/.test(String(j.titular || '')) ? sexoLido : '') : undefined;
    // CPF impresso no documento de identificação de UMA pessoa (Fabio 14/11): RG/CNH com o CPF dispensa o CPF à parte.
    const ehIdent = ehIdentidade || /^(CARTEIRA (FUNCIONAL|PROFISSIONAL|DE IDENTIDADE (MEDICA|PROFISSIONAL))|IDENTIDADE (FUNCIONAL|PROFISSIONAL|MEDICA))/.test(cleanText(j.tipo, 50).toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
    const cpfNoDoc: boolean | undefined = ehIdent && !/;/.test(String(j.titular || '')) ? j.cpfNoDocumento === true : undefined;
    // Filiação (Fabio 14/11): o comprovante de residência vale no nome do cliente, do cônjuge ou dos PAIS — a conferência precisa saber quem são os pais.
    const filiacao = ehIdentidade && !/;/.test(String(j.titular || '')) ? cleanText(j.filiacao, 200) : '';
    const outros = (Array.isArray(j.outros) ? j.outros : String(j.outros || '').split(/\s*;\s*/)).map((x: unknown) => cleanText(x, 80)).filter(Boolean).slice(0, 4);
    const ehMat = /^(MATRICULA|CERTIDAO DE ONUS)/.test(cleanText(j.tipo, 50).toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
    const novas = ehMat && j.matriculaEncerrada === true ? String(j.matriculasNovas || '').split(/\s*;\s*/).map((x) => cleanText(x, 80)).filter(Boolean).slice(0, 6) : [];
    const anteriores = ehMat ? String(j.matriculasAnteriores || '').split(/\s*;\s*/).map((x) => cleanText(x, 40)).filter(Boolean).slice(0, 4) : [];
    const encerrada = ehMat && j.matriculaEncerrada === true ? { quando: cleanText(j.encerradaEm, 12) || undefined, novas } : undefined;
    const gravame = /^(MATRICULA|CERTIDAO DE ONUS)/.test(cleanText(j.tipo, 50).toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '')) ? cleanText(j.gravame, 160) : '';
    // Descritivo da parcela em FOTO/print: o banco pede o PDF que o app do banco gera (Fabio 30/10) — mesmo que a leitura tenha dado OK.
    const ehDescritivo = isDescritivoParcela(cleanText(j.tipo, 50));
    const descritivoImagem = ehDescritivo && !isPdf && resultado === 'OK';
    let atraso = ehDescritivo ? cleanText(j.atraso, 200) : '';
    // Atraso só conta a partir de ~6 meses (Fabio 14/11: "não precisa questionar o cliente, atraso irrelevante; atraso relevante seria algo em torno de 6 meses ou mais"):
    // se a data da parcela vencida mais antiga é de menos de 180 dias e não há 6+ parcelas em aberto, não é atraso pra nós.
    {
      const v = /(\d{2})\/(\d{2})\/(\d{4})/.exec(atraso);
      const qtd = Number((/(\d+)\s*parcelas?\s*(vencidas|em aberto|em atraso)/i.exec(atraso) || [])[1] || 0);
      if (atraso && v && Date.now() - Date.UTC(+v[3], +v[2] - 1, +v[1]) < 180 * 86_400_000 && qtd < 6) atraso = '';
    }
    // Escritura: só informação (se houve a transferência) — nunca vira pedido ao cliente (Fabio 13/11).
    const ehEscritura = /^ESCRITURA/.test(cleanText(j.tipo, 50).toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
    const resultadoFinal = encerrada || descritivoImagem ? 'PROBLEMA' : resultado === 'PROBLEMA' && ((ehCapaIptu && !problemas.length) || ehEscritura) ? 'OK' : resultado;
    const problemasFinal = descritivoImagem
      ? ['O banco pede o descritivo da parcela em PDF, gerado no próprio app do banco do financiamento (extrato das prestações). Consegue me mandar o PDF?']
      : encerrada
      ? [`a matrícula${matricula ? ` nº ${matricula}` : ''} foi ENCERRADA${encerrada.quando ? ` em ${encerrada.quando}` : ''}${novas.length ? `; o imóvel agora tem ${novas.length > 1 ? 'as matrículas' : 'a matrícula'} ${novas.join(' e ')}` : ''} — precisa da certidão da matrícula nova`, ...problemas.filter((p: string) => !/encerr/i.test(p))].slice(0, 4)
      : problemas;
    // Renda bruta mensal do comprovante (Fabio 05/11: o card preenche sozinho a renda pelo comprovante) — vai pro `_docReview` e o renda-comprovante.service soma.
    const rb = j.renda && typeof j.renda === 'object' ? Number(String(j.renda.bruta ?? '').replace(/[^\d.,]/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.')) : 0;
    const renda = rb > 0 && rb < 1_000_000 ? { bruta: Math.round(rb * 100) / 100, fonte: cleanText(j.renda.fonte, 80), competencia: cleanText(j.renda.competencia, 7) } : undefined;
    return { dupla: !!(j2 || opts.teamAnswer), ...(donoMenor ? { donoMenor } : {}), ...(sexo !== undefined ? { sexo } : {}), ...(cpfNoDoc !== undefined ? { cpfNoDoc } : {}), ...(filiacao ? { filiacao } : {}), ...(renda ? { renda } : {}), ...(primeiraLeitura ? { primeiraLeitura } : {}), ...(endereco ? { endereco } : {}), ...(inscricao ? { inscricao } : {}), metragens: j.metragens === true && /IPTU|CADASTRO IMOBILIARIO/.test(cleanText(j.tipo, 50).toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')), tipo: cleanText(j.tipo, 50).toUpperCase(), titular: cleanText(j.titular, 160), ...(outros.length ? { outros } : {}), resultado: resultadoFinal, ...(encerrada ? { encerrada } : {}), ...(anteriores.length ? { anteriores } : {}), problemas: resultadoFinal === 'PROBLEMA' ? problemasFinal : [], lado, emissao: cleanText(j.emissao, 10), observacao: cleanText(j.observacao, 400), ...(assinatura ? { assinatura } : {}), ...(gravame ? { gravame } : {}), ...(atraso ? { atraso } : {}), ...(matricula ? { matricula } : {}), ...(cartorio ? { cartorio } : {}), ...(ressalva ? { ressalva } : {}), ...(donoSituacao ? { donoSituacao } : {}), ...(dono ? { dono } : {}),...(resultado === 'DUVIDA' ? { duvida } : {}), ...(opts.teamAnswer && cleanText(j.regra, 300) ? { regra: cleanText(j.regra, 300) } : {}) };
  } catch { return undefined; }
}

/** Conversa recente (cliente/atendente) — só entra quando a conferência já perguntou ao cliente de quem é o imóvel, pra o leitor ver a resposta. */
const DONO_DITO_RX = /\b(m[aã]e|pai|sogr[oa]|espos[oa]|marido|mulher|c[oô]njuge|companheir[oa]|filh[oa]|irm[aã]o?|av[oóô]|ti[oa]|herdeir|heran[cç]a|invent[aá]rio|esp[oó]lio|falecid)/i;
const DONO_IMOVEL_RX = /\b(casa|im[oó]vel|apartamento|apto|terreno|lote|matr[ií]cula|escritura|iptu|documento d[ao] (casa|im[oó]vel))\b|\bno nome d/i;

/** Frases do CLIENTE, na conversa inteira, que falam de quem é o imóvel (parente, herança…) — vão pro leitor de documentos decidir o vínculo do dono. */
async function donoDitoNaConversa(leadId: string): Promise<string> {
  const msgs = await prisma.message.findMany({ where: { leadId, direction: 'INBOUND', callWaCallId: null, content: { not: '' } }, orderBy: { createdAt: 'desc' }, take: 400, select: { content: true, createdAt: true } });
  const hits = msgs.filter((m) => m.content.length < 800 && !/^(🔔|📋|📎)/.test(m.content) && DONO_DITO_RX.test(m.content) && DONO_IMOVEL_RX.test(m.content)).slice(0, 6).reverse();
  return hits.map((m) => `- ${m.createdAt.toISOString().slice(8, 10)}/${m.createdAt.toISOString().slice(5, 7)}: "${m.content.replace(/\s+/g, ' ').slice(0, 300)}"`).join('\n');
}

async function recentConversation(leadId: string): Promise<string> {
  const msgs = await prisma.message.findMany({ where: { leadId, callWaCallId: null }, orderBy: { createdAt: 'desc' }, take: 14, select: { direction: true, content: true } });
  return msgs.reverse().map((m) => `${m.direction === 'INBOUND' ? 'Cliente' : 'Atendente'}: ${(m.content || '').replace(/\s+/g, ' ').slice(0, 220)}`).join('\n');
}

export function participantsContext(cf: Record<string, any>, leadName: string, setor = ''): string {
  const parts = [
    cf.participante_1 && `1) ${cf.participante_1}${cf.cpf_1 ? ` (CPF ${String(cf.cpf_1).replace(/\D/g, '').replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4')})` : ''}${nomeSocialNota(cf, 1)}`,
    cf.participante_2 && `2) ${cf.participante_2}${cf.cpf_2 ? ` (CPF ${String(cf.cpf_2).replace(/\D/g, '').replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4')})` : ''}${nomeSocialNota(cf, 2)}`,
  ].filter(Boolean).join('\n') || `1) ${leadName}`;
  return `${todayContextLine()}${setor ? `\nSetor: ${setor}` : ''}\nParticipantes do card:\n${parts}\n\nConfira este arquivo.`;
}

/** Regras que a equipe já ensinou respondendo dúvidas de documento (balão "Dúvidas da IA"): as mais recentes que a IA marcou como regra geral e que ninguém desfez. */
export async function learnedDocRules(accountId: string): Promise<string> {
  const rows = await prisma.aiTeamQuestion.findMany({
    where: { accountId, kind: 'DOC_QUESTION', status: 'ANSWERED', knowledgeTitle: { not: null } },
    orderBy: { answeredAt: 'desc' }, take: 25, select: { knowledgeTitle: true, question: true, answer: true },
  });
  return rows.map((r) => `- ${r.knowledgeTitle} (dúvida: ${cleanText(r.question, 200)} → equipe: ${cleanText(r.answer, 300)})`).join('\n');
}

/** A equipe respondeu a dúvida de um documento: a IA reconfere o MESMO arquivo com a resposta e grava o veredito no card (cache). Devolve o veredito (undefined = não deu pra reler). */
export async function resolveDocDoubt(accountId: string, leadId: string, attachmentId: string, pergunta: string, resposta: string): Promise<DocReview | undefined> {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { name: true, customFields: true, pipeline: { select: { department: { select: { name: true } } } } } });
  const att = await prisma.messageAttachment.findFirst({ where: { id: attachmentId, leadId }, select: { id: true, driveFileId: true, data: true, mimeType: true, fileName: true, createdAt: true } });
  if (!lead || !att) return undefined;
  const cf0 = (lead.customFields || {}) as Record<string, any>;
  const r = await reviewAttachment(accountId, att, participantsContext(cf0, lead.name, lead.pipeline?.department?.name || ''), { teamAnswer: { pergunta, resposta }, learned: await learnedDocRules(accountId).catch(() => '') });
  if (!r) return undefined;
  const fresh = await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true } });
  const cache = { ...((((fresh?.customFields || {}) as any)._docReview as Record<string, DocReview>) || {}), [attachmentId]: r };
  await prisma.lead.update({ where: { id: leadId }, data: { customFields: { ...((fresh?.customFields || {}) as any), _docReview: cache, _docProblemSig: null } } });
  await (require('./imovel-terceiro.service') as typeof import('./imovel-terceiro.service')).avisarSantanderTerceiro(accountId, leadId).catch(() => {});
  // A dúvida do documento costuma ser de identidade: com o sexo impresso, o Gênero do card segue o documento (Fabio 07/11).
  if (r.sexo) await (require('./genero.service') as typeof import('./genero.service')).atualizarGeneroPeloDocumento(leadId).catch(() => {});
  return r;
}

/** Documentos de identidade lidos ANTES de a leitura pegar o sexo (sem a chave `sexo` no `_docReview`): relê cada um só pra saber o sexo impresso e grava
 *  SÓ esse campo (o resto da leitura fica como estava). Depois o Gênero do card segue o documento. Sob demanda (POST /leads/:id/genero-documento). */
export async function relerSexoDosDocumentos(accountId: string, leadId: string): Promise<{ relidos: number; comSexo: number }> {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { name: true, customFields: true, pipeline: { select: { department: { select: { name: true } } } } } });
  if (!lead) return { relidos: 0, comSexo: 0 };
  const cf = (lead.customFields || {}) as Record<string, any>;
  const rev = (cf._docReview || {}) as Record<string, DocReview>;
  const ids = Object.keys(rev).filter((id) => rev[id] && !('sexo' in rev[id]) && /^(RG|CNH|CIN|CARTEIRA DE IDENTIDADE|RNE|CRNM|CERTIDAO DE NASCIMENTO)/.test(String(rev[id].tipo || '').toUpperCase()) && !/;/.test(String(rev[id].titular || ''))).slice(0, 8);
  let relidos = 0, comSexo = 0;
  for (const id of ids) {
    const att = await prisma.messageAttachment.findFirst({ where: { id, leadId }, select: { id: true, driveFileId: true, data: true, mimeType: true, fileName: true, createdAt: true } });
    if (!att) continue;
    const r = await reviewAttachment(accountId, att, participantsContext(cf, lead.name, lead.pipeline?.department?.name || '')).catch(() => undefined);
    if (!r) continue;
    relidos++;
    const sexo = r.sexo || '';
    if (sexo) comSexo++;
    await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = jsonb_set("customFields", ARRAY['_docReview', ${id}, 'sexo']::text[], to_jsonb(${sexo}::text), true) WHERE id = ${leadId} AND "customFields"->'_docReview' ? ${id}`;
  }
  if (comSexo) await (require('./genero.service') as typeof import('./genero.service')).atualizarGeneroPeloDocumento(leadId).catch(() => {});
  return { relidos, comSexo };
}

export interface ReviewSummary {
  /** Revisões novas desta rodada (pra nota no card). */
  novas: { arquivo: string; r: DocReview; attId?: string }[];
  /** Problemas que valem agora (a revisão MAIS RECENTE de cada tipo+titular; frente/verso de RG/CNH somados). */
  problemas: { doc: string; texto: string[] }[];
  /** Documentos em DÚVIDA (a IA levou a pergunta pra equipe, no balão): seguram o card até a equipe responder. */
  duvidas: { attachmentId: string; arquivo: string; doc: string; pergunta: string }[];
  /** Documento do imóvel em nome de OUTRA pessoa sem vínculo explicado: a conferência pergunta ao cliente de quem é. empresa = dono é pessoa jurídica (pergunta a matrícula individual, não o parentesco). */
  donoPendente: { attachmentId: string; doc: string; dono: string; empresa?: boolean }[];
  /** Documentos conferidos e OK (rótulo). */
  ok: string[];
  /** Pedidos que a leitura de UM arquivo gerou, mas OUTRO arquivo já atende (não vão ao cliente). */
  atendidos?: { doc: string; texto: string; por: string }[];
  /** A certidão de ônus/matrícula chegou INTEIRA (nenhuma folha/página faltando nem ilegível). Só com ela o CRM fala do proprietário com o cliente (Fabio 18/12). */
  certidaoInteira?: boolean;
  /** Todos os documentos recebidos já foram lidos (nenhuma leitura falhou ou ficou pra depois). */
  todosLidos?: boolean;
}

const DOC_CERTIDAO = /^(MATRICULA|CERTIDAO DE ONUS)/;
const semAcentoUp = (s: string) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase();
/** Pedido sobre o DONO do imóvel ("ainda mostra X como proprietário", ITBI, escritura) × pedido de PARTE da certidão (folha, página, verso, ilegível). */
export const FALA_DO_DONO = /propriet[áa]ri|no nome d|em nome d|\bITBI\b|escritura|transmitente|adquirente/i;
const FALTA_PARTE = /folha|p[áa]gina|verso|frente|complet|inteir|cortad|ileg[ií]vel|capa|continua|segue|faltam?\b/i;
/** O texto do pedido fala SÓ do dono do imóvel (nada de folha/página faltando). */
export const pedidoSoDoDono = (t: string) => FALA_DO_DONO.test(t) && !FALTA_PARTE.test(t);
export const ehRotuloCertidao = (rotulo: string) => DOC_CERTIDAO.test(semAcentoUp(rotulo));

/** A certidão de ônus/matrícula está INTEIRA (Fabio 18/12, Jonathan: a IA leu só a folha 2 de 4, viu o dono ANTIGO e perguntou "quem é essa pessoa pra você" — o imóvel já era
 *  dele, registro na folha 3): chegou certidão e nenhuma está com pedido de folha/página/verso faltando ou ilegível. Pedido que fala só do dono não conta como "incompleta". Pura. */
export function certidaoEstaInteira(ok: string[], problemas: { doc: string; texto: string[] }[]): boolean {
  const comProblema = problemas.filter((p) => ehRotuloCertidao(p.doc));
  if (!ok.some(ehRotuloCertidao) && !comProblema.length) return false; // nenhuma certidão/matrícula ainda
  return !comProblema.some((p) => p.texto.some((t) => !pedidoSoDoDono(t)));
}

/** Arquivo com documento de MAIS DE UMA pessoa (RG do casal no mesmo PDF — Wagner 28/10): a leitura devolve "A; B" no titular; cada pessoa conta como um documento dela. Pura (testável). */
export function porTitular(r: DocReview): DocReview[] {
  const nomes = String(r.titular || '').split(/\s*;\s*/).filter(Boolean);
  return nomes.length > 1 ? nomes.map((titular) => ({ ...r, titular })) : [r];
}

const docKey = (r: DocReview) => `${r.tipo}|${r.titular.split(' ').slice(0, 2).join(' ')}`.toUpperCase();
const docLabel = (r: DocReview) => (r.titular ? `${r.tipo} (${r.titular.split(' ').slice(0, 2).join(' ')})` : r.tipo);

const soDigitos = (x: string | undefined) => String(x || '').replace(/\D/g, '');
const normEnd = (x: string) => x.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
const STOP_END = new Set(['R', 'RUA', 'AV', 'AVENIDA', 'TRAV', 'TRAVESSA', 'DA', 'DE', 'DO', 'DAS', 'DOS', 'N', 'NO', 'APTO', 'AP', 'APT', 'APARTAMENTO', 'BLOCO', 'BL', 'ED', 'EDIFICIO', 'RES', 'RESIDENCIAL', 'BAIRRO', 'CEP']);

/** Mesmo imóvel? true/false quando dá pra afirmar; null quando falta dado (nunca acusa sem certeza). Inscrição imobiliária manda; sem ela, compara rua + número da porta. Pura (testável). */
export function sameProperty(a: { endereco?: string; inscricao?: string }, b: { endereco?: string; inscricao?: string }): boolean | null {
  const ia = soDigitos(a.inscricao), ib = soDigitos(b.inscricao);
  // O boletim cadastral da prefeitura traz a inscrição com sufixo ("01.02.040.0484.005 / 9560"): um número que COMEÇA com o outro é o mesmo imóvel (Luiz 21/10: o cadastro virou "IPTU de outro imóvel" por causa do "/ 9560").
  if (ia.length >= 8 && ib.length >= 8 && (ia.length === ib.length || ia.startsWith(ib) || ib.startsWith(ia))) return ia === ib || ia.startsWith(ib) || ib.startsWith(ia);
  // 28/10 (Wagner): a capa do IPTU de Praia Grande traz a inscrição da prefeitura (170.171.007) e a matrícula, a do cadastro (2.03.07.002.006.0035-4) — numerações diferentes
  // do MESMO apto, e o cliente ouviu "esse IPTU é de outro imóvel". Inscrições de tamanhos diferentes não se comparam: decide pelo endereço.
  if (!a.endereco || !b.endereco) return null;
  // Lote e quadra (Fabio 18/11, Nadja/João): a certidão do "Lote 09 da Quadra 18" e o cadastro do "Quadra 19, Lote 4" são lotes diferentes; a escritura do "Lote nº 004, Quadra 019"
  // e o cadastro do "Quadra 19, Lote 4" são o MESMO. Com lote e quadra nos dois, decidem eles.
  const la = loteQuadra(a.endereco), lb = loteQuadra(b.endereco);
  if (la && lb) return la.lote === lb.lote && la.quadra === lb.quadra;
  // Sem lote/quadra nos dois: compara rua + número da porta — sem o CEP e sem os números do lote/quadra (eram lidos como "número da porta"). Antes a "rua em comum" podia ser
  // só o bairro ("Serraria") e o carnê do IPTU (Av. ..., 2553) virava "IPTU de outro imóvel" contra a certidão que descreve só "Lote 09 da Quadra 18".
  const limpa = (e: string) => normEnd(e.replace(/\bCEP\b[:\s]*[\d.\-]{8,10}/gi, ' ').replace(/\b\d{2}\.?\d{3}-\d{3}\b/g, ' ')).replace(/\b(LOTE|LT|QUADRA|QD)\s*(N\s*)?\d{1,4}[A-Z]?\b/g, ' ').replace(/\s+/g, ' ').trim();
  const ta = limpa(a.endereco).split(' '), tb = limpa(b.endereco).split(' ');
  const rua = (t: string[]) => t.filter((w) => !STOP_END.has(w) && !/^\d+$/.test(w));
  const compartilhaRua = rua(ta).some((w) => w.length > 3 && rua(tb).includes(w));
  if (!compartilhaRua) return null; // descrição de outro jeito (matrícula antiga: "esquina com..."): não dá pra afirmar
  // números dos dois endereços (porta, apto): só acusa "outro imóvel" quando NÃO há nenhum número em comum — conservador (um doc com só a porta e outro com porta+apto contam como o mesmo)
  const nums = (t: string[]) => t.filter((w) => /^\d{1,5}$/.test(w)).map((w) => String(Number(w))); // "004" = "4"
  const na = nums(ta), nb = nums(tb);
  if (!na.length || !nb.length) return null;
  return na.some((n) => nb.includes(n));
}

/** Lote e quadra escritos no endereço ("Lote nº 004, Quadra 019", "QD 19 LT 4"), sem zero à esquerda; null se faltar um dos dois. Pura (testável). */
export function loteQuadra(endereco?: string): { lote: string; quadra: string } | null {
  const t = normEnd(String(endereco || ''));
  const lote = /\b(?:LOTE|LT)\s*(?:N\s*)?0*(\d{1,4}[A-Z]?)\b/.exec(t)?.[1];
  const quadra = /\b(?:QUADRA|QD)\s*(?:N\s*)?0*(\d{1,4}[A-Z]?)\b/.exec(t)?.[1];
  return lote && quadra ? { lote, quadra } : null;
}

/** IPTU/cadastro de OUTRO imóvel: compara cada documento de IPTU com o imóvel do cliente (cadastro imobiliário/matrícula em nome do participante primeiro). Devolve o texto do problema por documento. Pura (testável). */
export function iptuDeOutroImovel(docs: DocReview[], todos: DocReview[] = docs): Map<DocReview, string> {
  const out = new Map<DocReview, string>();
  const tipoN = (r: DocReview) => r.tipo.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase();
  const ehIptu = (r: DocReview) => /IPTU|CADASTRO IMOBILIARIO/.test(tipoN(r));
  const iptus = docs.filter((r) => ehIptu(r) && (r.endereco || r.inscricao));
  if (!iptus.length) return out;
  const emNomeDoCliente = (r: DocReview) => r.donoSituacao === 'PARTICIPANTE';
  const ehMatricula = (r: DocReview) => /^(MATRICULA|CERTIDAO DE ONUS)/.test(tipoN(r));
  const refs = [
    ...docs.filter((r) => /CADASTRO IMOBILIARIO/.test(tipoN(r)) && emNomeDoCliente(r) && (r.endereco || r.inscricao)),
    ...docs.filter((r) => ehMatricula(r) && r.endereco),
  ];
  // Título do imóvel EM NOME DO PARTICIPANTE (escritura, contrato de compra e venda): se ele bate com o IPTU e não com a certidão, quem é de outro imóvel é a CERTIDÃO, não o IPTU
  // (Fabio 18/11, Nadja/João: a certidão que ela tirou no cartório é do Lote 09 da Quadra 18; a escritura do João, o IPTU e o cadastro são do Lote 4 da Quadra 19 — ela ouviu
  // "esse IPTU é de outro imóvel" e a pergunta do habite-se saiu da certidão do lote errado).
  const titulos = todos.filter((r) => /^(ESCRITURA|CONTRATO|COMPROMISSO|PROMESSA|INSTRUMENTO PARTICULAR)/.test(tipoN(r)) && emNomeDoCliente(r) && r.endereco);
  for (const r of iptus) {
    for (const ref of refs) {
      if (ref === r) continue;
      if (sameProperty(r, ref) === false) {
        const titulo = ehMatricula(ref) ? titulos.find((t) => sameProperty(t, r) === true && sameProperty(t, ref) === false) : undefined;
        if (titulo) {
          if (!out.has(ref)) out.set(ref, `essa certidão parece ser de outro imóvel (${cleanText(ref.endereco, 85)}) — a escritura e o IPTU que você mandou são de ${cleanText(titulo.endereco, 85)}. Consegue conferir com o cartório e me mandar a certidão de ônus/matrícula desse imóvel?`);
          break;
        }
        out.set(r, `esse IPTU é de outro imóvel${r.endereco ? ` (${r.endereco})` : ''} — o seu é ${ref.endereco ? cleanText(ref.endereco, 85) : 'o imóvel da proposta'}. Manda o IPTU do imóvel da proposta`);
        break;
      }
    }
  }
  return out;
}

/** Ids das certidões de ônus/matrícula que são de OUTRO imóvel (a escritura do participante e o IPTU batem entre si e não com ela). A pergunta do habite-se não sai delas. Pura. */
export function certidoesDeOutroImovel(rev: Record<string, DocReview>): Set<string> {
  const docs = Object.values(rev || {}).filter((r): r is DocReview => !!r && r.resultado !== 'NAO_DOCUMENTO' && r.resultado !== 'DUVIDA' && typeof r.tipo === 'string');
  const m = iptuDeOutroImovel(docs, docs);
  return new Set(Object.keys(rev || {}).filter((id) => rev[id] && m.has(rev[id]) && /^(MATRICULA|CERTIDAO DE ONUS)/.test(String(rev[id].tipo).normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase())));
}

/** Situação ATUAL da documentação a partir das leituras guardadas (sem IA): a leitura mais recente de cada tipo+titular (reenviou corrigido → o problema antigo some), RG/CNH somando
 *  os lados, IPTU de outro imóvel, dúvidas com a equipe e dono do imóvel a esclarecer. Usada pela conferência (reviewReceivedDocs) e pelo painel de documentos do card (Fabio 03/11). Pura (testável). */
export function situacaoDosDocumentos(atts: { id: string; fileName?: string | null }[], cache: Record<string, DocReview>, cf: Record<string, any>): Pick<ReviewSummary, 'problemas' | 'duvidas' | 'donoPendente' | 'ok'> & { ordered: DocReview[] } {
  const ordered = atts.map((a) => cache[a.id]).filter((r): r is DocReview => !!r && r.resultado !== 'NAO_DOCUMENTO' && r.resultado !== 'DUVIDA').flatMap(porTitular);
  const latest = new Map<string, DocReview>();
  const lados = new Map<string, Set<string>>();
  // Quantas fotos/arquivos OK de RG/CNH chegaram de cada pessoa (27/10, Fernanda Karita: as 4 fotos do RG da Nildinete — os dois lados, mandados 2 vezes — saíram todas como "frente"
  // e o cliente foi cobrado do verso). 2 ou mais arquivos diferentes do documento da mesma pessoa = frente e verso: não pede o outro lado.
  const fotosId = new Map<string, number>();
  const isId = (r: DocReview) => /^(RG|CNH)\b/.test(r.tipo);
  for (const r of ordered) {
    // RG/CNH sem nome legível (ex.: foto só do verso): não vira documento à parte — o lado conta pro RG/CNH do titular que já chegou.
    if (isId(r) && !r.titular) {
      const donos = [...latest.entries()].filter(([, v]) => v.tipo === r.tipo);
      if (donos.length && r.lado && r.resultado === 'OK') {
        for (const [k] of donos) {
          const s = lados.get(k) || new Set<string>();
          if (r.lado === 'ambos') { s.add('frente'); s.add('verso'); } else s.add(r.lado);
          lados.set(k, s);
        }
      }
      continue;
    }
    latest.set(docKey(r), r);
    if (isId(r) && r.resultado === 'OK') fotosId.set(docKey(r), (fotosId.get(docKey(r)) || 0) + 1);
    if (/^(RG|CNH)\b/.test(r.tipo) && r.lado && r.resultado === 'OK') {
      const s = lados.get(docKey(r)) || new Set<string>();
      // CNH de papel aberta numa foto só (Fabio 14/11, Nalia: "ela mandou foto da CNH completa, por que pediria foto do verso?"): a leitura marcou "frente", mas leu a DATA DE
      // EMISSÃO, que fica na metade de baixo (o verso) — então os dois lados estão na foto.
      const lado = /^CNH\b/.test(r.tipo) && r.lado === 'frente' && /^\d{4}-\d{2}-\d{2}$/.test(String(r.emissao || '')) ? 'ambos' : r.lado;
      if (lado === 'ambos') { s.add('frente'); s.add('verso'); } else s.add(lado);
      lados.set(docKey(r), s);
    }
  }
  const problemas: ReviewSummary['problemas'] = [];
  const ok: string[] = [];
  const iptuErrado = iptuDeOutroImovel([...latest.values()], ordered);
  for (const [k, r] of latest) {
    const texto = r.resultado === 'PROBLEMA' ? [...r.problemas] : [];
    if (iptuErrado.has(r)) texto.push(iptuErrado.get(r)!);
    if (/^(RG|CNH)\b/.test(r.tipo) && r.resultado === 'OK') {
      const s = lados.get(k) || new Set<string>();
      if (!(s.has('frente') && s.has('verso')) && (fotosId.get(k) || 0) < 2) texto.push(`chegou só ${s.has('frente') ? 'a frente' : s.has('verso') ? 'o verso' : 'um lado'} — consegue me mandar ${s.has('frente') ? 'também o verso' : s.has('verso') ? 'também a frente' : 'frente e verso'}?`);
    }
    // Documento que "não serve pro processo" (ex.: declaração de quitação do condomínio — resposta da equipe) NÃO é um problema a corrigir: não trava a documentação nem volta a ser cobrado (Fabio 21/10).
    // IPTU no nome do antigo proprietário não é problema (Fabio 13/11) — vale também pras leituras guardadas de antes da regra.
    const ehIptuR = /IPTU|CADASTRO IMOBILIARIO/.test(r.tipo.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase());
    // Escritura não precisa vir completa (Fabio 13/11) — vale também pras leituras guardadas de antes da regra.
    if (/^ESCRITURA/.test(r.tipo.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase())) texto.length = 0;
    const bloqueantes = texto.filter((t) => !/n[ãa]o serve (pro|para o|para) processo/i.test(t))
      .filter((t) => !ehIptuR || !/(no nome|em nome|propriet[áa]ri|antig[oa] (dono|dona))/i.test(t) || /venc|validade|inscri|metrag|[áa]rea/i.test(t));
    if (bloqueantes.length) problemas.push({ doc: docLabel(r), texto: bloqueantes });
    else ok.push(docLabel(r));
  }
  const duvidas = atts.filter((a) => cache[a.id]?.resultado === 'DUVIDA').map((a) => ({ attachmentId: a.id, arquivo: a.fileName || a.id, doc: cache[a.id].tipo || 'documento', pergunta: cache[a.id].duvida || '' }));
  // Dono do imóvel em nome de OUTRA pessoa sem vínculo explicado (a leitura mais recente de cada documento).
  const donoPendente: ReviewSummary['donoPendente'] = [];
  const vistos = new Set<string>();
  // Matrícula/escritura já no nome do cliente (ou de parente) chegou: a da empresa (loteadora/construtora, matrícula-mãe) fica pra trás — não pergunta mais.
  const temNoNomeDele = atts.some((a) => { const r = cache[a.id]; return !!r && (r.donoSituacao === 'PARTICIPANTE' || r.donoSituacao === 'PARENTE_1GRAU') && /^(MATRICULA|CERTIDAO DE ONUS|ESCRITURA)/.test(r.tipo.normalize('NFD').replace(/[\u0300-\u036f]/g, '')); });
  // A CERTID\u00c3O/MATR\u00cdCULA mostra o im\u00f3vel no nome dele (ou de parente): o outro nome que outra folha/certid\u00e3o/escritura mostra \u00e9 dono ANTERIOR \u2014 n\u00e3o pergunta (Fabio 18/12, Jonathan:
  // a folha 2 mostrava os antigos donos e a folha 3 o registro da compra por ele). Escritura no nome dele n\u00e3o basta: a que vale \u00e9 a do cart\u00f3rio de registro.
  const certidaoNoNomeDele = atts.some((a) => { const r = cache[a.id]; return !!r && (r.donoSituacao === 'PARTICIPANTE' || r.donoSituacao === 'PARENTE_1GRAU') && DOC_CERTIDAO.test(semAcentoUp(r.tipo)); });
  for (const a of (cf._transferenciaPendente ? [] : [...atts].reverse())) { // cliente já disse que não transferiu a escritura: não pergunta de quem é o imóvel
    const r = cache[a.id];
    if (!r || !r.dono || vistos.has(r.dono.toUpperCase())) continue;
    if (/IPTU|CADASTRO IMOBILIARIO/.test(r.tipo.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase())) continue; // IPTU não diz quem é o dono hoje (Fabio 13/11)
    const empresa = r.donoSituacao === 'EMPRESA' || (r.donoSituacao === 'OUTRO_SEM_RELACAO' && ehPessoaJuridica(r.dono)); // leituras antigas (antes de 27/10) vieram como OUTRO_SEM_RELACAO
    if (r.donoSituacao !== 'OUTRO_SEM_RELACAO' && !empresa) continue;
    if (empresa && temNoNomeDele) continue;
    if (certidaoNoNomeDele) continue;
    vistos.add(r.dono.toUpperCase());
    donoPendente.push({ attachmentId: a.id, doc: r.tipo, dono: r.dono, ...(empresa ? { empresa: true } : {}) });
  }
  return { ordered, problemas, ok, duvidas, donoPendente };
}

/** Fotos da MESMA matrícula, uma por folha (classificador: "MAT 26027 FICHA 2 VERSO"): se a última foto de cada folha cobre da ficha 1 até a última, sem buraco, e a
 *  última não diz que continua ("segue na folha 03"), o problema de "falta folha/verso/página" (ou de estar na capa/livro) de cada foto deixa de valer — a matrícula
 *  está completa no conjunto. Devolve true se mudou alguma leitura. Pura sobre `cache`. */
export function matriculaPorFolhas(cache: Record<string, DocReview>, info: Record<string, { type: string; folha?: string } | null>, atts: { id: string; createdAt: Date }[]): boolean {
  const quando = new Map(atts.map((a) => [a.id, a.createdAt.getTime()]));
  const grupos = new Map<string, { id: string; ordem: number; t: number }[]>();
  for (const [id, i] of Object.entries(info)) {
    if (!i?.folha || !cache[id]) continue;
    const mat = ((/MAT\s*([\d.]+)/i.exec(i.folha) || [])[1] || '').replace(/\D/g, '');
    const n = Number((/FICHA\s*(\d+)/i.exec(i.folha) || [])[1]);
    if (!mat || !(n > 0)) continue;
    grupos.set(mat, [...(grupos.get(mat) || []), { id, ordem: n * 2 + (/VERSO/i.test(i.folha) ? 1 : 0), t: quando.get(id) || 0 }]);
  }
  const DE_FOLHA = /folha|verso|p[aá]gina|segue|continua|come[cç]a no meio|meio de|capa|livro|fich[aá]rio|encaderna|pasta/i;
  const CONTINUA = /segue (no|na|para)|continua (no|na)|p[aá]gina seguinte|pr[oó]xima folha|(folha|ficha) (0?3|0?4|0?5)\b/i;
  let mudou = false;
  for (const [mat, fotos] of grupos) {
    const ultimaPorOrdem = new Map<number, { id: string; t: number }>();
    for (const f of fotos) { const u = ultimaPorOrdem.get(f.ordem); if (!u || f.t > u.t) ultimaPorOrdem.set(f.ordem, { id: f.id, t: f.t }); }
    const ordens = [...ultimaPorOrdem.keys()].sort((a, b) => a - b);
    if (ordens[0] !== 2) continue; // falta a ficha 1 (frente)
    if (ordens.some((o, k) => k > 0 && o !== ordens[k - 1] + 1)) continue; // buraco entre as folhas
    const ultima = cache[ultimaPorOrdem.get(ordens[ordens.length - 1])!.id];
    if (ultima && ultima.resultado === 'PROBLEMA' && (ultima.problemas || []).some((p) => CONTINUA.test(p) && !/falta(m)? a(s)? (folha|ficha) 0?1\b|anterior/i.test(p))) continue; // a última diz que continua
    // "Página 1 de 2" na última foto = falta página (Fabio 16/11, Francisco: a leitura pediu a página 2 e esta junção apagou o pedido — "página" contava como problema de folha resolvido).
    if (ultima && ultima.resultado === 'PROBLEMA' && (ultima.problemas || []).some((p) => { const m = /p[aá]gina\s*(\d+)\s*(?:de|\/)\s*(\d+)/i.exec(p); return !!m && Number(m[1]) < Number(m[2]); })) continue;
    const usadas = new Set([...ultimaPorOrdem.values()].map((u) => u.id));
    for (const f of fotos) {
      const r = cache[f.id];
      if (!r || r.resultado !== 'PROBLEMA' || r.corrigidoPor) continue;
      if (!(r.problemas || []).every((p) => DE_FOLHA.test(p))) continue; // tem outro problema (ilegível, outro imóvel…): fica
      cache[f.id] = { ...r, resultado: 'OK', problemas: [], observacao: `${r.observacao ? `${r.observacao} ` : ''}(matrícula ${mat} conferida no conjunto das fotos: ${ordens.length} folha(s), da ficha 1 em diante${usadas.has(f.id) ? '' : '; esta foto foi substituída por uma mais nova da mesma folha'})`.trim() };
      mudou = true;
    }
  }
  return mudou;
}

/** Lê os documentos que ainda não foram lidos e devolve a situação atual de cada um. */
export async function reviewReceivedDocs(accountId: string, leadId: string, opts: { releCertidao?: boolean } = {}): Promise<ReviewSummary | null> {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, accountId }, select: { name: true, customFields: true, pipeline: { select: { department: { select: { name: true } } } } } });
  if (!lead) return null;
  const atts = (await prisma.messageAttachment.findMany({
    where: { leadId, message: { direction: 'INBOUND' } },
    orderBy: { createdAt: 'asc' },
    select: { id: true, driveFileId: true, data: true, mimeType: true, fileName: true, createdAt: true },
  })).filter((a) => !/^(audio|video)\//.test(a.mimeType) && !isStickerAttachment(a) && !isScreenshotAttachment(a));
  if (!atts.length) return null;

  const info = await getDocInfo(accountId, leadId, atts); // classificação barata: pula o que não é documento
  const cf0 = (lead.customFields || {}) as Record<string, any>;
  const ehFhRev = /habitacional/i.test(lead.pipeline?.department?.name || '');
  const cache: Record<string, DocReview> = { ...((cf0._docReview as Record<string, DocReview>) || {}) };
  let context = participantsContext(cf0, lead.name, lead.pipeline?.department?.name || '');
  // Já perguntamos de quem é o imóvel: com texto novo do cliente depois da pergunta, relê o documento com a conversa (a resposta dele decide).
  const donoPerguntadoEm: string | undefined = cf0._donoAskedAt;
  let releDono = false;
  if (donoPerguntadoEm) {
    releDono = (await prisma.message.count({ where: { leadId, direction: 'INBOUND', createdAt: { gt: new Date(donoPerguntadoEm) }, content: { not: '' }, attachments: { none: {} } } })) > 0;
    context = `${context}\n\nCONVERSA RECENTE:\n${await recentConversation(leadId)}`;
  }
  // O que o cliente JÁ DISSE sobre o dono do imóvel em qualquer ponto da conversa (Fabio 03/11, Eva: disse em 15/10 "a casa está no nome da minha mãe" e a conferência de 02/11,
  // que só via as 14 últimas mensagens, perguntou "quem é essa pessoa pra você"). Leitura antiga de dono "sem vínculo" que não viu essas frases é refeita 1x.
  const donoDito = await donoDitoNaConversa(leadId).catch(() => '');
  if (donoDito) context = `${context}\n\nO QUE O CLIENTE JÁ DISSE SOBRE O DONO DO IMÓVEL (conversa inteira):\n${donoDito}`;
  const learned = await learnedDocRules(accountId).catch(() => '');
  const novas: ReviewSummary['novas'] = [];
  const leituraFalhou: { id: string; nome: string }[] = [];
  const duvidasNovas: { attId: string; arquivo: string; r: DocReview }[] = [];
  // O leitor completo (com raciocínio) acerta mais que o classificador barato: documento do IMÓVEL que o classificador tratou como pessoal
  // (capa de IPTU lida como "comprovante de residência" em nome de empresa — Maria Antônia, 15/10) passa a valer pelo que o leitor disse.
  const infoFix: Record<string, string> = {};
  // Leitura guardada ARQUIVO POR ARQUIVO (Fabio 12/11): a gravação em `_docReview` é só no fim, e o reinício do servidor no meio de 24 documentos (~6 min)
  // jogava fora tudo que já tinha sido lido. `_docReviewParcial` guarda cada leitura assim que sai; a rodada seguinte (retomada no boot ou a próxima
  // conferência) usa a leitura sem pagar de novo e trata como lida AGORA (anotação "A IA leu", número da matrícula, renda, gênero…); a gravação do fim apaga a chave.
  const parcial = (cf0._docReviewParcial || {}) as Record<string, { r: DocReview; info?: string }>;
  for (const a of atts) {
    // Leitura CORRIGIDA pela equipe no painel de documentos (Fabio 03/11): nunca relê — nem pelo dono dito na conversa, nem pelas metragens.
    const corrigida = !!cache[a.id]?.corrigidoPor;
    const guardada = parcial[a.id];
    if (guardada?.r && !corrigida && info[a.id]) {
      cache[a.id] = guardada.r;
      novas.push({ arquivo: a.fileName || a.id, r: guardada.r, attId: a.id });
      if (guardada.info) infoFix[a.id] = guardada.info;
      if (guardada.r.resultado === 'DUVIDA') duvidasNovas.push({ attId: a.id, arquivo: a.fileName || 'documento', r: guardada.r }); // lida antes de um reinício: também passa pela documentação toda
      continue;
    }
    const reler = !corrigida && (releDono || (!!donoDito && !cache[a.id]?.leuDonoDito)) && (cache[a.id]?.donoSituacao === 'OUTRO_SEM_RELACAO' || cache[a.id]?.donoSituacao === 'EMPRESA');
    // Leitura antiga de documento da PREFEITURA (IPTU/cadastro) sem o campo "metragens": relê uma vez pra saber se ele mostra as metragens (Fabio 20/10).
    const semMetragens = !corrigida && !!cache[a.id] && /IPTU|CADASTRO IMOBILIARIO/.test(String(cache[a.id].tipo || '')) && cache[a.id].metragens === undefined;
    // Botão "Conferir documentos" (só ele: não avisa o cliente): matrícula/ônus/escritura/certidão/contrato lido antes da regra do papel fotografado (capa, folha ou verso faltando —
    // Fabio 04/11 e 05/11) e da 2ª conferência é relido 1x.
    const releCert = !corrigida && !!opts.releCertidao && !!cache[a.id] && /^(MATRICULA|CERTIDAO|ESCRITURA|CONTRATO)/.test(String(cache[a.id].tipo || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')) && !cache[a.id].dupla;
    // Financiamento Habitacional: \u00f4nus/matr\u00edcula/escritura lida antes de 11/11 sem o nome dos donos (s\u00e3o os VENDEDORES \u2014 Fabio 11/11: "vendedor deve bater com os mesmos da \u00f4nus") \u2014 rel\u00ea 1x.
    const semVendedor = ehFhRev && !corrigida && !!cache[a.id] && !cache[a.id].dono && !cache[a.id].leuVendedor && cache[a.id].resultado !== 'NAO_DOCUMENTO' && DOC_DO_VENDEDOR.test(String(cache[a.id].tipo || '').normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
    if ((cache[a.id] && !reler && !semMetragens && !releCert && !semVendedor) || info[a.id] === null || info[a.id] === undefined) continue;
    let r = await reviewAttachment(accountId, a, context, { learned });
    if (!r) { leituraFalhou.push({ id: a.id, nome: a.fileName || a.id }); continue; } // a leitura não saiu: conta a falha (3 seguidas viram aviso à equipe — antes ficava em silêncio e a matrícula do Edson ficou sem leitura)
    // Renda DISPENSADA neste card (marca _rendaDispensada, Fabio 21/10 — Luiz): documento de renda não tem o que conferir — sem problema e sem pergunta à equipe (o extrato de abril virou "dúvida" à toa).
    if (cf0._rendaDispensada && /EXTRATO BANC|CONTRACHEQUE|HOLERITE|IMPOSTO DE RENDA|DECLARACAO DE RENDA|COMPROVANTE DE RENDA/.test(String(r.tipo || '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')) && (r.resultado === 'DUVIDA' || r.resultado === 'PROBLEMA')) {
      r = { ...r, resultado: 'OK', problemas: [], duvida: '', observacao: `${r.observacao ? r.observacao + ' ' : ''}(renda dispensada neste card)`.trim() };
    }
    if (donoDito && r.dono) r.leuDonoDito = true;
    if (ehFhRev && DOC_DO_VENDEDOR.test(String(r.tipo || '').normalize('NFD').replace(/[̀-ͯ]/g, ''))) r.leuVendedor = true;
    cache[a.id] = r;
    novas.push({ arquivo: a.fileName || a.id, r, attId: a.id });
    const tipoLido = r.tipo.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9 ]/g, '').trim().toUpperCase();
    if (tipoLido && r.resultado !== 'NAO_DOCUMENTO' && isPropertyDocType(tipoLido) && !isPropertyDocType(info[a.id]!.type)) infoFix[a.id] = `${tipoLido}|`;
    // O contrário também (Fabio 16/11, Francisco): o classificador chamou de "GUIA IPTU" o carnê de INTERNET (tem código de barras e vencimento) e o leitor viu boleto de
    // internet — a pasta guardou como IPTU no IMOVEL e a conferência deu o IPTU como entregue. Leitor diz que NÃO é do imóvel e não fala de IPTU/prefeitura → vale o leitor.
    else if (tipoLido && r.resultado !== 'DUVIDA' && !isPropertyDocType(tipoLido) && isPropertyDocType(info[a.id]!.type)
      && !/IPTU|PREFEITURA|IMOBILI|TRIBUT|MUNICIP|CARTORIO|MATRICULA/i.test(`${r.tipo} ${r.observacao || ''}`.normalize('NFD').replace(/[̀-ͯ]/g, ''))) {
      const tit = String(r.titular || '').split(';')[0].normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9 ]/g, '').replace(/\s+/g, ' ').trim().toUpperCase();
      infoFix[a.id] = `${tipoLido}|${tit}`;
    }
    // Dúvida: NÃO vai pra equipe agora (Fabio 13/11: "antes de mandar dúvida para nós … analise toda a documentação antes" — Vicente: a CNIB e a ônus no nome da antiga dona viraram
    // dúvida arquivo por arquivo). Depois que TODOS os arquivos foram lidos, cada dúvida é conferida contra a documentação inteira (consolidarDuvidas, abaixo).
    if (r.resultado === 'DUVIDA') duvidasNovas.push({ attId: a.id, arquivo: a.fileName || 'documento', r });
    // Leitura guardada já (reinício no meio não lê de novo; a dúvida que não chegou a abrir é aberta pela conferência — docs-checker.separarDuvidas). Só a chave, por SQL — ver customfields-write-race.
    const guardar = { [a.id]: { r, ...(infoFix[a.id] ? { info: infoFix[a.id] } : {}) } };
    await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = jsonb_set(COALESCE("customFields", '{}'::jsonb), '{_docReviewParcial}', COALESCE("customFields"->'_docReviewParcial', '{}'::jsonb) || ${JSON.stringify(guardar)}::jsonb, true) WHERE id = ${leadId}`
      .catch((e: any) => console.warn('[DocReview] leitura parcial:', e?.message || e));
  }
  // OLHA A DOCUMENTAÇÃO TODA antes de levar dúvida pra equipe (Fabio 13/11): a dúvida que outro documento já responde não sobe — a leitura vira OK com a explicação; a que continua
  // sobe com a pergunta refeita dizendo o que os outros documentos mostram (a equipe responde com o quadro inteiro). Sem a IA (erro/sem chave): sobe como antes.
  if (duvidasNovas.length) {
    const quadro = situacaoDosDocumentos(atts, cache, cf0).ordered;
    const vered = await consolidarDuvidas(quadro, duvidasNovas, context).catch((e: any) => { console.error('[DocReview] consolidação das dúvidas:', e?.message || e); return [] as Awaited<ReturnType<typeof consolidarDuvidas>>; });
    const resolvidas: string[] = [];
    const { createDocQuestion } = require('./ai-team-question.service') as typeof import('./ai-team-question.service');
    for (const [i, d] of duvidasNovas.entries()) {
      const v = vered.find((x) => x.n === i + 1);
      // Dono MENOR de idade barra todos os bancos (Fabio 12/11): essa dúvida nunca é "resolvida" pela consolidação — vai pra equipe como foi lida.
      if (v?.resolvida && v.por && !d.r.donoMenor) {
        const r2: DocReview = { ...d.r, resultado: 'OK', problemas: [], duvida: '', observacao: `${d.r.observacao ? `${d.r.observacao} ` : ''}(Dúvida resolvida olhando a documentação toda: ${v.conclusao} — ${v.por}.)`.trim() };
        cache[d.attId] = r2;
        const nv = novas.find((x) => x.attId === d.attId);
        if (nv) nv.r = r2;
        resolvidas.push(`• ${d.r.tipo} (${d.arquivo}): ${v.conclusao} — conferido em ${v.por}`);
        continue;
      }
      // Não chuta: leva o documento e a pergunta pra equipe (balão "Dúvidas da IA"); uma pergunta por arquivo.
      await createDocQuestion({ accountId, leadId, attachmentId: d.attId, fileName: d.arquivo, docType: d.r.tipo, question: v?.pergunta || d.r.duvida || 'Não tenho segurança se este documento serve.' }).catch((e) => console.error('[DocReview] não abriu a dúvida:', e?.message || e));
    }
    if (resolvidas.length) await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `🤖 Olhando a documentação inteira, NÃO levei estas dúvidas pra equipe (outro documento já responde):\n${resolvidas.join('\n')}` } }).catch(() => {});
  }
  if (leituraFalhou.length) {
    try {
      const fresh0 = await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true } });
      const cf1 = { ...((fresh0?.customFields || {}) as Record<string, any>) };
      const falhas: Record<string, number> = { ...(cf1._docLeituraFalhas || {}) };
      for (const f of leituraFalhou) {
        falhas[f.id] = (falhas[f.id] || 0) + 1;
        if (falhas[f.id] === 3) await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `⚠️ A IA tentou ler "${f.nome}" 3 vezes e não conseguiu (arquivo muito grande, ilegível ou erro de leitura). Confira o documento à mão: ele fica sem conferência até alguém olhar.` } }).catch(() => {});
      }
      cf1._docLeituraFalhas = falhas;
      await prisma.lead.update({ where: { id: leadId }, data: { customFields: cf1 as any } });
    } catch { /* contagem é só aviso */ }
  }
  // MATRÍCULA EM FOTOS, UMA POR FOLHA (Fabio 05/11, Milena): cada foto lida sozinha "falta a folha seguinte/anterior", mas o conjunto está completo — confere junto.
  const juntas = matriculaPorFolhas(cache, info, atts);
  if (novas.length || juntas) {
    const fresh = await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true } });
    const freshCf = (fresh?.customFields || {}) as any;
    // Correção que a equipe fez no painel ENQUANTO a IA lia (12 PDFs levam minutos): vale a da equipe — o `cache` é de antes e regravaria a leitura velha por cima.
    for (const [id, r] of Object.entries((freshCf._docReview || {}) as Record<string, DocReview>)) if (r?.corrigidoPor) { cache[id] = r; delete infoFix[id]; }
    // Número da matrícula e cartório lidos no documento vão pro card (se ainda não estiverem preenchidos) — é o que a A&F precisa pra emitir a certidão.
    const mat = novas.map((n) => n.r).find((r) => r.matricula);
    const matCampos = mat && !String(freshCf.numero_matricula || '').trim() ? { numero_matricula: mat.matricula, ...(mat.cartorio && !String(freshCf.cartorio_registro || '').trim() ? { cartorio_registro: mat.cartorio } : {}) } : {};
    // MATRÍCULA ENCERRADA (16/10, Pedro: a certidão do cliente era da matrícula 383.297, encerrada na véspera; o apartamento ganhou a 438.308): marca no card pra IA e a conferência
    // saberem que a certidão NÃO vale e que a A&F precisa emitir a da matrícula nova — antes de pedir vistoria.
    const enc = novas.map((n) => n.r).find((r) => r.encerrada);
    let marcador: Record<string, unknown> = {};
    if (enc?.encerrada && !freshCf._matriculaEncerrada) {
      marcador = { _matriculaEncerrada: { antiga: enc.matricula || '', quando: enc.encerrada.quando || '', novas: enc.encerrada.novas, at: new Date().toISOString() } };
      await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `🏛️ MATRÍCULA ENCERRADA: a certidão que o cliente enviou é da matrícula${enc.matricula ? ` nº ${enc.matricula}` : ''}, encerrada${enc.encerrada.quando ? ` em ${enc.encerrada.quando}` : ''}${enc.encerrada.novas.length ? `; o imóvel agora tem ${enc.encerrada.novas.join('; ')}` : ''}. Essa certidão NÃO serve: a A&F precisa emitir a certidão da matrícula NOVA (ONR) antes de solicitar a vistoria.` } }).catch(() => {});
    }
    // PARCELA EM ATRASO no descritivo da parcela (Fabio 26/10: com parcela do financiamento em atraso não fazemos Home Equity): avisa a equipe UMA vez — o cliente não recebe nada
    // automático (a leitura pode errar; quem fala com ele é a equipe).
    const atr = novas.find((n) => n.r.atraso);
    if (atr && !freshCf._parcelaAtrasoAt) {
      marcador = { ...marcador, _parcelaAtrasoAt: new Date().toISOString() };
      await prisma.note.create({ data: { leadId, type: 'COMMENT', content: `⚠️ PARCELA EM ATRASO (6 meses ou mais) no descritivo da parcela do financiamento ("${atr.arquivo}"): ${atr.r.atraso}. Com parcela em atraso não fazemos Home Equity — confira o documento e fale com o cliente (ele precisa regularizar antes de seguir).` } }).catch(() => {});
      (require('./push.service') as typeof import('./push.service')).sendPushToAccount(accountId, { title: `⚠️ ${lead.name}`, body: 'Descritivo da parcela mostra parcela em atraso — conferir', leadId }).catch(() => {});
    }
    // CONFERE O NÚMERO (Fabio 16/10): a matrícula/certidão lida tem que bater com a que o CLIENTE mandou (ou ser a mesma renumerada). Se não bate, o erro pode ser NOSSO (pedimos o número errado):
    // NÃO avisa o cliente — leva a pergunta pra equipe.
    const soDig = (x: string) => String(x || '').replace(/\D/g, '');
    const jaTinha = soDig(String(freshCf.numero_matricula || ''));
    const lida = novas.find((n) => n.r.matricula && n.r.tipo.startsWith('MATRIC'));
    if (jaTinha && lida && lida.attId) {
      const numeros = [lida.r.matricula!, ...(lida.r.anteriores || []), ...((lida.r.encerrada?.novas || []).map((x) => x.split(' ')[0]))].map(soDig).filter(Boolean);
      if (!numeros.includes(jaTinha)) {
        const { createDocQuestion } = require('./ai-team-question.service') as typeof import('./ai-team-question.service');
        await createDocQuestion({ accountId, leadId, attachmentId: lida.attId || '', fileName: lida.arquivo || 'matrícula', docType: 'MATRÍCULA', question: `O número desta matrícula (${lida.r.matricula}${(lida.r.anteriores || []).length ? `, antiga ${(lida.r.anteriores || []).join('/')}` : ''}) NÃO bate com o que o cliente mandou (${freshCf.numero_matricula}). Pode ter sido erro nosso ao pedir a certidão: confira qual é o número certo. Não avisei o cliente.` }).catch(() => {});
      }
    }
    const { _docReviewParcial: _gravadaAgora, ...freshSemParcial } = freshCf; // a leitura parcial entra em `_docReview` agora
    await prisma.lead.update({ where: { id: leadId }, data: { customFields: { ...freshSemParcial, ...matCampos, ...marcador, _docReview: cache, ...(Object.keys(infoFix).length ? { _docInfo: { ...(freshCf._docInfo || {}), ...infoFix } } : {}) } } });
    // Documento de identidade com o sexo impresso → o Gênero do card segue o documento (Fabio 07/11).
    if (novas.some((n) => n.r.sexo)) await (require('./genero.service') as typeof import('./genero.service')).atualizarGeneroPeloDocumento(leadId).catch((e: any) => console.error('[Gênero documento]', e?.message || e));
    // Comprovante de renda lido → a renda do card se preenche sozinha (Fabio 05/11).
    if (novas.some((n) => n.r.renda)) await (require('./renda-comprovante.service') as typeof import('./renda-comprovante.service')).atualizarRendaPeloComprovante(leadId).catch((e: any) => console.error('[Renda comprovante]', e?.message || e));
    // Matrícula no nome de quem não participa da proposta: o Santander sai (Fabio 03/11).
    await (require('./imovel-terceiro.service') as typeof import('./imovel-terceiro.service')).avisarSantanderTerceiro(accountId, leadId).catch((e: any) => console.error('[Santander terceiro]', e?.message || e));
  } else if (Object.keys(parcial).length) {
    // Leitura guardada que não entrou (corrigida pela equipe, arquivo apagado): sai pra não voltar depois.
    await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = "customFields" - '_docReviewParcial' WHERE id = ${leadId}`.catch(() => {});
  }

  // Situação atual: a leitura mais recente de cada tipo+titular (reenviou corrigido → o problema antigo some); RG/CNH somam os lados.
  const { ordered, problemas, ok, duvidas, donoPendente } = situacaoDosDocumentos(atts, cache, cf0);
  // OLHA A DOCUMENTAÇÃO TODA antes de pedir (Fabio 27/10: "o CRM está vendo apenas uma imagem e já definindo resposta; precisa olhar toda a documentação antes de pedir de novo").
  // Cada pedido nasceu da leitura de UM arquivo; aqui confere se OUTRO arquivo já atende (ex.: o extrato só com prestações pagas, mas chegou a simulação de quitação com o saldo devedor).
  const atendidos = problemas.length ? await consolidarPedidos(ordered, problemas).catch((e) => { console.error('[DocReview] consolidação:', e?.message || e); return []; }) : [];
  if (atendidos.length) {
    for (const a of atendidos) {
      const p = problemas.find((x) => x.doc === a.doc);
      if (p) p.texto = p.texto.filter((t) => t !== a.texto);
    }
    for (let i = problemas.length - 1; i >= 0; i--) if (!problemas[i].texto.length) { ok.push(problemas[i].doc); problemas.splice(i, 1); }
  }
  // Painel de documentos do card (Fabio 03/11): guarda os pedidos que outro arquivo já atende (só a chave) — o painel mostra o mesmo "o que falta" sem chamar a IA.
  const atendidosKey = atendidos.map((a) => ({ doc: a.doc, texto: a.texto, por: a.por }));
  if (JSON.stringify(atendidosKey) !== JSON.stringify(cf0._docsAtendidos || [])) await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = jsonb_set(COALESCE("customFields", '{}'::jsonb), '{_docsAtendidos}', ${JSON.stringify(atendidosKey)}::jsonb, true) WHERE id = ${leadId}`.catch(() => {});
  // Fabio 18/12: o CRM só fala do proprietário do imóvel depois de ler TODOS os documentos e com a certidão de ônus INTEIRA.
  const certidaoInteira = certidaoEstaInteira(ok, problemas);
  const todosLidos = atts.every((a) => !info[a.id] || !!cache[a.id]);
  return { novas, problemas, duvidas, donoPendente, ok, atendidos, certidaoInteira, todosLidos };
}

/** Dúvidas nascidas da leitura de UM arquivo, conferidas contra TODOS os documentos recebidos e o que já se sabe do cliente (Fabio 13/11: "antes de mandar dúvida para nós …
 *  analise toda a documentação antes"). Por dúvida: resolvida (outro DOCUMENTO responde — diz qual e a conclusão) ou continua (com a pergunta refeita pra equipe, dizendo o que os
 *  outros documentos mostram). Na dúvida, continua. Vazio = não deu pra consultar (todas sobem como antes). */
export async function consolidarDuvidas(docs: DocReview[], duvidas: { arquivo: string; r: DocReview }[], contexto: string): Promise<{ n: number; resolvida: boolean; por?: string; conclusao?: string; pergunta?: string }[]> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey || !duvidas.length) return [];
  const lista = docs.map((r, i) => `${i + 1}. ${r.tipo}${r.titular ? ` — ${r.titular}` : ''}${r.dono ? ` — donos: ${r.dono}` : ''}${r.lado ? ` — lado: ${r.lado}` : ''} — ${r.resultado}${r.problemas.length ? ` (${r.problemas.join('; ')})` : ''}${r.observacao ? ` [${r.observacao}]` : ''}${r.duvida ? ` {dúvida: ${r.duvida}}` : ''}`).join('\n');
  // Dono menor sempre sobe pra equipe (quem chama trata): fica fora da consulta, mas a numeração continua a da lista recebida.
  const elegiveis = duvidas.map((d, i) => ({ d, n: i + 1 })).filter((x) => !x.d.r.donoMenor);
  if (!elegiveis.length) return [];
  const duvTxt = elegiveis.map(({ d, n }) => `${n}. ${d.r.tipo} (arquivo ${d.arquivo}): ${d.r.duvida || 'sem segurança se o documento serve'}`).join('\n');
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: 'claude-sonnet-5',
      max_tokens: 6000,
      system: `Você confere a documentação de um cliente como um TODO (crédito com garantia de imóvel / financiamento habitacional). Cada arquivo foi lido SOZINHO e algumas leituras ficaram em DÚVIDA — a dúvida iria pra equipe responder. Antes disso, veja se OUTRO documento da lista já responde a dúvida. Ex.: certidão de indisponibilidade (CNIB) em nome de uma pessoa que é a DONA na matrícula/ônus da lista → é a certidão da dona do imóvel, não há dúvida; "falta o verso" quando outro arquivo é o verso; data ilegível quando outro arquivo do mesmo documento mostra a data.
Regras: só marque "resolvida": true quando um DOCUMENTO da lista responde de forma clara — o que o cliente DIZ na conversa sozinho não resolve (ex.: "comprei a casa" sem escritura registrada/matrícula no nome dele). Na dúvida, "resolvida": false. Quando continuar, reescreva a pergunta pra equipe em até 500 caracteres, em português, dizendo o que a dúvida é E o que os outros documentos mostram sobre ela (a equipe precisa do quadro inteiro pra responder de uma vez); sem CPF.
Responda SÓ JSON: {"duvidas":[{"n":<nº da dúvida>,"resolvida":true|false,"atendidoPor":<nº do documento da lista que responde, ou 0>,"conclusao":"<se resolvida: em 1 frase o que o outro documento mostra>","pergunta":"<se continua: a pergunta refeita pra equipe>"}]}`,
      messages: [{ role: 'user', content: `O QUE SE SABE DO CLIENTE:\n${contexto.slice(0, 6000)}\n\nDOCUMENTOS RECEBIDOS (leitura de cada um):\n${lista}\n\nDÚVIDAS:\n${duvTxt}` }],
    }),
  }).catch(() => null);
  if (!res || !res.ok) { console.warn('[DocReview] consolidação das dúvidas: API', res?.status, '— as dúvidas sobem como foram lidas'); return []; }
  const data = (await res.json()) as { content: { type: string; text?: string }[]; stop_reason?: string };
  const raw = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text || '').join('\n');
  let j: any = {};
  try { j = JSON.parse(raw.match(/\{[\s\S]*\}/)?.[0] || '{}'); } catch { console.warn('[DocReview] consolidação das dúvidas: resposta fora do formato', data.stop_reason); return []; }
  const out: { n: number; resolvida: boolean; por?: string; conclusao?: string; pergunta?: string }[] = [];
  for (const v of Array.isArray(j.duvidas) ? j.duvidas : []) {
    const n = Number(v?.n);
    if (!elegiveis.some((x) => x.n === n)) continue;
    const doc = docs[Number(v?.atendidoPor) - 1];
    const resolvida = v?.resolvida === true && !!doc && !!String(v?.conclusao || '').trim();
    out.push({ n, resolvida, ...(resolvida ? { por: `${doc!.tipo}${doc!.titular ? ` (${doc!.titular})` : ''}`, conclusao: String(v.conclusao).trim().slice(0, 300) } : {}), ...(!resolvida && String(v?.pergunta || '').trim() ? { pergunta: String(v.pergunta).trim().slice(0, 600) } : {}) });
  }
  return out;
}

/** Confere os pedidos contra TODOS os documentos já recebidos: devolve os que outro arquivo já atende. Na dúvida, o pedido continua. */
export async function consolidarPedidos(docs: DocReview[], problemas: { doc: string; texto: string[] }[]): Promise<{ doc: string; texto: string; por: string }[]> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey || docs.length < 2) return [];
  const pedidos = problemas.flatMap((p) => p.texto.map((t) => ({ doc: p.doc, texto: t })));
  if (!pedidos.length) return [];
  const lista = docs.map((r, i) => `${i + 1}. ${r.tipo}${r.titular ? ` — ${r.titular}` : ''}${r.lado ? ` — lado: ${r.lado}` : ''} — ${r.resultado}${r.problemas.length ? ` (${r.problemas.join('; ')})` : ''}${r.observacao ? ` [${r.observacao}]` : ''}`).join('\n');
  const pedidosTxt = pedidos.map((p, i) => `${i + 1}. ${p.doc}: ${p.texto}`).join('\n');
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: 'claude-sonnet-5',
      max_tokens: 3000,
      system: `Você confere a documentação de um cliente como um TODO (crédito com garantia de imóvel / financiamento). Cada arquivo foi lido SOZINHO e a leitura gerou PEDIDOS ao cliente. Um pedido feito olhando um arquivo isolado pode JÁ ESTAR ATENDIDO por OUTRO arquivo da lista — ex.: "manda o verso do RG" quando outra foto do RG da mesma pessoa já chegou; "manda a tela do saldo devedor" quando chegou uma simulação de quitação, declaração ou boleto de quitação que mostra o saldo devedor; "foto ilegível" quando o mesmo documento chegou de novo legível. Para CADA pedido diga se ele CONTINUA ou se JÁ ESTÁ ATENDIDO, citando o número do documento que atende. Só marque atendido quando o outro documento claramente cobre o MESMO dado da MESMA pessoa/imóvel; na dúvida, CONTINUA. Responda SÓ com JSON: {"pedidos":[{"n":1,"continua":true,"atendidoPor":0}]}`,
      messages: [{ role: 'user', content: `DOCUMENTOS RECEBIDOS:\n${lista}\n\nPEDIDOS GERADOS:\n${pedidosTxt}` }],
    }),
  }).catch(() => null);
  if (!res || !res.ok) return [];
  const data = (await res.json()) as { content: { type: string; text?: string }[] };
  const raw = data.content?.find((b) => b.type === 'text')?.text || '';
  let j: any = {};
  try { j = JSON.parse(raw.match(/\{[\s\S]*\}/)?.[0] || '{}'); } catch { return []; }
  const out: { doc: string; texto: string; por: string }[] = [];
  for (const v of Array.isArray(j.pedidos) ? j.pedidos : []) {
    const p = pedidos[Number(v?.n) - 1];
    const por = docs[Number(v?.atendidoPor) - 1];
    if (p && v?.continua === false && por) out.push({ doc: p.doc, texto: p.texto, por: `${por.tipo}${por.titular ? ` (${por.titular})` : ''}` });
  }
  return out;
}

/** Mensagem ao cliente com o que precisa ser corrigido (curta, educada, sem jargão). */
export function buildDocProblemsMessage(s: ReviewSummary): string {
  const linhas = s.problemas.map((p) => `• *${p.doc}*: ${p.texto.map((t) => `${t.charAt(0).toUpperCase()}${t.slice(1)}${/[.!?…]$/.test(t) ? '' : '.'}`).join(' ')}`);
  // Fabio 15/10: não repete o que já chegou certo — só o que precisa de ajuste. 05/11: pedido sutil (sem ⚠️ nem "preciso de um ajuste").
  return `Obrigado pelos documentos! 😊 Pra o banco aceitar sem pedir de novo, ${linhas.length > 1 ? 'tem uns detalhes' : 'tem só um detalhe'}:\n\n${linhas.join('\n')}\n\nAssim que você reenviar, eu confiro de novo!`;
}

/** O banco não aceitou a certidão que o cliente mandou (muito antiga / só consulta) — sem campo, por ANOTAÇÃO no card (Fabio 15/10): o CRM anota sozinho quando o resultado do banco pede/recusa a certidão
 *  e esta função lê o marcador; anotação escrita por PESSOA (45 dias) citando certidão/matrícula, banco e não aceitação também vale. */
export async function bancoRecusouCertidao(leadId: string): Promise<boolean> {
  // O próprio CRM anota (marcador "🏛️ CERTIDÃO RECUSADA PELO BANCO", quando o resultado do banco pede/recusa a certidão) e lê aqui; anotação de pessoa também vale.
  const marcada = await prisma.note.findFirst({ where: { leadId, content: { startsWith: '🏛️ CERTIDÃO RECUSADA PELO BANCO' }, createdAt: { gte: new Date(Date.now() - 45 * 86_400_000) } }, select: { id: true } });
  if (marcada) return true;
  const notas = await prisma.note.findMany({ where: { leadId, userId: { not: null }, createdAt: { gte: new Date(Date.now() - 45 * 86_400_000) } }, orderBy: { createdAt: 'desc' }, take: 30, select: { content: true } });
  const sem = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return notas.some((n) => { const t = sem(n.content); return /(certidao|matricula|onus)/.test(t) && /(nao (foi )?aceit|nao aceita|nao aceitou|recusou|recusad|reprovou|muito antiga|simples consulta)/.test(t) && /(banco|inter|creditas|santander|caixa|bradesco|itau)/.test(t); });
}

/** Bloco pro prompt da IA de conversa: o que cada documento recebido tem de bom/ruim (só leitura). Vazio se nada foi conferido. */
export async function aiDocsContext(leadId: string): Promise<string> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { customFields: true } });
  const cf = (lead?.customFields || {}) as Record<string, any>;
  const rev = (cf._docReview || {}) as Record<string, DocReview>;
  const items = Object.values(rev).filter((r) => r.resultado !== 'NAO_DOCUMENTO').flatMap(porTitular);
  if (!items.length) return '';
  const latest = new Map<string, DocReview>();
  for (const r of items) latest.set(docKey(r), r);
  const linhas = [...latest.values()].map((r) => `- ${docLabel(r)}: ${r.resultado === 'OK' ? 'OK' : r.resultado === 'DUVIDA' ? 'EM ANÁLISE PELA EQUIPE (não diga que está certo nem errado; diga que a equipe está conferindo e retorna)' : `PROBLEMA — ${r.problemas.join('; ')}`}${r.emissao ? ` (emissão ${r.emissao})` : ''}${r.lado ? ` [${r.lado}]` : ''}`);
  const juntos = [...new Set(Object.values(rev).flatMap((r) => (r.resultado !== 'NAO_DOCUMENTO' && r.outros) || []))];
  if (juntos.length) linhas.push(`- Também vieram junto, no mesmo arquivo de outro documento: ${juntos.join('; ')}`);
  // Renda não exigida (Fabio 14/11): item de renda gravado por uma conferência antiga não vai pra IA como "falta" (a próxima conferência já grava sem ele).
  let faltaItens = String(cf._docsFaltando || '').split(/;\s+/).filter(Boolean);
  if (faltaItens.length) {
    const ca = require('./credit-analysis.service') as typeof import('./credit-analysis.service');
    const jogo = await ca.bancosEmJogo(prisma, leadId).catch(() => null);
    if (jogo && !jogo.rendaNecessaria) faltaItens = faltaItens.filter((f) => !ca.itemDeRenda(f));
  }
  // CPF (Fabio 14/11, regra geral — FH, HE e qualquer produto): quem já tem o número do CPF num RG/CIN/CNH recebido não é cobrado do CPF à parte.
  const dc = require('./docs-checker.service') as typeof import('./docs-checker.service');
  const cpfJa = dc.cpfCobertos(dc.documentosDeIdentificacao(Object.keys(rev).map((id) => ({ id })), {}, rev as Record<string, any>));
  const partsCpf = [cf.participante_1, cf.participante_2].map((x) => String(x || '').trim()).filter(Boolean);
  if (cpfJa.length) faltaItens = faltaItens.filter((f) => !dc.cpfDoItemCoberto(f, partsCpf.length ? partsCpf : cpfJa, cpfJa));
  const cpfLinha = cpfJa.length ? `\n- CPF: o número do CPF já está no documento de identificação de ${cpfJa.join('; ')} — NÃO peça o CPF dessa(s) pessoa(s) à parte.` : '';
  const falta = `${cpfLinha}${faltaItens.length ? `\nAinda falta (lista do banco): ${faltaItens.join('; ')}` : ''}`;
  const recusada = (await bancoRecusouCertidao(leadId).catch(() => false)) ? '\nO BANCO NÃO ACEITOU a certidão de ônus/matrícula que o cliente enviou (muito antiga ou só consulta): avise o cliente e ofereça emitir uma nova pelo ONR (custo de R$ 40 a R$ 100, só com o OK dele).' : '';
  const me = cf._matriculaEncerrada as { antiga?: string; quando?: string; novas?: string[] } | undefined;
  const encerrada = me ? `\nMATRÍCULA ENCERRADA: a certidão que o cliente mandou é da matrícula${me.antiga ? ` nº ${me.antiga}` : ''}, que foi ENCERRADA${me.quando ? ` em ${me.quando}` : ''} — o imóvel agora tem ${(me.novas || []).join('; ') || 'matrícula nova'}. Essa certidão NÃO serve. A A&F vai EMITIR a certidão da matrícula nova (por isso a vistoria só depois). Se o cliente perguntar, explique isso com calma; NÃO peça que ele tire outra no cartório e NÃO diga que a vistoria já foi solicitada com essa matrícula.` : '';
  // Habite-se (Fabio 06/11): certidão com só terreno × casa — como tratar a pergunta/resposta do habite-se.
  const hsv = require('./habite-se.service') as typeof import('./habite-se.service');
  const habite = hsv.aiHabiteDocsLinha(cf, cf._habiteSe?.status ? await hsv.interForaDoCard(leadId).catch(() => null) : null);
  return `DOCUMENTOS DESTE CLIENTE (a IA LEU os arquivos que ele mandou — frente/verso, legibilidade, validade e titular):\n${linhas.join('\n')}${falta}${recusada}${encerrada}${habite}`;
}

export const DOCS_REVIEW_RULES = `CPF (Fabio 14/11, regra GERAL — Financiamento, Home Equity e qualquer produto que peça "RG e CPF ou CNH"): se o RG, a CIN ou a CNH que o cliente mandou mostra o número do CPF, NÃO peça o CPF à parte. A CNH sempre traz o CPF.
DOCUMENTOS — quando o bloco "DOCUMENTOS DESTE CLIENTE" aparecer abaixo, ele traz o que a IA leu dos arquivos que o cliente mandou. Use SÓ ele pra dizer se um documento está certo ou o que falta corrigir ("tá certo?", "faltou alguma coisa?"): nunca diga que um documento está OK se ele não está no bloco como OK, e nunca invente defeito. Se o cliente perguntar de um documento que NÃO está no bloco, diga que ainda não chegou/ainda está sendo conferido. Quando houver PROBLEMA, peça só o ajuste que o bloco descreve, em 1 frase curta e GENTIL, em forma de pedido ("consegue me mandar…?", "pelo que vi, faltou…") — nunca "está errado"/"não serve" (Fabio 05/11: "pedir de forma sutil"). A conferência automática já avisa o cliente do que precisa corrigir quando ele manda os arquivos — não repita a mesma cobrança se ela já está na conversa. NUNCA enumere os documentos que já chegaram ("recebi X e Y"): se falar de documentos, cite só o que FALTA ou o que está com PROBLEMA (Fabio 15/10). Cliente que AVISA "já enviei os documentos" (botão do lembrete ou texto): NUNCA responda só "recebi, tô conferindo" — olhe o bloco DOCUMENTOS e peça exatamente o que falta ou está com problema (ex.: "falta o verso da CNH"); se o bloco não mostra falta nenhuma, diga que conferiu e que a documentação segue (Fabio 16/10).
IMÓVEL COMPRADO AINDA NO NOME DO ANTIGO DONO (Fabio 13/11, Vicente): quando a matrícula/certidão de ônus ainda mostra o vendedor como dono e o cliente diz que comprou, pergunte SÓ (modelo do Fabio): "Você fez o pagamento do ITBI para transferir o imóvel e já deu entrada na escritura no cartório de registro?" — NUNCA peça comprovante do ITBI nem do registro (é só pra saber). Se ele achar que a escritura já basta ("está tudo no meu nome", "a escritura está aí"), explique com calma (modelo do Fabio): a transferência de um imóvel só se conclui quando todas essas etapas são cumpridas; a escritura é apenas um documento para transferir o imóvel; a transferência só é de fato concluída quando ele leva essa escritura ao cartório de registro para averbá-la na certidão de matrícula do imóvel. Se ele disser que pagou o ITBI e deu entrada no registro, avise que a gente vai emitir uma certidão de ônus atualizada pra conferir se ele já consta como proprietário — não peça mais nada sobre isso — e, SÓ SE ELE JÁ ENCAMINHOU UMA CERTIDÃO DE ÔNUS/MATRÍCULA ou uma ESCRITURA PÚBLICA que menciona a transferência do imóvel pra ele (Fabio 13/11: "se ele apresentar a escritura pública mencionando a transferência já conta") — está no bloco DOCUMENTOS —, complete com a frase do Fabio: "Enquanto isso, irei solicitar a vistoria do imóvel. Tudo bem?". Sem nenhum desses documentos encaminhado por ele, não fale de vistoria.
IPTU NO NOME DO ANTIGO PROPRIETÁRIO (Fabio 13/11): não é problema nem impedimento — o IPTU pode continuar no nome do antigo dono depois da transferência. Nunca cite o nome do IPTU como pendência, nem como sinal de que a escritura não foi registrada, e não peça pra ele resolver isso na prefeitura.`;
