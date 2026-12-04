import crypto from 'crypto';
import { prisma } from '../lib/prisma';
import { confirmado, dispensado, Fala } from './contato-confirmado';
import { CRM_TOOLS, montarPedido, descreverPedido, resposta as respostaCrm } from './assistant-crm.service';

/**
 * AÇÕES DO ASSISTENTE ("Jarvis", Fabio 29/10: "todas, pode confirmar antes, no botão flutuante"; "preciso que ele entre na conversa também na tela, abra as coisas").
 * - Diretas (não mexem com cliente): consultas, anotação, tarefa, conferir análise (só lê o portal), abrir uma tela do CRM.
 * - Com CONFIRMAÇÃO (mexem com cliente ou com o processo): mandar mensagem, mover card, ganho/perdido/reabrir, rodar análise, pedir vistoria, pedir certidão.
 *   Essas viram uma "ação pendente" (memória, 30 min) com o texto do que vai acontecer; só rodam quando a pessoa confirma (botão ou "sim" falado).
 * Executam pelas MESMAS rotas da tela, com o login de quem confirmou — assim valem as permissões e todas as regras automáticas (notas, automações, funil Concluído/Perdidos, comissão…).
 */

export type PendingAction = { id: string; accountId: string; userId: string; tipo: string; descricao: string; params: Record<string, any>; at: number };
export type ScreenNav = { path: string; label: string };
export type AudioReq = { leadId: string; leadName: string };
export type CopyReq = { label: string; texto: string };

const pendentes = new Map<string, PendingAction>();
const TTL = 30 * 60_000;
const limpar = () => { const agora = Date.now(); for (const [k, v] of pendentes) if (agora - v.at > TTL) pendentes.delete(k); };

const API = () => `http://127.0.0.1:${process.env.PORT || 3001}/api`;
async function callApi(token: string, method: string, path: string, body?: unknown): Promise<any> {
  const r = await fetch(`${API()}${path}`, { method, headers: { Authorization: token, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const txt = await r.text();
  let j: any = null; try { j = txt ? JSON.parse(txt) : null; } catch { j = { raw: txt.slice(0, 200) }; }
  if (!r.ok) throw new Error((j && (j.error || j.message)) || `erro ${r.status}`);
  return j;
}

const quando = (d: Date | null | undefined) => (d ? d.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '');
const norm = (s: string) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

export const ACTION_TOOLS = [
  // ── diretas ──
  { name: 'abrir_na_tela', description: 'Abre uma tela do CRM pra pessoa ver AGORA (a tela dela muda). Use quando pedirem pra abrir/mostrar algo ou quando ajudar a acompanhar ("abre a conversa do Pedro", "mostra o funil"). destino: conversa (precisa leadId), funil_home_equity, funil_habitacao, analise_credito, supervisao, tarefas, dashboard, email, financeiro, remarketing, templates.', input_schema: { type: 'object', properties: { destino: { type: 'string' }, leadId: { type: 'string' } }, required: ['destino'] } },
  { name: 'clientes_parados', description: 'Clientes ABERTOS sem nenhuma mensagem (do cliente ou nossa) há pelo menos N dias, do mais parado pro menos. Filtros opcionais: etapa, funil.', input_schema: { type: 'object', properties: { dias: { type: 'number' }, etapa: { type: 'string' }, funil: { type: 'string' } }, required: ['dias'] } },
  { name: 'resumo_funil', description: 'Quantos clientes abertos há em cada etapa (de todos os funis ou de um funil pelo nome).', input_schema: { type: 'object', properties: { funil: { type: 'string' } } } },
  { name: 'criar_anotacao', description: 'Grava uma anotação interna no card (não vai pro cliente).', input_schema: { type: 'object', properties: { leadId: { type: 'string' }, texto: { type: 'string' } }, required: ['leadId', 'texto'] } },
  { name: 'criar_lembrete', description: 'Cria um LEMBRETE/tarefa pra quem está falando ("me lembra de falar com o Pedro amanhã às 10h", "sexta 14h ligar pra Maria"), opcionalmente ligado a um cliente. Na hora marcada o CRM manda push no celular E o assistente FALA o lembrete em voz alta na tela (se o CRM estiver aberto). quando = data/hora ISO 8601 com fuso -03:00, calculada a partir de "Agora"; sem hora dita, use 09:00; se a data/hora já passou, pergunte. titulo curto, no infinitivo (ex.: "Falar com o Pedro sobre a vistoria").', input_schema: { type: 'object', properties: { titulo: { type: 'string' }, quando: { type: 'string' }, leadId: { type: 'string' } }, required: ['titulo', 'quando'] } },
  { name: 'conferir_analise', description: 'Pede pra extensão do banco CONFERIR (só ler) o resultado da análise de crédito no portal. bancos: INTER, CREDITAS, CREDIMORAR (Santander). Não cria proposta nova.', input_schema: { type: 'object', properties: { leadId: { type: 'string' }, bancos: { type: 'array', items: { type: 'string' } } }, required: ['leadId', 'bancos'] } },
  { name: 'ver_pasta', description: 'Mostra a pasta do cliente no Google Drive: onde ela está (LEADS ATIVOS, LEADS FRIOS, CONCLUÍDOS…) e os arquivos (com subpastas). Card sem o link da pasta: procura pelo nome do cliente em LEADS ATIVOS/FRIOS (nomePasta = nome da pasta, se for diferente do card).', input_schema: { type: 'object', properties: { leadId: { type: 'string' }, nomePasta: { type: 'string' } }, required: ['leadId'] } },
  { name: 'ver_regras_ia', description: 'Procura nas REGRAS da IA (Base de Conhecimento — o que a IA que conversa com o cliente, a Sugestão de resposta e a conferência seguem). termo = palavra pra filtrar (vazio = as 20 mais recentes). Devolve id, título, setor e texto.', input_schema: { type: 'object', properties: { termo: { type: 'string' } } } },
  { name: 'mostrar_documento', description: 'MOSTRA um documento do cliente AQUI NO BALÃO do chat (PDF ou foto), sem abrir tela nem aba. Procura nos arquivos da conversa E na pasta do Drive do cliente. arquivo = nome (ou parte) ou o tipo (ex.: "IPTU", "matricula", "CNH"). Use quando pedirem "abre/mostra/me deixa ver o documento X".', input_schema: { type: 'object', properties: { leadId: { type: 'string' }, arquivo: { type: 'string' } }, required: ['leadId', 'arquivo'] } },
  { name: 'consultar_conhecimento', description: 'Busca na BASE DE CONHECIMENTO do CRM (a MESMA fonte que a IA do cliente, a Sugestão de resposta e a conferência de documentos usam): regras do processo, bancos, taxas, documentos exigidos, correções ensinadas pela equipe e os arquivos do Drive de conhecimento. Use ANTES de responder qualquer dúvida de processo/regra/banco/documento. pergunta = o que quer saber, em linguagem natural.', input_schema: { type: 'object', properties: { pergunta: { type: 'string' } }, required: ['pergunta'] } },
  // ── com confirmação ──
  { name: 'mover_pasta', description: 'PREPARA mover a pasta do cliente no Drive (confirmação antes). destino: ATIVOS (LEADS ATIVOS), FRIOS (LEADS FRIOS) ou CONCLUIDOS (CONCLUÍDOS/ano/mês de hoje). Fica na mesma área (Home Equity ou Habitação) onde a pasta já está.', input_schema: { type: 'object', properties: { leadId: { type: 'string' }, destino: { type: 'string', enum: ['ATIVOS', 'FRIOS', 'CONCLUIDOS'] } }, required: ['leadId', 'destino'] } },
  { name: 'enviar_email', description: 'PREPARA um e-mail pela caixa comercial do CRM (confirmação antes). Se tiver leadId e já houver e-mail desse destinatário no cliente, responde no MESMO fio. anexos = nomes (ou parte do nome) de arquivos da pasta do cliente no Drive (use ver_pasta antes). Escreva como a A&F escreve: cordial, objetivo, com saudação e "Atenciosamente".', input_schema: { type: 'object', properties: { para: { type: 'string' }, cc: { type: 'string' }, assunto: { type: 'string' }, texto: { type: 'string' }, leadId: { type: 'string' }, anexos: { type: 'array', items: { type: 'string' } } }, required: ['para', 'assunto', 'texto'] } },
  { name: 'alterar_regra_ia', description: 'PREPARA uma mudança nas REGRAS da IA (Base de Conhecimento) — é assim que se muda o comportamento da IA do CRM sem mexer no código (confirmação antes). acao: CRIAR (titulo+conteudo), EDITAR (id+conteudo, titulo opcional), APAGAR (id). REGRA FIXA (fixa=true no ver_regras_ia, ex.: CORE_RULES): é um bloco grande — NUNCA mande o conteúdo inteiro; EDITAR com trechoAntigo (copiado exato do texto) + trechoNovo, ou só trechoNovo pra ACRESCENTAR no fim; não dá pra APAGAR. setor: "Home Equity", "Habitação" ou "todos" (padrão: o da regra, ou todos). Use ver_regras_ia antes pra não duplicar; prefira EDITAR a regra que já existe.', input_schema: { type: 'object', properties: { acao: { type: 'string', enum: ['CRIAR', 'EDITAR', 'APAGAR'] }, id: { type: 'string' }, titulo: { type: 'string' }, conteudo: { type: 'string' }, trechoAntigo: { type: 'string' }, trechoNovo: { type: 'string' }, setor: { type: 'string' } }, required: ['acao'] } },
  { name: 'ver_formulario', description: 'Mostra o FORMULÁRIO (cadastro) do card do cliente: todos os campos por aba, com o nome que aparece na tela, a chave, o tipo, as opções (se for lista) e o valor atual. Use antes de preencher.', input_schema: { type: 'object', properties: { leadId: { type: 'string' }, aba: { type: 'string', description: 'filtrar por aba (opcional)' } }, required: ['leadId'] } },
  { name: 'preencher_formulario', description: 'PREPARA o preenchimento de campos do formulário/cadastro do card (confirmação antes; mostra antes → depois). campos = objeto { "nome do campo como na tela" ou chave: valor }. Valor vazio "" apaga o campo. Use ver_formulario antes; em campo de lista use exatamente uma das opções. Datas dd/mm/aaaa; dinheiro só número (ex.: 250000).', input_schema: { type: 'object', properties: { leadId: { type: 'string' }, campos: { type: 'object' } }, required: ['leadId', 'campos'] } },
  { name: 'iniciar_supervisao', description: 'Inicia/atualiza a SUPERVISÃO DE SEXTA agora (só administrador): a IA resume cada card dos funis "Em contratação" que ainda não tem item nesta semana. Roda em segundo plano (pode levar alguns minutos) e abre a tela da Supervisão. Nada vai pro cliente.', input_schema: { type: 'object', properties: {} } },
  { name: 'ver_supervisao', description: 'Lista a supervisão desta semana: cada card com id do item, cliente, etapa, status (PENDING/SENT/SKIPPED/DONE), resumo, situação, pendências, mensagem sugerida, ação pra equipe e se a janela de 24 h está aberta. Use pra conduzir a supervisão card por card (comece pelos PENDING).', input_schema: { type: 'object', properties: { soPendentes: { type: 'boolean' } } } },
  { name: 'agir_supervisao', description: 'Age num item da supervisão. PULAR e FEITO são diretos. ENVIAR (janela aberta) e TEMPLATE (janela fechada: template de atualização + mensagem guardada pra quando responder) mandam a mensagem ao cliente e por isso PREPARAM com confirmação. texto = mensagem final (a sugerida ou a ajustada pela pessoa).', input_schema: { type: 'object', properties: { itemId: { type: 'string' }, acao: { type: 'string', enum: ['ENVIAR', 'TEMPLATE', 'PULAR', 'FEITO'] }, texto: { type: 'string' } }, required: ['itemId', 'acao'] } },
  { name: 'docs_para_andamento', description: 'Clientes que MANDARAM DOCUMENTOS nos últimos N dias (padrão 10) e o que falta pra dar andamento: situação da conferência (tudo OK / com problema / falta documento / dúvida com a equipe), etapa, quando chegou o último arquivo e se a equipe falou com ele depois. Os "PRONTO" vêm primeiro — use pra sugerir em quem dar andamento e qual o próximo passo.', input_schema: { type: 'object', properties: { dias: { type: 'number' }, funil: { type: 'string' } } } },
  { name: 'documentos_do_cliente', description: 'Os documentos que o cliente mandou e o que a IA leu em cada um: tipo, titular, OK/PROBLEMA/DÚVIDA, problemas, emissão, dono do imóvel, matrícula/cartório, gravame (alienação/hipoteca), ressalvas; e o que ainda falta.', input_schema: { type: 'object', properties: { leadId: { type: 'string' } }, required: ['leadId'] } },
  { name: 'conferir_documentos', description: 'Roda a conferência de documentos AGORA (lê com a IA os arquivos ainda não lidos e atualiza o card). Não manda nada ao cliente. Depois use documentos_do_cliente.', input_schema: { type: 'object', properties: { leadId: { type: 'string' } }, required: ['leadId'] } },
  { name: 'ler_documento', description: 'Abre UM documento do cliente e responde uma pergunta sobre ele lendo o arquivo de verdade (ex.: "a matrícula tem alienação vigente?", "qual a área do imóvel no IPTU?", "o comprovante está no nome de quem?"). arquivo = nome (ou parte) do arquivo ou o tipo (ex.: "matricula", "IPTU", "CNH"). Card sem o link da pasta: procura a pasta pelo nome do cliente (nomePasta = nome da pasta, se for diferente).', input_schema: { type: 'object', properties: { leadId: { type: 'string' }, arquivo: { type: 'string' }, pergunta: { type: 'string' }, nomePasta: { type: 'string' } }, required: ['leadId', 'arquivo', 'pergunta'] } },
  { name: 'ligar_para_cliente', description: 'PREPARA uma LIGAÇÃO pelo WhatsApp pro cliente (confirmação antes). Por enquanto quem FALA é o colaborador: o assistente só disca no navegador dele (o microfone dele é usado), abre a conversa do cliente e para de ouvir. Só funciona se o cliente já autorizou ligação; se não autorizou, diga isso e ofereça pedir_permissao_ligacao.', input_schema: { type: 'object', properties: { leadId: { type: 'string' } }, required: ['leadId'] } },
  { name: 'pedir_permissao_ligacao', description: 'PREPARA o pedido de permissão de ligação pelo WhatsApp pro cliente (a Meta manda pro cliente o botão "Permitir"; confirmação antes). Limite da Meta: 1 por dia, 2 por semana.', input_schema: { type: 'object', properties: { leadId: { type: 'string' } }, required: ['leadId'] } },
  { name: 'gravar_audio', description: 'Abre o GRAVADOR no balão pra pessoa gravar um áudio de voz pro cliente pelo WhatsApp (ela grava com a própria voz, ouve e só sai quando ela clicar em Enviar — você não fala nada no áudio). Use quando pedirem "quero mandar um áudio pro Pedro". Só com a janela de 24 h aberta.', input_schema: { type: 'object', properties: { leadId: { type: 'string' } }, required: ['leadId'] } },
  { name: 'enviar_mensagem', description: 'PREPARA uma mensagem de WhatsApp pro cliente (só sai depois que a pessoa confirmar). Se a janela de 24 h estiver fechada, o envio vira o template de atualização do processo + a mensagem guardada pra sair quando o cliente responder.', input_schema: { type: 'object', properties: { leadId: { type: 'string' }, texto: { type: 'string' } }, required: ['leadId', 'texto'] } },
  { name: 'mover_card', description: 'PREPARA a mudança de etapa do card (confirmação antes). etapa = nome da etapa; funil opcional (se a etapa for de outro funil).', input_schema: { type: 'object', properties: { leadId: { type: 'string' }, etapa: { type: 'string' }, funil: { type: 'string' } }, required: ['leadId', 'etapa'] } },
  { name: 'marcar_status', description: 'PREPARA marcar o card como GANHO, PERDIDO, REPROVADO (perdido por reprovação do banco) ou REABRIR (confirmação antes). motivo é obrigatório pra PERDIDO/REPROVADO.', input_schema: { type: 'object', properties: { leadId: { type: 'string' }, status: { type: 'string', enum: ['GANHO', 'PERDIDO', 'REPROVADO', 'REABRIR'] }, motivo: { type: 'string' } }, required: ['leadId', 'status'] } },
  { name: 'rodar_analise', description: 'PREPARA rodar a análise de crédito nos bancos (cria proposta nova no portal; confirmação antes). bancos: INTER, CREDITAS, CREDIMORAR (Santander).', input_schema: { type: 'object', properties: { leadId: { type: 'string' }, bancos: { type: 'array', items: { type: 'string' } } }, required: ['leadId', 'bancos'] } },
  { name: 'registrar_proposta', description: 'PREPARA (confirmação antes) a PROPOSTA de Home Equity de um cliente que NÃO preencheu o formulário (card sem proposta na conversa — sem ela a extensão do banco não roda). Monta no formato da proposta manual, preenche o card e a extensão do INTER passa a usar. Antes: leia os documentos (ler_documento — nome, CPF, nascimento, estado civil, endereço) e PERGUNTE à pessoa o que eles não têm (valor do imóvel, crédito, prazo, endereço/CEP do imóvel, celular, e-mail, renda). Nunca invente valor. Depois rode com rodar_analise (por enquanto só o Inter usa a proposta registrada).', input_schema: { type: 'object', properties: { leadId: { type: 'string' }, dados: { type: 'object', description: 'nome, cpf, nascimento (DD/MM/AAAA), email, celular, estadoCivil, renda (mensal bruta; vazio = sem renda), genero, nacionalidade, naturalidade, endereco { logradouro, numero, complemento, bairro, cidade, uf, cep }, imovel { tipo (Casa/Apartamento/Terreno…), mesmoEndereco (true se é o endereço do cliente), endereco { logradouro, numero, complemento, bairro, cidade, uf, cep } }, valorImovel, credito, prazo (meses), quitado ("Sim"/"Não"), saldoDevedor (se não quitado), certidao ("Sim"/"Não"/"Não sei"), participante2 { nome, cpf, nascimento, celular, relacao, compoeRenda, renda } (opcional)' } }, required: ['leadId', 'dados'] } },
  { name: 'solicitar_vistoria', description: 'PREPARA o pedido de vistoria ao Inter: responde o e-mail do consultor com o contato e os documentos do imóvel da pasta do cliente (confirmação antes).', input_schema: { type: 'object', properties: { leadId: { type: 'string' } }, required: ['leadId'] } },
  { name: 'confirmar_endereco_certidao', description: 'PREPARA (confirmação antes) mandar ao cliente pelo WhatsApp "confirma o endereço do imóvel?" e, QUANDO ELE RESPONDER SIM, o CRM pede a certidão de ônus pelo endereço sozinho (se ele corrigir, a equipe recebe push). Use quando pedirem "confirma o endereço com o cliente e depois pede a certidão". Sem endereço = o da proposta/documentos; ou passe cep/logradouro/numero/complemento/bairro/cidade/uf lidos num documento ou na conversa. cartorio só se souber (ex.: "11º - SÃO PAULO").', input_schema: { type: 'object', properties: { leadId: { type: 'string' }, cep: { type: 'string' }, tipoLogradouro: { type: 'string' }, logradouro: { type: 'string' }, numero: { type: 'string' }, complemento: { type: 'string' }, bairro: { type: 'string' }, cidade: { type: 'string' }, uf: { type: 'string' }, cartorio: { type: 'string' }, pixNoChat: { type: 'boolean' } }, required: ['leadId'] } },
  { name: 'ver_itbi', description: 'Situação do ITBI do cliente na Receita do DF (pedido, cálculo, guia, envio ao cliente) e o que seria declarado (lê a minuta da pasta: vendedores, compradores, inscrição do IPTU, valor). Use antes de pedir_itbi e quando perguntarem do ITBI.', input_schema: { type: 'object', properties: { leadId: { type: 'string' } }, required: ['leadId'] } },
  { name: 'pedir_itbi', description: 'PREPARA (confirmação antes) o pedido do ITBI no DF: a extensão "ITBI DF" preenche a declaração (DEITBI) na Receita do DF e CALCULA, SEM enviar (nada de imposto ainda). O envio é outro passo (enviar_itbi). Os dados vêm da minuta da pasta do cliente; se faltar algo (inscrição do IPTU de 8 dígitos, vendedor/CPF, valor), pergunte à pessoa e passe aqui. Uma declaração por vendedor × comprador (regra do portal).', input_schema: { type: 'object', properties: { leadId: { type: 'string' }, inscricao: { type: 'string' }, valorTotal: { type: 'number' }, natureza: { type: 'string', description: '004 (financiado, alienação fiduciária — padrão quando há financiamento) ou 001 (sem financiamento)' }, vendedores: { type: 'array', items: { type: 'object', properties: { nome: { type: 'string' }, cpf: { type: 'string' }, percentual: { type: 'number' } } } } }, required: ['leadId'] } },
  { name: 'enviar_itbi', description: 'PREPARA (confirmação antes) o ENVIO da declaração de ITBI já CALCULADA: gera o imposto na Receita do DF, a guia (DAR) vai pra pasta ITBI do Drive e pro cliente no WhatsApp. Só quando ver_itbi mostrar o ITBI calculado e a pessoa pedir pra enviar.', input_schema: { type: 'object', properties: { leadId: { type: 'string' } }, required: ['leadId'] } },
  { name: 'pedir_certidao', description: 'PREPARA o pedido da certidão de matrícula/ônus (inteiro teor) no RI Digital pela extensão, igual ao botão "Pedir certidão pelo ONR" do card; o PIX vai pro cliente (confirmação antes). Chame DIRETO com o leadId: a própria ferramenta acha a matrícula e a cidade/UF nos documentos (ou o endereço do imóvel). Só passe matricula/cidade/uf se a pessoa disser; cartorio só se ela disser (senão a extensão escolhe).', input_schema: { type: 'object', properties: { leadId: { type: 'string' }, matricula: { type: 'string' }, cidade: { type: 'string' }, uf: { type: 'string' }, cartorio: { type: 'string', description: 'como aparece no portal (ex.: "02º - BELÉM"); omita se não souber' }, porEndereco: { type: 'boolean', description: 'true quando a pessoa pede a certidão PELO ENDEREÇO (o CRM lê o endereço do imóvel nos documentos da conversa: matrícula, escritura, IPTU)' }, cep: { type: 'string', description: 'pedido pelo endereço lido num documento: CEP do imóvel' }, tipoLogradouro: { type: 'string' }, logradouro: { type: 'string', description: 'nome da rua/avenida sem o tipo' }, numero: { type: 'string' }, complemento: { type: 'string' }, bairro: { type: 'string' }, pixNoChat: { type: 'boolean', description: 'true quando a pessoa quer o PIX com ela (pra encaminhar ela mesma) em vez de ir direto ao cliente' } }, required: ['leadId'] } },
  { name: 'buscar_certidao', description: 'Manda a extensão do ONR ir AGORA ao RI Digital ver se a certidão do cliente saiu e, saindo, baixar e guardar na pasta do cliente no Drive (pasta IMOVEL). Use quando pedirem "baixa a certidão", "vê se a certidão saiu", "coloca a certidão na pasta". Só lê o portal: não paga nem cria pedido.', input_schema: { type: 'object', properties: { leadId: { type: 'string' } }, required: ['leadId'] } },
  { name: 'ver_extensoes', description: 'Situação de TODAS as extensões do Chrome (Inter, Creditas, Santander/Credimorar, Financiamento, Certidão ONR): ligada ou não, último sinal, o que está rodando agora e quantos pedidos na fila. Use quando perguntarem se as extensões estão funcionando, por que algo não andou, ou o que está rodando.', input_schema: { type: 'object', properties: {} } },
  { name: 'rodar_financiamento', description: 'PREPARA a análise do FINANCIAMENTO HABITACIONAL (cria proposta nova; confirmação antes): Credimorar (Bradesco e Santander), o NOSSO portal do Inter e/ou o portal Itaú Imóveis (Itaú). bancos: lista com CREDIMORAR, INTER e/ou ITAU (padrão: os três). Usa os valores do card; se faltar valor, a ferramenta devolve o que falta — pergunte à pessoa e chame de novo com eles (são gravados no card no Confirmar, como o botão "Ajustar"). CAIXA não é aqui: é rodar_caixa.', input_schema: { type: 'object', properties: { leadId: { type: 'string' }, bancos: { type: 'array', items: { type: 'string' } }, valorImovel: { type: 'number' }, valorFinanciado: { type: 'number' }, renda1: { type: 'number', description: 'renda bruta mensal do 1º' }, renda2: { type: 'number' }, prazoMeses: { type: 'number' } }, required: ['leadId'] } },
  { name: 'rodar_caixa', description: 'CAIXA ECONÔMICA (Home Equity ou Financiamento) pela extensão Cadastro CAIXA, mesma fila dos botões do card, nesta ordem: consulta (do nome) → cadastro → analise (Avaliação de Risco, a análise de crédito). Sem passo, a ferramenta prepara o PRÓXIMO. passo "ver" só mostra o andamento. A analise só quando a pessoa pedir pra rodar o crédito na CAIXA (o Confirmar é a autorização dela). PREPARA (confirmação antes).', input_schema: { type: 'object', properties: { leadId: { type: 'string' }, passo: { type: 'string', enum: ['consulta', 'cadastro', 'analise', 'ver'] }, enviar: { type: 'boolean', description: 'analise: false = preenche e para antes de enviar (padrão: envia)' }, conferido: { type: 'boolean', description: 'true só se a pessoa disse que conferiu o cadastro no Caixa Aqui' }, denovo: { type: 'boolean', description: 'true só se a pessoa pediu pra rodar de novo' }, price: { type: 'boolean', description: 'true só se a pessoa pediu PRICE' } }, required: ['leadId'] } },
  { name: 'conferir_financiamento', description: 'Manda as extensões CONFERIREM (só ler) a situação do Financiamento do cliente nos bancos (Credimorar, Inter e Itaú). Não cria proposta.', input_schema: { type: 'object', properties: { leadId: { type: 'string' } }, required: ['leadId'] } },
  { name: 'marcar_pix_pago', description: 'PREPARA marcar o PIX da certidão do cliente como PAGO (confirmação antes) — use quando a pessoa disser que o cliente pagou. Depois disso a extensão do ONR passa a buscar a certidão emitida sozinha.', input_schema: { type: 'object', properties: { leadId: { type: 'string' } }, required: ['leadId'] } },
  { name: 'enviar_onus_pos_registro', description: 'PREPARA o envio da CERTIDÃO DE ÔNUS PÓS-REGISTRO (a da pasta IMOVEL do Drive) ao consultor do INTER, respondendo a conversa do processo, pra pagamento ao vendedor (confirmação antes). Acontece sozinho quando o card vai pra "Pagamento ao Vendedor"; use pra mandar de novo ou quando faltou algo.', input_schema: { type: 'object', properties: { leadId: { type: 'string' } }, required: ['leadId'] } },
  { name: 'vincular_emails_banco', description: 'Procura em TODAS as caixas de e-mail ligadas ao CRM (comercial, Fabio, Andreia…) os e-mails dos BANCOS (Inter, Creditas, Credimorar/Santander, Bradesco, Itaú, CAIXA) que citam o cliente (nome completo, CPF ou nº da proposta) e liga ao card — aparecem na conversa dele. Só administrador. Use quando pedirem "vincula os e-mails do Inter no card do Pedro".', input_schema: { type: 'object', properties: { leadId: { type: 'string' }, termos: { type: 'array', items: { type: 'string' }, description: 'termos extras (nº da proposta, outro nome)' } }, required: ['leadId'] } },
  { name: 'renomear_onus_pos_registro', description: 'Renomeia no Drive (pasta IMOVEL) a certidão de ônus do cliente pra "CERTIDAO DE ONUS POS REGISTRO - MATRICULA X". Use quando pedirem pra marcar/renomear a ônus como pós-registro.', input_schema: { type: 'object', properties: { leadId: { type: 'string' } }, required: ['leadId'] } },
  { name: 'ler_minuta', description: 'Lê AGORA a MINUTA do contrato na pasta do cliente no Drive (pasta MINUTA) e preenche o card: crédito, compra e venda, entrada, avaliação, banco, prazo, taxa e 1ª parcela (só o que estiver escrito; nota com "era X"). releitura=true lê de novo o que já foi lido.', input_schema: { type: 'object', properties: { leadId: { type: 'string' }, releitura: { type: 'boolean' } }, required: ['leadId'] } },
  { name: 'escolher_voz', description: 'Abre no balão a lista de VOZES do assistente (todas brasileiras) pra pessoa ouvir e escolher. Use quando pedirem pra mudar/trocar/escolher a voz, perguntarem que vozes existem ou reclamarem da voz.', input_schema: { type: 'object', properties: {} } },
  { name: 'consultar_cartorio', description: 'Mapa dos cartórios de Registro de Imóveis do RI Digital (todos os estados): quais cartórios ficam numa cidade, o número do Ofício, a abrangência (bairros/municípios atendidos) e se tem Certidão Digital. Use pra saber qual cartório atende um imóvel ou onde um "Nº Ofício" fica no portal (ex.: no DF o 3º fica em Águas Claras).', input_schema: { type: 'object', properties: { uf: { type: 'string' }, cidade: { type: 'string', description: 'omita pra listar as cidades do estado' } }, required: ['uf'] } },
  { name: 'ver_certidao', description: 'Situação dos pedidos de certidão do cliente (pedido, protocolo, valor, PIX, paga, emitida). Se o PIX já foi gerado, o código aparece no balão com botão Copiar pra pessoa encaminhar — NÃO leia o código em voz alta. O PIX demora alguns minutos depois do pedido (a extensão faz o pedido no portal).', input_schema: { type: 'object', properties: { leadId: { type: 'string' } }, required: ['leadId'] } },
  // ── chat por texto (Fabio 23/11: "abrir o chat para fazer as funções novamente, exemplo: colocar documentação, pedir para criar card, rodar crédito") ──
  { name: 'ler_arquivo_do_chat', description: 'Lê um ARQUIVO que a pessoa anexou AQUI no chat (PDF ou foto — o arquivoId vem na mensagem dela, em "[Arquivos anexados no chat: …]") e responde a pergunta lendo o arquivo de verdade (ex.: "nome, CPF, data de nascimento e estado civil", "que documento é esse?"). Só lê: não grava nada.', input_schema: { type: 'object', properties: { arquivoId: { type: 'string' }, pergunta: { type: 'string' } }, required: ['arquivoId', 'pergunta'] } },
  { name: 'anexar_documento', description: 'PREPARA (confirmação antes) colocar no card do cliente os arquivos que a pessoa anexou AQUI no chat: vão pra pasta do cliente no Drive e pra conversa do card pelo fluxo do CRM (o mesmo dos documentos que a equipe anexa no card) e entram na leitura/conferência de documentos. arquivoIds = os ids da mensagem "[Arquivos anexados no chat: …]" (todos, se a pessoa não escolher).', input_schema: { type: 'object', properties: { leadId: { type: 'string' }, arquivoIds: { type: 'array', items: { type: 'string' } } }, required: ['leadId', 'arquivoIds'] } },
  { name: 'criar_card', description: 'PREPARA (confirmação antes) um CARD NOVO (lead), pela mesma rota do botão "+ Novo Lead". Antes de chamar, SEMPRE pergunte à pessoa o telefone e o e-mail do cliente (mesmo que estejam nos documentos: mostre e peça pra confirmar ou corrigir) e o funil. Obrigatórios: nome (do titular), telefone (com DDD), e-mail e funil ("Home Equity", "Habitação"/"Financiamento" ou o nome do funil). etapa opcional (padrão: Prospecção, ou a 1ª do funil). Se o telefone já tem card, a ferramenta devolve o card existente: pergunte à pessoa se cria mesmo assim (criarMesmoAssim true). arquivoIds = arquivos do chat pra já anexar no card novo. Nunca invente dado: o que não estiver no pedido ou no documento fica vazio.', input_schema: { type: 'object', properties: { nome: { type: 'string' }, telefone: { type: 'string' }, funil: { type: 'string' }, etapa: { type: 'string' }, cpf: { type: 'string' }, email: { type: 'string' }, nascimento: { type: 'string', description: 'DD/MM/AAAA' }, valorCredito: { type: 'number' }, valorImovel: { type: 'number' }, participante2: { type: 'object', properties: { nome: { type: 'string' }, cpf: { type: 'string' }, telefone: { type: 'string' }, nascimento: { type: 'string' } } }, arquivoIds: { type: 'array', items: { type: 'string' } }, criarMesmoAssim: { type: 'boolean' }, semTelefone: { type: 'boolean', description: 'true só quando a pessoa disse que não tem o telefone' }, semEmail: { type: 'boolean', description: 'true só quando a pessoa disse que não tem o e-mail' }, linkOrigem: { type: 'string', description: 'o link (Drive/Adobe/Dropbox) de onde vieram os documentos, vira nota no card' } }, required: ['nome', 'funil'] } },
  { name: 'abrir_link', description: 'Abre um LINK de compartilhamento que a pessoa colou no chat (pasta ou arquivo do Google Drive pela conexão Google do CRM; Adobe; Dropbox), baixa os PDFs/fotos (pastas: inclui subpastas) e devolve cada um com arquivoId, como se tivesse sido anexado no chat. Depois: ler_arquivo_do_chat pra tirar os dados, anexar_documento ou criar_card com esses arquivoIds. Só lê: não grava nada. Use SEMPRE que a mensagem tiver link do drive.google.com/docs.google.com/Adobe/Dropbox — nunca diga que não consegue abrir.', input_schema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } },
  { name: 'enviar_arquivo', description: 'PREPARA (confirmação antes) o envio de ARQUIVO(S) pro cliente pelo WhatsApp: os do chat (arquivoId, anexados aqui ou vindos de abrir_link — inclusive a pasta do Drive do card). Só com a janela de 24 h aberta.', input_schema: { type: 'object', properties: { leadId: { type: 'string' }, arquivoIds: { type: 'array', items: { type: 'string' } }, legenda: { type: 'string' } }, required: ['leadId', 'arquivoIds'] } },
  ...CRM_TOOLS,
];
export const ACTION_TOOL_NAMES = new Set(ACTION_TOOLS.map((t) => t.name));

/** Arquivos anexados no chat do Jarvis (Fabio 23/11): ficam na memória do servidor por 60 min, só pra quem anexou. Saem daqui pra o card pelo anexar_documento/criar_card
 *  (rota documentos-equipe) — nunca direto pro Drive. Servidor reiniciou (deploy) = some, como as ações pendentes: a pessoa anexa de novo. */
type UploadChat = { id: string; accountId: string; userId: string; nome: string; mimeType: string; buffer: Buffer; at: number };
const uploads = new Map<string, UploadChat>();
const UPLOAD_TTL = 60 * 60_000;
export const UPLOAD_MAX = 20_000_000;
export function guardarUploadDoChat(p: { accountId: string; userId: string; nome: string; mimeType: string; buffer: Buffer }): { id: string; nome: string; mimeType: string; tamanho: number } {
  const agora = Date.now();
  for (const [k, v] of uploads) if (agora - v.at > UPLOAD_TTL) uploads.delete(k);
  const id = `arq_${crypto.randomBytes(6).toString('hex')}`;
  const nome = String(p.nome || 'documento').replace(/[\\/]/g, '-').slice(0, 160) || 'documento';
  uploads.set(id, { ...p, id, nome, at: agora });
  return { id, nome, mimeType: p.mimeType, tamanho: p.buffer.length };
}
function uploadDoChat(accountId: string, userId: string, id: string): UploadChat {
  const u = uploads.get(String(id || '').trim());
  if (!u || u.accountId !== accountId || u.userId !== userId || Date.now() - u.at > UPLOAD_TTL) throw new Error(`o arquivo do chat "${id}" expirou (passa de 1 h ou o servidor reiniciou) — peça pra pessoa anexar de novo`);
  return u;
}
const idsDoChat = (v: unknown): string[] => [...new Set((Array.isArray(v) ? v : [v]).map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 10);
/** Arquivos do chat → card, pela rota da tela (documentos-equipe: pasta do cliente no Drive + conversa + conferência). Em lotes de até ~22 MB (limite do JSON da API). */
async function anexarNoCard(token: string, accountId: string, userId: string, leadId: string, ids: string[]): Promise<string[]> {
  const arqs = ids.map((id) => uploadDoChat(accountId, userId, id));
  const lotes: UploadChat[][] = [];
  let atual: UploadChat[] = [], soma = 0;
  for (const u of arqs) { if (atual.length && soma + u.buffer.length > 16_000_000) { lotes.push(atual); atual = []; soma = 0; } atual.push(u); soma += u.buffer.length; }
  if (atual.length) lotes.push(atual);
  const nomes: string[] = [];
  for (const lote of lotes) {
    const r = await callApi(token, 'POST', `/leads/${leadId}/documentos-equipe`, { arquivos: lote.map((u) => ({ nome: u.nome, mimeType: u.mimeType, base64: u.buffer.toString('base64') })) });
    nomes.push(...(Array.isArray(r?.anexados) ? r.anexados : lote.map((u) => u.nome)));
  }
  return nomes;
}
const tamanhoLegivel = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1).replace('.', ',')} MB` : `${Math.max(1, Math.round(n / 1000))} KB`);
/** "(61) 99999-8888" a partir de qualquer forma do número (com ou sem 55). Vazio = número inválido. Pura. */
export function telefoneDoCard(t: string): string {
  let d = String(t || '').replace(/\D/g, '');
  if (d.length >= 12 && d.startsWith('55')) d = d.slice(2);
  if (d.length !== 10 && d.length !== 11) return '';
  return `(${d.slice(0, 2)}) ${d.slice(2, d.length - 4)}-${d.slice(-4)}`;
}

const TELAS: Record<string, { path: string; label: string }> = {
  funil_home_equity: { path: '/funil-home-equity', label: 'Funil Home Equity' }, funil_habitacao: { path: '/funil-habitacao', label: 'Funil Habitação' },
  analise_credito: { path: '/analise-credito', label: 'Análise de Crédito' }, supervisao: { path: '/supervisao', label: 'Supervisão de sexta' }, tarefas: { path: '/tarefas', label: 'Tarefas' },
  dashboard: { path: '/dashboard', label: 'Dashboard' }, email: { path: '/email', label: 'E-mail' }, financeiro: { path: '/financeiro', label: 'Financeiro' },
  remarketing: { path: '/remarketing', label: 'Remarketing' }, templates: { path: '/templates', label: 'Templates' },
};

async function leadOf(accountId: string, leadId: string) {
  const l = await prisma.lead.findFirst({ where: { id: String(leadId || ''), accountId }, select: { id: true, name: true, status: true, stage: { select: { name: true } }, pipeline: { select: { id: true, name: true, department: { select: { name: true } } } }, customFields: true } });
  if (!l) throw new Error('cliente não encontrado (use buscar_clientes pra achar o leadId)');
  return l;
}
function pendente(p: { accountId: string; userId: string; tipo: string; descricao: string; params: Record<string, any> }, fila: PendingAction[]) {
  limpar();
  const a: PendingAction = { ...p, id: crypto.randomUUID(), at: Date.now() };
  pendentes.set(a.id, a); fila.push(a);
  return { aguardandoConfirmacao: true, oQueVaiAcontecer: p.descricao, instrucao: 'Diga à pessoa exatamente o que vai acontecer e pergunte se confirma. NÃO diga que já foi feito.' };
}

/** Card SEM o link da pasta (Fabio 30/10: "não tem dados desse cliente no card, só o documento no Drive"): procura a pasta do cliente pelo NOME em LEADS ATIVOS e LEADS FRIOS dos setores.
 *  `nomePasta` = nome dito pela pessoa (quando o card só tem o telefone). Só devolve `achada` se for UMA pasta (ou uma com o nome exato); senão as candidatas. */
async function pastaPeloNome(accountId: string, l: { name: string; customFields: unknown }, nomePasta?: string): Promise<{ achada: { id: string; nome: string } | null; candidatas: string[] }> {
  const cf = (l.customFields || {}) as Record<string, any>;
  const nomes = [nomePasta, cf.participante_1, l.name].map((x) => String(x || '').trim()).filter((x) => x && !/^[+\d\s()-]+$/.test(x));
  if (!nomes.length) return { achada: null, candidatas: [] };
  const g = require('./google.service') as typeof import('./google.service');
  const drive = await g.getDrive(accountId);
  const { loadAreas } = require('./drive-lifecycle.service') as typeof import('./drive-lifecycle.service');
  const pais = (await loadAreas(accountId)).flatMap((a) => [a.ativos, a.frios]).filter((x): x is string => !!x);
  const PARTICULAS = new Set(['de', 'da', 'do', 'das', 'dos', 'e']);
  for (const nome of nomes) {
    const palavras = norm(nome).split(/\s+/).filter((w) => w.length > 1 && !PARTICULAS.has(w));
    if (!palavras.length) continue;
    const achadas = new Map<string, string>();
    for (const pai of pais) {
      const r = await drive.files.list({ q: `'${pai}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false and name contains '${palavras[0].replace(/'/g, "\\'")}'`, fields: 'files(id,name)', pageSize: 50, supportsAllDrives: true, includeItemsFromAllDrives: true }).catch(() => null);
      for (const f of r?.data.files || []) {
        const doNome = norm(f.name || '').split(/\s+/);
        if (doNome.includes(palavras[0]) && doNome.includes(palavras[palavras.length - 1])) achadas.set(f.id!, f.name || '');
      }
    }
    const lista = [...achadas.entries()];
    const exata = lista.filter(([, n]) => norm(n) === norm(nome));
    if (lista.length === 1 || exata.length === 1) { const [id, n] = lista.length === 1 ? lista[0] : exata[0]; return { achada: { id, nome: n }, candidatas: [] }; }
    if (lista.length > 1) return { achada: null, candidatas: lista.map(([, n]) => n).slice(0, 8) };
  }
  return { achada: null, candidatas: [] };
}

async function pastaDoCliente(accountId: string, leadId: string, nomePasta?: string) {
  const l = await leadOf(accountId, leadId);
  const link = String(((l.customFields || {}) as any).link_pasta_drive || '');
  const g = require('./google.service') as typeof import('./google.service');
  let pasta = link ? g.extractFolderId(link) : '';
  if (!pasta) {
    const busca = await pastaPeloNome(accountId, l, nomePasta);
    if (!busca.achada) throw new Error(busca.candidatas.length
      ? `o card do ${l.name} não tem o link da pasta e achei mais de uma pasta com esse nome no Drive: ${busca.candidatas.join('; ')} — diga qual (nomePasta)`
      : `o ${l.name} não tem pasta do Drive no card (campo link_pasta_drive) e não achei pasta com esse nome em LEADS ATIVOS/FRIOS — diga o nome da pasta (nomePasta)`);
    pasta = busca.achada.id;
  }
  const drive = await g.getDrive(accountId);
  const info = (await drive.files.get({ fileId: pasta, fields: 'id,name,parents', supportsAllDrives: true })).data;
  const pai = info.parents?.[0] || '';
  const { loadAreas } = require('./drive-lifecycle.service') as typeof import('./drive-lifecycle.service');
  const areas = await loadAreas(accountId);
  let onde = 'fora das pastas de leads', area = areas.find((a) => a.ativos === pai);
  if (area) onde = `LEADS ATIVOS (${area.nome})`;
  else if ((area = areas.find((a) => a.frios === pai))) onde = `LEADS FRIOS (${area.nome})`;
  else {
    const avo = pai ? (await drive.files.get({ fileId: pai, fields: 'parents', supportsAllDrives: true }).catch(() => null))?.data.parents?.[0] : '';
    const bisavo = avo ? (await drive.files.get({ fileId: avo, fields: 'parents', supportsAllDrives: true }).catch(() => null))?.data.parents?.[0] : '';
    area = areas.find((a) => a.concluidos && (a.concluidos === avo || a.concluidos === bisavo));
    if (area) onde = `CONCLUÍDOS (${area.nome})`;
  }
  return { l, pasta, nome: info.name || '', onde, area, g, semLink: !link };
}
/** PROPOSTA REGISTRADA PELO JARVIS (Fabio 30/10: cliente sem proposta no card, só o documento no Drive, e precisa rodar no Inter). Mesmo texto da proposta manual do site
 *  (SITE A&F/proposta-manual-home-equity.html): a extensão do Inter e o leitor do card (parseProposalForm) já entendem esse formato. Fica no card (`_propostaManual`), não na conversa —
 *  não aparece como mensagem do cliente nem dispara a análise automática. */
const PROPOSTA_MARCAS = ['Proposta preenchida no site', 'PROPOSTA RECEBIDA', 'Preenchi a proposta', 'Proposta manual'];
type EndP = { logradouro?: string; numero?: string | number; complemento?: string; bairro?: string; cidade?: string; uf?: string; cep?: string };
/** 500000 / "500.000,00" / "R$ 500 mil" → 500000 */
function valorP(v: unknown): number {
  if (typeof v === 'number') return v;
  const t = String(v ?? '').toLowerCase().replace(/r\$\s*/g, '').trim();
  const mil = t.match(/^([\d.,]+)\s*mil/);
  const base = (mil ? mil[1] : t).replace(/[^\d.,]/g, '');
  const n = base.includes(',') ? Number(base.replace(/\./g, '').replace(',', '.')) : /\.\d{3}$/.test(base) ? Number(base.replace(/\./g, '')) : Number(base);
  return Number.isFinite(n) ? n * (mil ? 1000 : 1) : 0;
}
const moedaP = (v: unknown) => `R$ ${valorP(v).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const cepP = (c: unknown) => { const d = String(c ?? '').replace(/\D/g, ''); return d.length === 8 ? `${d.slice(0, 5)}-${d.slice(5)}` : ''; };
const endP = (e: EndP) => `${String(e.logradouro || '').trim()}, ${String(e.numero ?? '').trim() || 's/n'}${e.complemento ? ` - ${String(e.complemento).trim()}` : ''} — ${String(e.bairro || '').trim()}, ${String(e.cidade || '').trim()}/${String(e.uf || '').trim().toUpperCase()} — CEP ${cepP(e.cep)}`;
const endIncompleto = (e: EndP | undefined) => !e || !cepP(e.cep) || !String(e.logradouro || '').trim() || !String(e.cidade || '').trim() || !String(e.uf || '').trim();
export function montarPropostaManual(d: Record<string, any>): { texto: string; faltam: string[]; avisos: string[] } {
  const faltam: string[] = [], avisos: string[] = [];
  const nome = String(d.nome || '').trim(), cpf = String(d.cpf || '').replace(/\D/g, ''), nasc = String(d.nascimento || '').trim();
  const imovel = (d.imovel || {}) as { tipo?: string; mesmoEndereco?: boolean; endereco?: EndP };
  const quitado = /^n/i.test(String(d.quitado || '')) ? 'Não' : /^s/i.test(String(d.quitado || '')) ? 'Sim' : '';
  if (!nome) faltam.push('nome completo');
  if (cpf.length !== 11) faltam.push('CPF');
  if (!/^\d{2}\/\d{2}\/\d{4}$/.test(nasc)) faltam.push('data de nascimento (DD/MM/AAAA)');
  if (!String(d.estadoCivil || '').trim()) faltam.push('estado civil');
  if (endIncompleto(d.endereco)) faltam.push('endereço do cliente com CEP (rua, número, bairro, cidade/UF)');
  if (!String(imovel.tipo || '').trim()) faltam.push('tipo do imóvel (casa, apartamento…)');
  if (!imovel.mesmoEndereco && endIncompleto(imovel.endereco)) faltam.push('endereço do imóvel com CEP (ou dizer que é o mesmo do cliente)');
  if (!(valorP(d.valorImovel) > 0)) faltam.push('valor do imóvel');
  if (!(valorP(d.credito) > 0)) faltam.push('crédito desejado');
  if (!(Number(String(d.prazo ?? '').replace(/\D/g, '')) > 0)) faltam.push('prazo (meses)');
  if (!quitado) faltam.push('imóvel quitado? (sim/não)');
  if (quitado === 'Não' && !(valorP(d.saldoDevedor) > 0)) faltam.push('saldo devedor do financiamento do imóvel');
  if (!String(d.email || '').trim()) avisos.push('sem e-mail: a extensão usa o do card, se houver');
  if (!String(d.celular || '').trim()) avisos.push('sem celular: a extensão usa o telefone do card/WhatsApp');
  if (!(valorP(d.renda) > 0)) avisos.push('sem renda: o Inter roda com a renda padrão da extensão');
  const p2 = d.participante2 && String(d.participante2.nome || '').trim() ? d.participante2 : null;
  if (p2 && String(p2.cpf || '').replace(/\D/g, '').length !== 11) faltam.push('CPF do 2º participante');
  const linha = (rotulo: string, v: unknown) => (String(v ?? '').trim() ? `${rotulo}: ${String(v).trim()}\n` : '');
  const credito = valorP(d.credito), saldo = valorP(d.saldoDevedor);
  const texto = `📋 Proposta manual — Crédito com Garantia de Imóvel (Home Equity)
Cliente: ${nome}


👤 *DADOS DO CLIENTE*
CPF: ${cpf.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4')}
Nascimento: ${nasc}
${linha('E-mail', d.email)}${linha('Celular', d.celular)}${linha('Gênero', d.genero)}${linha('Nacionalidade', d.nacionalidade)}${linha('Naturalidade', d.naturalidade)}Estado civil: ${String(d.estadoCivil || '').trim()}
${valorP(d.renda) > 0 ? `Renda bruta: ${moedaP(d.renda)}\n` : ''}
🏠 *ENDEREÇO*
${d.endereco ? endP(d.endereco) : ''}
${p2 ? `
👥 *2º PARTICIPANTE*
Nome: ${p2.nome} | CPF: ${p2.cpf || '—'} | Nascimento: ${p2.nascimento || '—'}
Celular: ${p2.celular || '—'} | Relação: ${p2.relacao || '—'}
Compõe renda: ${p2.compoeRenda ? 'Sim' : 'Não'}
${p2.compoeRenda ? `Renda bruta: ${moedaP(p2.renda)}\n` : 'Renda bruta: R$ 1,00\n'}` : ''}
🏠 *IMÓVEL EM GARANTIA*
Tipo: ${String(imovel.tipo || '').trim()}
Endereço: ${imovel.mesmoEndereco ? 'mesmo endereço do cliente' : imovel.endereco ? endP(imovel.endereco) : ''}

💰 *VALORES DA PROPOSTA*
Valor do imóvel (garantia): ${moedaP(d.valorImovel)}
Crédito desejado: ${moedaP(credito)}
Prazo: ${String(d.prazo ?? '').replace(/\D/g, '')} meses
Imóvel quitado: ${quitado}${quitado === 'Não' ? `\nValor que falta para quitação: ${moedaP(saldo)}\nTroco na conta do cliente (crédito − saldo): ${moedaP(credito - saldo)}` : ''}
Certidão de ônus/matrícula: ${String(d.certidao || '').trim() || 'Não sei'}`;
  return { texto, faltam, avisos };
}

/** Arquivos do cliente que o Jarvis pode ler/mostrar: os que ele mandou na conversa + os da pasta dele no Drive (Fabio 29/10: "procura em tudo, conversa e pasta"). PDF e imagem. */
type ArqCliente = { source: 'att' | 'drive'; ref: string; fileName: string; mimeType: string; tipo?: string; driveFileId?: string | null };
const ARQ_OK = (m: string) => m === 'application/pdf' || /^image\/(jpeg|png|gif|webp|heic|heif)$/.test(m);
export async function arquivosDoCliente(accountId: string, l: { id: string; name?: string; customFields: unknown }, nomePasta?: string): Promise<ArqCliente[]> {
  const cf = (l.customFields || {}) as Record<string, any>;
  const rev = (cf._docReview || {}) as Record<string, any>;
  const atts = await prisma.messageAttachment.findMany({ where: { leadId: l.id, message: { direction: 'INBOUND' } }, orderBy: { createdAt: 'desc' }, select: { id: true, fileName: true, mimeType: true, driveFileId: true } });
  const out: ArqCliente[] = atts.filter((a) => ARQ_OK(a.mimeType)).map((a) => ({ source: 'att', ref: a.id, fileName: a.fileName, mimeType: a.mimeType, tipo: rev[a.id]?.tipo, driveFileId: a.driveFileId }));
  const link = String(cf.link_pasta_drive || '').trim();
  // Sem o link no card: a pasta achada pelo nome do cliente (Fabio 30/10).
  const pastaId = link ? '' : (await pastaPeloNome(accountId, { name: l.name || '', customFields: l.customFields }, nomePasta).catch(() => null))?.achada?.id || '';
  if (link || pastaId) {
    try {
      const g = require('./google.service') as typeof import('./google.service');
      const ja = new Set(out.map((a) => a.driveFileId).filter(Boolean));
      for (const f of await g.listAllFilesInFolderTree(accountId, pastaId || g.extractFolderId(link), 3)) if (ARQ_OK(f.mimeType) && !ja.has(f.id)) out.push({ source: 'drive', ref: f.id, fileName: f.path || f.name, mimeType: f.mimeType });
    } catch { /* sem Drive: só os da conversa */ }
  }
  return out;
}
export function acharArquivo(lista: ArqCliente[], arquivo: string): ArqCliente | undefined {
  const q = norm(arquivo || '');
  if (!q) return undefined;
  return lista.find((a) => norm(a.fileName).includes(q)) || lista.find((a) => norm(a.tipo || '').includes(q)) || lista.find((a) => q.split(' ').filter((w) => w.length >= 3).every((w) => norm(`${a.fileName} ${a.tipo || ''}`).includes(w)));
}
export async function baixarArquivo(accountId: string, a: ArqCliente): Promise<{ buffer: Buffer; mimeType: string }> {
  const g = require('./google.service') as typeof import('./google.service');
  if (a.source === 'att') {
    const row = await prisma.messageAttachment.findUnique({ where: { id: a.ref }, select: { data: true, driveFileId: true, mimeType: true } });
    if (row?.data?.length) return g.convertHeicIfNeeded(Buffer.from(row.data), row.mimeType);
    if (row?.driveFileId) return g.downloadDriveFileForVision(accountId, row.driveFileId, row.mimeType);
    throw new Error('o arquivo não está mais disponível (nem no banco nem no Drive)');
  }
  return g.downloadDriveFileForVision(accountId, a.ref, a.mimeType);
}

/** Limites da API da Anthropic: ~32 MB por pedido (o arquivo vai em base64, +33%) e 100 páginas por PDF; foto até 5 MB. Arquivo de até 50 MB (Fabio 29/10): PDF grande é dividido em partes por página; foto grande é reduzida. */
const PARTE_MAX = 18_000_000;
async function partesParaLer(buffer: Buffer, mimeType: string): Promise<{ buffer: Buffer; mimeType: string; rotulo: string }[]> {
  if (mimeType !== 'application/pdf') {
    if (buffer.length <= 3_700_000) return [{ buffer, mimeType, rotulo: 'imagem' }];
    try {
      const sharp = require('sharp');
      const out: Buffer = await sharp(buffer).rotate().resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
      return [{ buffer: out, mimeType: 'image/jpeg', rotulo: 'imagem' }];
    } catch { throw new Error('a foto passa de 5 MB e não consegui reduzir aqui'); }
  }
  const { PDFDocument } = require('pdf-lib') as typeof import('pdf-lib');
  let doc;
  try { doc = await PDFDocument.load(buffer, { ignoreEncryption: true }); } catch { if (buffer.length <= PARTE_MAX) return [{ buffer, mimeType, rotulo: 'documento' }]; throw new Error('não consegui abrir o PDF pra dividir (protegido ou corrompido)'); }
  const total = doc.getPageCount();
  if (buffer.length <= PARTE_MAX && total <= 100) return [{ buffer, mimeType, rotulo: 'documento' }];
  const corta = async (de: number, ate: number): Promise<{ buffer: Buffer; mimeType: string; rotulo: string }[]> => {
    const novo = await PDFDocument.create();
    const pgs = await novo.copyPages(doc!, Array.from({ length: ate - de }, (_, k) => de + k));
    pgs.forEach((pg) => novo.addPage(pg));
    const b = Buffer.from(await novo.save());
    if (b.length > PARTE_MAX && ate - de > 1) { const meio = de + Math.ceil((ate - de) / 2); return [...(await corta(de, meio)), ...(await corta(meio, ate))]; }
    if (b.length > 30_000_000) throw new Error(`a página ${de + 1} sozinha passa do limite da leitura`);
    return [{ buffer: b, mimeType, rotulo: de + 1 === ate ? `pág. ${ate}` : `págs. ${de + 1}–${ate}` }];
  };
  const nPartes = Math.max(Math.ceil(buffer.length / PARTE_MAX), Math.ceil(total / 100));
  const porParte = Math.ceil(total / nPartes);
  const partes: { buffer: Buffer; mimeType: string; rotulo: string }[] = [];
  for (let i = 0; i < total; i += porParte) partes.push(...(await corta(i, Math.min(total, i + porParte))));
  if (partes.length > 6) throw new Error(`o PDF tem ${total} páginas e precisaria de ${partes.length} leituras — peça uma parte específica (ex.: "a última página")`);
  return partes;
}
async function perguntarAoDocumento(buffer: Buffer, mimeType: string, texto: string): Promise<string> {
  const isPdf = mimeType === 'application/pdf';
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY || '', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'claude-sonnet-5', max_tokens: 3000, system: 'Você analisa documentos de clientes de um correspondente bancário (crédito com garantia de imóvel e financiamento habitacional) para a EQUIPE. Responda em português, direto, citando o que está escrito no documento (números, nomes, datas). Se algo não aparece ou está ilegível, diga isso — nunca invente.', messages: [{ role: 'user', content: [{ type: isPdf ? 'document' : 'image', source: { type: 'base64', media_type: isPdf ? 'application/pdf' : mimeType, data: buffer.toString('base64') } }, { type: 'text', text: texto }] }] }),
  });
  if (!res.ok) throw new Error(`não consegui ler o documento agora (${res.status})`);
  const j = (await res.json()) as { content: any[] };
  return (j.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
}

/** Texto da regra pro Jarvis: regra comum = começo; regra FIXA (enorme) = o pedaço em volta do termo procurado, pra ele copiar o trecho exato que quer trocar. */
function trechoDa(content: string, termo: string, fixa: boolean): string {
  if (!fixa || !termo) return content.slice(0, 1200);
  const i = content.toLowerCase().indexOf(termo.toLowerCase());
  if (i < 0) return content.slice(0, 1200);
  const a = Math.max(0, content.lastIndexOf('\n', i - 1));
  return content.slice(a, Math.min(content.length, a + 1600)).trim();
}
const SETORES = async (accountId: string) => prisma.department.findMany({ where: { accountId }, select: { id: true, name: true } });
const janelaAberta = async (leadId: string) => {
  const u = await prisma.message.findFirst({ where: { leadId, direction: 'INBOUND', channel: 'WHATSAPP' }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } });
  return !!u && Date.now() - u.createdAt.getTime() < 23.5 * 3600_000;
};
const bancosValidos = (b: unknown): string[] => (Array.isArray(b) ? b : [b]).map((x) => String(x || '').toUpperCase()).map((x) => (/SANTANDER|CREDIMORAR/.test(x) ? 'CREDIMORAR' : /INTER/.test(x) ? 'INTER' : /CREDITAS/.test(x) ? 'CREDITAS' : '')).filter(Boolean);
const NOME_BANCO: Record<string, string> = { INTER: 'Inter', CREDITAS: 'Creditas', CREDIMORAR: 'Santander' };

/** Roda (ou prepara) uma ferramenta de ação. token = Authorization de quem está falando (pras ações diretas que passam pelas rotas). */
export type DocAttachment = { type: 'document'; leadId: string; source: 'att' | 'drive'; ref: string; fileName: string; mimeType: string };
export async function runActionTool(p: { accountId: string; userId: string; token: string; name: string; input: any; conversa?: Fala[]; fila: PendingAction[]; nav: ScreenNav[]; audio?: AudioReq[]; copiar?: CopyReq[]; ui?: string[]; docs?: DocAttachment[] }): Promise<unknown> {
  const { accountId, userId, input } = p;
  switch (p.name) {
    case 'abrir_na_tela': {
      const d = norm(input?.destino);
      if (/conversa|card|cliente|inbox/.test(d)) { const l = await leadOf(accountId, input?.leadId); p.nav.push({ path: `/inbox?leadId=${l.id}`, label: `Conversa do ${l.name}` }); return { ok: true, abriu: `conversa do ${l.name}` }; }
      const k = Object.keys(TELAS).find((x) => d.replace(/\s+/g, '_').includes(x) || norm(TELAS[x].label) === d) || (/habita/.test(d) ? 'funil_habitacao' : /home|equity|funil/.test(d) ? 'funil_home_equity' : /analise|credito/.test(d) ? 'analise_credito' : /supervis/.test(d) ? 'supervisao' : /tarefa/.test(d) ? 'tarefas' : '');
      if (!k) return { erro: `não sei abrir "${input?.destino}"; opções: conversa, ${Object.keys(TELAS).join(', ')}` };
      p.nav.push(TELAS[k]); return { ok: true, abriu: TELAS[k].label };
    }
    case 'clientes_parados': {
      const dias = Math.max(1, Math.min(Number(input?.dias) || 3, 90));
      const corte = new Date(Date.now() - dias * 86400_000);
      const rows = await prisma.$queryRaw<any[]>`
        SELECT l.id, l.name, s.name AS etapa, p.name AS funil, max(m."createdAt") AS ultima, max(m."createdAt") FILTER (WHERE m.direction = 'INBOUND') AS ultima_cliente
        FROM "Lead" l JOIN "Stage" s ON s.id = l."stageId" JOIN "Pipeline" p ON p.id = l."pipelineId" LEFT JOIN "Message" m ON m."leadId" = l.id AND m.channel <> 'EMAIL'
        WHERE l."accountId" = ${accountId} AND l.status = 'OPEN' AND l.archived = false AND l."isGroup" = false
          AND (${input?.etapa ? `%${input.etapa}%` : '%'}::text = '%' OR s.name ILIKE ${input?.etapa ? `%${input.etapa}%` : '%'})
          AND (${input?.funil ? `%${input.funil}%` : '%'}::text = '%' OR p.name ILIKE ${input?.funil ? `%${input.funil}%` : '%'})
        GROUP BY l.id, l.name, s.name, p.name HAVING coalesce(max(m."createdAt"), l."createdAt") < ${corte}
        ORDER BY coalesce(max(m."createdAt"), l."createdAt") ASC LIMIT 25`;
      return { total: rows.length, clientes: rows.map((r) => ({ leadId: r.id, nome: r.name, funil: r.funil, etapa: r.etapa, ultimaMensagem: quando(r.ultima) || 'nunca', ultimaDoCliente: quando(r.ultima_cliente) || 'nunca' })) };
    }
    case 'resumo_funil': {
      const rows = await prisma.$queryRaw<any[]>`SELECT p.name AS funil, s.name AS etapa, s."order" AS ordem, count(l.id)::int AS n FROM "Lead" l JOIN "Stage" s ON s.id = l."stageId" JOIN "Pipeline" p ON p.id = l."pipelineId"
        WHERE l."accountId" = ${accountId} AND l.status = 'OPEN' AND l.archived = false AND l."isGroup" = false AND p.name ILIKE ${input?.funil ? `%${input.funil}%` : '%'}
        GROUP BY p.name, s.name, s."order" ORDER BY p.name, s."order"`;
      return rows.map((r) => ({ funil: r.funil, etapa: r.etapa, clientes: r.n }));
    }
    case 'criar_anotacao': {
      const l = await leadOf(accountId, input?.leadId);
      await callApi(p.token, 'POST', '/notes', { leadId: l.id, content: `🗣️ ${String(input?.texto || '').trim()}` });
      return { ok: true, anotadoEm: l.name };
    }
    case 'criar_lembrete': {
      const d = new Date(String(input?.quando || ''));
      if (isNaN(d.getTime())) return { erro: 'data/hora inválida (use ISO 8601, ex.: 2026-10-30T09:00:00-03:00)' };
      const l = input?.leadId ? await leadOf(accountId, input.leadId) : null;
      if (d.getTime() < Date.now() - 60_000) return { erro: `esse horário (${quando(d)}) já passou — confirme a data` };
      await callApi(p.token, 'POST', '/tasks', { title: String(input?.titulo || '').trim().slice(0, 200), dueAt: d.toISOString(), userId, ...(l ? { leadId: l.id } : {}) });
      return { ok: true, lembrete: input?.titulo, quando: quando(d), cliente: l?.name || null, aviso: 'Na hora: push no celular + eu falo o lembrete aqui na tela (com o CRM aberto).' };
    }
    case 'conferir_analise': {
      const l = await leadOf(accountId, input?.leadId);
      const banks = bancosValidos(input?.bancos);
      if (!banks.length) return { erro: 'bancos: INTER, CREDITAS ou CREDIMORAR (Santander)' };
      const r = await callApi(p.token, 'POST', '/credit-analysis/requests', { leadIds: [l.id], banks, kind: 'CHECK' });
      return { ok: true, conferencia: banks.map((b) => NOME_BANCO[b]).join(', '), cliente: l.name, retorno: r, aviso: 'A extensão confere em 1–2 min (Chrome com a extensão aberto).' };
    }
    case 'ver_pasta': {
      const x = await pastaDoCliente(accountId, input?.leadId, input?.nomePasta);
      const arquivos = await x.g.listAllFilesInFolderTree(accountId, x.pasta, 2);
      return { cliente: x.l.name, pasta: x.nome, onde: x.onde, link: x.g.folderLink(x.pasta), ...(x.semLink ? { aviso: 'o card não tinha o link da pasta: achei pelo nome. Ofereça gravar o link no card (preencher_formulario, campo link_pasta_drive).' } : {}), arquivos: arquivos.filter((f) => !/folder$/.test(f.mimeType)).slice(0, 60).map((f) => f.path || f.name) };
    }
    case 'consultar_conhecimento': {
      const q = String(input?.pergunta || '').trim();
      if (!q) return { erro: 'diga o que quer saber' };
      const { searchKnowledge } = require('./knowledge.service') as typeof import('./knowledge.service');
      const deps = await SETORES(accountId);
      const lotes = await Promise.all([undefined, ...deps.map((d) => d.id)].map((d) => searchKnowledge(accountId, q, 6, d).catch(() => [])));
      const vistos = new Set<string>();
      const hits = lotes.flat().filter((h) => { const k = h.content.slice(0, 120); if (vistos.has(k)) return false; vistos.add(k); return true; }).sort((a, b) => b.score - a.score).slice(0, 14);
      // Regras FIXAS (CORE_RULES…) não passam pela busca por vetor: acha as linhas que mais batem com as palavras da pergunta.
      const fixas = await prisma.knowledgeEntry.findMany({ where: { accountId, fixedKey: { not: null } }, select: { title: true, content: true } });
      const palavras = q.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9]+/).filter((w) => w.length >= 4);
      for (const f of fixas) {
        const linhas = f.content.split(/\n(?=- )/).map((l) => ({ l, n: palavras.filter((w) => l.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').includes(w)).length })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n).slice(0, 4);
        for (const x of linhas) hits.unshift({ content: x.l, fileName: f.title, score: 1 });
      }
      return { total: hits.length, trechos: hits.map((h) => ({ fonte: h.fileName, texto: h.content.slice(0, 900) })), obs: hits.length ? 'Responda com base nestes trechos e cite a fonte; se não cobrirem a pergunta, diga que a Base não tem e ofereça registrar a regra (alterar_regra_ia).' : 'A Base de Conhecimento não tem nada sobre isso: diga isso, não invente, e ofereça registrar a regra (alterar_regra_ia).' };
    }
    case 'ver_regras_ia': {
      const t = String(input?.termo || '').trim();
      const deps = await SETORES(accountId);
      const rows = await prisma.knowledgeEntry.findMany({ where: { accountId, ...(t ? { OR: [{ title: { contains: t, mode: 'insensitive' } }, { content: { contains: t, mode: 'insensitive' } }] } : {}) }, orderBy: { updatedAt: 'desc' }, take: 20, select: { id: true, title: true, content: true, departmentId: true, fixedKey: true, updatedAt: true } });
      return { total: rows.length, regras: rows.map((r) => ({ id: r.id, titulo: r.title, setor: deps.find((d) => d.id === r.departmentId)?.name || 'todos', atualizada: quando(r.updatedAt), ...(r.fixedKey ? { fixa: true, tamanho: r.content.length } : {}), texto: trechoDa(r.content, t, !!r.fixedKey) })) };
    }
    case 'mover_pasta': {
      const x = await pastaDoCliente(accountId, input?.leadId);
      const dest = String(input?.destino || '').toUpperCase();
      if (!x.area) return { erro: `a pasta "${x.nome}" está ${x.onde}; não sei em qual área (Home Equity/Habitação) ela fica` };
      if (dest === 'FRIOS' && !x.area.frios) return { erro: `não achei LEADS FRIOS de ${x.area.nome}` };
      if (dest === 'CONCLUIDOS' && !x.area.concluidos) return { erro: `não achei CONCLUÍDOS de ${x.area.nome}` };
      if (!['ATIVOS', 'FRIOS', 'CONCLUIDOS'].includes(dest)) return { erro: 'destino: ATIVOS, FRIOS ou CONCLUIDOS' };
      const nomeDest = dest === 'ATIVOS' ? 'LEADS ATIVOS' : dest === 'FRIOS' ? 'LEADS FRIOS' : 'CONCLUÍDOS / ano / mês de hoje';
      return pendente({ accountId, userId, tipo: 'mover_pasta', params: { leadId: x.l.id, dest }, descricao: `Mover a pasta "${x.nome}" do ${x.l.name} de ${x.onde} para ${nomeDest} (${x.area.nome}).` }, p.fila);
    }
    case 'enviar_email': {
      const para = String(input?.para || '').split(/[,;]/).map((e) => e.trim().toLowerCase()).filter(Boolean);
      if (!para.length || para.some((e) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e))) return { erro: 'e-mail do destinatário inválido' };
      const assunto = String(input?.assunto || '').trim(), texto = String(input?.texto || '').trim();
      if (!assunto || !texto) return { erro: 'faltou assunto ou texto' };
      const l = input?.leadId ? await leadOf(accountId, input.leadId) : null;
      const caixa = await prisma.emailAccount.findFirst({ where: { accountId, userId: null }, orderBy: { createdAt: 'asc' }, select: { id: true, address: true } });
      if (!caixa) return { erro: 'a caixa de e-mail comercial não está configurada' };
      let replyToId: string | null = null, subject = assunto;
      if (l) {
        const ant = await prisma.emailMessage.findFirst({ where: { leadId: l.id, fromAddress: { in: para, mode: 'insensitive' } }, orderBy: { date: 'desc' }, select: { id: true, subject: true } });
        if (ant) { replyToId = ant.id; subject = /^re:/i.test(ant.subject || '') ? String(ant.subject) : `Re: ${ant.subject || assunto}`; }
      }
      const pedidos = (Array.isArray(input?.anexos) ? input.anexos : []).map((a: unknown) => norm(String(a))).filter(Boolean);
      const anexos: { driveFileId: string; filename: string; contentType: string }[] = [];
      if (pedidos.length) {
        if (!l) return { erro: 'pra anexar arquivo da pasta, diga de qual cliente (leadId)' };
        const x = await pastaDoCliente(accountId, l.id);
        const arquivos = (await x.g.listAllFilesInFolderTree(accountId, x.pasta, 2)).filter((f) => !/folder$/.test(f.mimeType));
        for (const q of pedidos) {
          const f = arquivos.find((a) => norm(a.name) === q) || arquivos.find((a) => norm(a.name).includes(q));
          if (!f) return { erro: `não achei "${q}" na pasta do cliente`, arquivos: arquivos.slice(0, 40).map((a) => a.path || a.name) };
          anexos.push({ driveFileId: f.id, filename: f.name, contentType: f.mimeType });
        }
      }
      const cc = String(input?.cc || '').trim();
      return pendente({ accountId, userId, tipo: 'enviar_email', params: { caixaId: caixa.id, to: para, cc, subject, body: texto, replyToId, leadId: l?.id || null, attachments: anexos }, descricao: `Enviar e-mail de ${caixa.address} para ${para.join(', ')}${cc ? ` (cc ${cc})` : ''}${replyToId ? ' respondendo no mesmo fio' : ''} — assunto "${subject}"${anexos.length ? ` — anexos: ${anexos.map((a) => a.filename).join('; ')}` : ' — sem anexo'}:\n\n${texto}` }, p.fila);
    }
    case 'alterar_regra_ia': {
      // Regras da IA valem pra todos os clientes: só administrador muda (colaborador pode ver).
      const quem = await prisma.user.findFirst({ where: { id: userId, accountId }, select: { role: true } });
      if (quem?.role !== 'ADMIN') return { erro: 'só administrador pode mudar as regras da IA — peça ao Fabio' };
      const acao = String(input?.acao || '').toUpperCase();
      const deps = await SETORES(accountId);
      const setorTxt = norm(input?.setor || '');
      const depId = !setorTxt ? undefined : /todo|geral|ambos/.test(setorTxt) ? null : deps.find((d) => norm(d.name).includes(setorTxt.slice(0, 6)) || (/habita/.test(setorTxt) && /habita/i.test(d.name)) || (/home|equity/.test(setorTxt) && /home/i.test(d.name)))?.id;
      if (setorTxt && depId === undefined) return { erro: `setor "${input?.setor}" não encontrado`, setores: deps.map((d) => d.name) };
      const nomeSetor = (id: string | null | undefined) => (id ? deps.find((d) => d.id === id)?.name : 'todos os setores');
      if (acao === 'CRIAR') {
        const titulo = String(input?.titulo || '').trim(), conteudo = String(input?.conteudo || '').trim();
        if (!titulo || !conteudo) return { erro: 'faltou título ou conteúdo' };
        return pendente({ accountId, userId, tipo: 'alterar_regra_ia', params: { acao, titulo, conteudo, departmentId: depId ?? null }, descricao: `Criar regra da IA (${nomeSetor(depId ?? null)}): "${titulo}"\n${conteudo}` }, p.fila);
      }
      const r = await prisma.knowledgeEntry.findFirst({ where: { id: String(input?.id || ''), accountId }, select: { id: true, title: true, content: true, departmentId: true, fixedKey: true } });
      if (!r) return { erro: 'regra não encontrada (use ver_regras_ia pra achar o id)' };
      // Regra FIXA (bloco inteiro do prompt, ~17 mil caracteres): o Jarvis só vê um pedaço dela — trocar o conteúdo inteiro apagaria o resto. Só troca de TRECHO ou acréscimo; nunca apagar.
      if ((r as any).fixedKey) {
        if (acao === 'APAGAR') return { erro: 'regra FIXA do prompt não pode ser apagada; dá pra trocar um trecho (trechoAntigo + trechoNovo) ou acrescentar (trechoNovo)' };
        const antigo = String(input?.trechoAntigo || ''), novoT = String(input?.trechoNovo || '').trim();
        if (!novoT) return { erro: 'regra FIXA: mande trechoNovo (e trechoAntigo copiado exato, se for trocar um trecho) — nunca o conteúdo inteiro' };
        let conteudo: string;
        if (antigo.trim()) {
          const n = r.content.split(antigo).length - 1;
          if (n !== 1) return { erro: n ? 'o trechoAntigo aparece mais de uma vez: pegue um trecho maior' : 'não achei o trechoAntigo no texto da regra: copie exatamente (use ver_regras_ia com um termo dele)' };
          conteudo = r.content.replace(antigo, novoT);
        } else conteudo = `${r.content.trimEnd()}\n- ${novoT.replace(/^-\s*/, '')}`;
        return pendente({ accountId, userId, tipo: 'alterar_regra_ia', params: { acao: 'EDITAR', id: r.id, titulo: r.title, conteudo, departmentId: r.departmentId }, descricao: `Mudar a REGRA FIXA "${r.title}":\n${antigo.trim() ? `ANTES: ${antigo.slice(0, 600)}\nDEPOIS: ${novoT}` : `ACRESCENTAR: ${novoT}`}` }, p.fila);
      }
      if (acao === 'APAGAR') return pendente({ accountId, userId, tipo: 'alterar_regra_ia', params: { acao, id: r.id }, descricao: `APAGAR a regra da IA "${r.title}" (${nomeSetor(r.departmentId)}):\n${r.content.slice(0, 600)}` }, p.fila);
      if (acao === 'EDITAR') {
        const conteudo = String(input?.conteudo || '').trim();
        if (!conteudo) return { erro: 'faltou o novo conteúdo' };
        const titulo = String(input?.titulo || '').trim() || r.title;
        const dep = depId === undefined ? r.departmentId : depId;
        return pendente({ accountId, userId, tipo: 'alterar_regra_ia', params: { acao, id: r.id, titulo, conteudo, departmentId: dep }, descricao: `Mudar a regra da IA "${r.title}" (${nomeSetor(dep)}).\nANTES: ${r.content.slice(0, 500)}\nDEPOIS: ${conteudo}` }, p.fila);
      }
      return { erro: 'acao: CRIAR, EDITAR ou APAGAR' };
    }
    // ── com confirmação ──
    case 'ver_formulario': {
      const l = await leadOf(accountId, input?.leadId);
      const cf = (l.customFields || {}) as Record<string, any>;
      const aba = norm(input?.aba || '');
      const defs = await prisma.fieldDefinition.findMany({ where: { accountId }, orderBy: [{ tab: 'asc' }, { order: 'asc' }], select: { tab: true, name: true, key: true, type: true, options: true } });
      return { cliente: l.name, campos: defs.filter((d) => !aba || norm(d.tab).includes(aba)).map((d) => ({ aba: d.tab, campo: d.name, chave: d.key, tipo: d.type, ...(d.options?.length ? { opcoes: d.options } : {}), valor: cf[d.key] ?? '' })) };
    }
    case 'preencher_formulario': {
      const l = await leadOf(accountId, input?.leadId);
      const cf = (l.customFields || {}) as Record<string, any>;
      const pedidos = input?.campos && typeof input.campos === 'object' ? Object.entries(input.campos as Record<string, unknown>) : [];
      if (!pedidos.length) return { erro: 'nenhum campo pra preencher' };
      const defs = await prisma.fieldDefinition.findMany({ where: { accountId }, select: { name: true, key: true, type: true, options: true } });
      const mudar: Record<string, string> = {}; const linhas: string[] = []; const erros: string[] = [];
      for (const [k, v] of pedidos) {
        const d = defs.find((x) => x.key === k) || defs.find((x) => norm(x.name) === norm(k)) || defs.find((x) => norm(x.name).includes(norm(k)) || norm(k).includes(norm(x.name)));
        if (!d) { erros.push(`campo "${k}" não existe no formulário`); continue; }
        let val = v === null || v === undefined ? '' : String(v).trim();
        if (val && d.options?.length) { const op = d.options.find((o) => norm(o) === norm(val)); if (!op) { erros.push(`"${d.name}" aceita só: ${d.options.join(', ')}`); continue; } val = op; }
        if (String(cf[d.key] ?? '') === val) continue;
        mudar[d.key] = val;
        linhas.push(`• ${d.name}: ${String(cf[d.key] ?? '').trim() || '(vazio)'} → ${val || '(apagar)'}`);
      }
      if (erros.length && !linhas.length) return { erro: erros.join('; ') };
      if (!linhas.length) return { ok: true, aviso: 'os campos já estão com esses valores' };
      return { ...pendente({ accountId, userId, tipo: 'preencher_formulario', params: { leadId: l.id, mudar }, descricao: `Preencher o formulário do ${l.name}:\n${linhas.join('\n')}` }, p.fila), ...(erros.length ? { naoEntraram: erros } : {}) };
    }
    case 'iniciar_supervisao': {
      const u = await prisma.user.findFirst({ where: { id: userId, accountId }, select: { role: true } });
      if (u?.role !== 'ADMIN') return { erro: 'a supervisão de sexta é só pra administrador' };
      callApi(p.token, 'POST', '/supervision/generate').catch((e) => console.warn('[Assistente] supervisão:', e?.message));
      p.nav.push({ path: '/supervisao', label: 'Supervisão de sexta' });
      return { ok: true, aviso: 'Gerando em segundo plano: os cards aparecem na tela da Supervisão conforme ficam prontos (botão Atualizar lista). Os que já existiam continuam.' };
    }
    case 'ver_supervisao': {
      const r = await callApi(p.token, 'GET', '/supervision');
      const itens = (r?.items || []).filter((i: any) => !input?.soPendentes || i.status === 'PENDING');
      return { semana: r?.weekKey, total: r?.items?.length || 0, pendentes: (r?.items || []).filter((i: any) => i.status === 'PENDING').length, itens: itens.slice(0, 40).map((i: any) => ({ itemId: i.id, leadId: i.leadId, cliente: i.leadName, etapa: i.etapa, banco: i.banco, status: i.status, resumo: i.resumo, situacao: i.situacao, pendencias: i.pendencias, mensagemSugerida: i.sugestao || '(não falar com o cliente agora)', acaoEquipe: i.acao, janelaAberta: i.janelaAberta })) };
    }
    case 'agir_supervisao': {
      const acao = String(input?.acao || '').toUpperCase();
      const it = await prisma.supervisionItem.findFirst({ where: { id: String(input?.itemId || ''), accountId }, select: { id: true, leadId: true, sugestao: true } });
      if (!it) return { erro: 'item da supervisão não encontrado (use ver_supervisao)' };
      const l = await leadOf(accountId, it.leadId);
      if (acao === 'PULAR' || acao === 'FEITO') { await callApi(p.token, 'POST', `/supervision/${it.id}/${acao === 'PULAR' ? 'skip' : 'done'}`); return { ok: true, feito: `${l.name}: ${acao === 'PULAR' ? 'pulado' : 'marcado como feito'}` }; }
      const texto = String(input?.texto || it.sugestao || '').trim();
      if (!texto) return { erro: 'sem mensagem pra enviar' };
      if (acao !== 'ENVIAR' && acao !== 'TEMPLATE') return { erro: 'acao: ENVIAR, TEMPLATE, PULAR ou FEITO' };
      const aberta = await janelaAberta(it.leadId);
      const modo = aberta ? 'send' : 'template';
      return pendente({ accountId, userId, tipo: 'agir_supervisao', params: { itemId: it.id, modo, texto }, descricao: aberta ? `Supervisão — mandar pro ${l.name}: "${texto}"` : `Supervisão — janela do ${l.name} fechada: mandar o template de atualização agora; a mensagem "${texto}" sai quando ele responder.` }, p.fila);
    }
    case 'docs_para_andamento': {
      const t0 = Date.now();
      const dias = Math.max(1, Math.min(Number(input?.dias) || 10, 60));
      const corte = new Date(Date.now() - dias * 86400_000);
      const funil = input?.funil ? `%${input.funil}%` : '%';
      // 1) anexos recebidos no período (só o necessário), 2) os cards abertos deles — sem ler a conversa nem o texto dos documentos
      const anexos = await prisma.$queryRaw<{ id: string; leadId: string; createdAt: Date }[]>`
        SELECT a.id, a."leadId", a."createdAt" FROM "MessageAttachment" a JOIN "Message" m ON m.id = a."messageId"
        WHERE a."createdAt" >= ${corte} AND m.direction = 'INBOUND' AND a."mimeType" NOT LIKE 'audio/%' AND a."mimeType" NOT LIKE 'video/%' AND a."mimeType" <> 'image/webp'`;
      const porLead = new Map<string, { ultimo: Date; n: number }>();
      for (const x of anexos) { const v = porLead.get(x.leadId); if (!v) porLead.set(x.leadId, { ultimo: x.createdAt, n: 1 }); else { v.n++; if (x.createdAt > v.ultimo) v.ultimo = x.createdAt; } }
      const leads = await prisma.lead.findMany({ where: { id: { in: [...porLead.keys()] }, accountId, status: 'OPEN', archived: false, isGroup: false, ...(input?.funil ? { pipeline: { name: { contains: String(input.funil), mode: 'insensitive' } } } : {}) }, select: { id: true, name: true, customFields: true, stage: { select: { name: true } }, pipeline: { select: { name: true } } }, take: 80 });
      void funil;
      const equipe = await prisma.message.groupBy({ by: ['leadId'], where: { leadId: { in: leads.map((l) => l.id) }, direction: 'OUTBOUND', sentByUserId: { not: null } }, _max: { createdAt: true } });
      const ultEquipe = new Map(equipe.map((e) => [e.leadId, e._max.createdAt]));
      const datas = new Map((await prisma.messageAttachment.findMany({ where: { leadId: { in: leads.map((l) => l.id) } }, select: { id: true, createdAt: true } })).map((x) => [x.id, x.createdAt.getTime()]));
      const out = leads.map((l) => {
        const cf = (l.customFields || {}) as Record<string, any>;
        const rev = Object.entries((cf._docReview || {}) as Record<string, any>).filter(([, r]) => r && r.resultado !== 'NAO_DOCUMENTO');
        const ultimo = new Map<string, any>(); // a leitura mais recente de cada documento (tipo + titular + lado)
        for (const [id, r] of rev.sort((x, y) => (datas.get(x[0]) || 0) - (datas.get(y[0]) || 0))) ultimo.set(`${norm(r.tipo)}|${norm(r.titular)}|${r.lado || ''}`, r);
        const vals = [...ultimo.values()];
        const problemas = vals.filter((r) => r.resultado === 'PROBLEMA').map((r) => `${r.tipo}${r.titular ? ` (${r.titular})` : ''}: ${(r.problemas || []).join('; ')}`.slice(0, 160));
        const duvidas = vals.filter((r) => r.resultado === 'DUVIDA').map((r) => String(r.tipo));
        const falta = String(cf._docsFaltando || '').trim();
        const situacao = !vals.length ? 'NAO_CONFERIDO' : duvidas.length ? 'DUVIDA_COM_A_EQUIPE' : problemas.length ? 'COM_PROBLEMA' : falta ? 'FALTA_DOCUMENTO' : 'PRONTO';
        const d = porLead.get(l.id)!;
        const eq = ultEquipe.get(l.id);
        return { leadId: l.id, nome: l.name, funil: l.pipeline?.name, etapa: l.stage?.name, situacao, ultimoDocumento: quando(d.ultimo), arquivosNoPeriodo: d.n, conferidosOk: vals.filter((r) => r.resultado === 'OK').map((r) => r.tipo).slice(0, 12),
          equipeFalouDepois: !!(eq && eq > d.ultimo), ...(problemas.length ? { problemas } : {}), ...(falta ? { falta: falta.slice(0, 200) } : {}), ...(duvidas.length ? { duvidas } : {}), _t: d.ultimo.getTime() };
      });
      const ordem: Record<string, number> = { PRONTO: 0, DUVIDA_COM_A_EQUIPE: 1, NAO_CONFERIDO: 2, COM_PROBLEMA: 3, FALTA_DOCUMENTO: 4 };
      out.sort((a, b) => ordem[a.situacao] - ordem[b.situacao] || a._t - b._t);
      console.log(`[Assistente] docs_para_andamento ${out.length} clientes em ${Date.now() - t0} ms`);
      return { total: out.length, clientes: out.slice(0, 30).map(({ _t, ...r }) => r) };
    }
    case 'documentos_do_cliente': {
      const l = await leadOf(accountId, input?.leadId);
      const cf = (l.customFields || {}) as Record<string, any>;
      const rev = (cf._docReview || {}) as Record<string, any>;
      const atts = await prisma.messageAttachment.findMany({ where: { leadId: l.id, message: { direction: 'INBOUND' }, NOT: [{ mimeType: { startsWith: 'audio/' } }, { mimeType: { startsWith: 'video/' } }] }, orderBy: { createdAt: 'asc' }, select: { id: true, fileName: true, createdAt: true } });
      const { aiDocsContext } = require('./doc-review.service') as typeof import('./doc-review.service');
      return {
        cliente: l.name, etapa: l.stage?.name, resumo: (await aiDocsContext(l.id).catch(() => '')) || 'nenhum documento conferido ainda',
        arquivos: atts.slice(-40).map((a) => { const r = rev[a.id]; return { arquivo: a.fileName, chegou: quando(a.createdAt), ...(r ? { tipo: r.tipo, titular: r.titular, resultado: r.resultado, problemas: r.problemas?.length ? r.problemas : undefined, emissao: r.emissao || undefined, lado: r.lado || undefined, dono: r.dono, donoSituacao: r.donoSituacao, matricula: r.matricula, cartorio: r.cartorio, gravame: r.gravame || undefined, ressalva: r.ressalva, outros: r.outros, observacao: r.observacao || undefined } : { resultado: 'NAO_LIDO' }) }; }),
      };
    }
    case 'conferir_documentos': {
      const l = await leadOf(accountId, input?.leadId);
      const { reviewReceivedDocs } = require('./doc-review.service') as typeof import('./doc-review.service');
      const r = await reviewReceivedDocs(accountId, l.id);
      if (!r) return { ok: true, aviso: 'esse cliente não mandou documento' };
      return { ok: true, cliente: l.name, lidosAgora: r.novas.map((n) => `${n.arquivo}: ${n.r.tipo} — ${n.r.resultado}`), ok_: r.ok, problemas: r.problemas, duvidas: r.duvidas.map((d) => `${d.doc}: ${d.pergunta}`), donoPendente: r.donoPendente.map((d) => `${d.doc}: dono ${d.dono}`) };
    }
    case 'mostrar_documento': {
      const l = await leadOf(accountId, input?.leadId);
      const lista = await arquivosDoCliente(accountId, l);
      const att = acharArquivo(lista, input?.arquivo || '');
      if (!att) return { erro: `não achei "${input?.arquivo}" entre os arquivos do cliente (conversa e pasta do Drive)`, arquivos: lista.slice(0, 40).map((a) => `${a.fileName}${a.tipo ? ` (${a.tipo})` : ''}${a.source === 'drive' ? ' [Drive]' : ''}`) };
      p.docs?.push({ type: 'document', leadId: l.id, source: att.source, ref: att.ref, fileName: att.fileName, mimeType: att.mimeType });
      return { ok: true, mostrando: att.fileName, onde: att.source === 'drive' ? 'pasta do Drive' : 'conversa', obs: 'O documento aparece no balão. Diga só o nome dele em 1 frase.' };
    }
    case 'ler_documento': {
      const l = await leadOf(accountId, input?.leadId);
      const lista = await arquivosDoCliente(accountId, l, input?.nomePasta);
      const att = acharArquivo(lista, input?.arquivo || '');
      if (!att) return { erro: `não achei "${input?.arquivo}" entre os arquivos do cliente (conversa e pasta do Drive)`, arquivos: lista.slice(0, 40).map((a) => `${a.fileName}${a.tipo ? ` (${a.tipo})` : ''}${a.source === 'drive' ? ' [Drive]' : ''}`) };
      let buffer: Buffer, mime: string;
      try { ({ buffer, mimeType: mime } = await baixarArquivo(accountId, att)); } catch (e: any) { return { erro: e?.message || 'não consegui abrir o arquivo' }; }
      if (buffer.length > 50_000_000) return { erro: 'arquivo grande demais pra ler aqui (mais de 50 MB)' };
      p.docs?.push({ type: 'document', leadId: l.id, source: att.source, ref: att.ref, fileName: att.fileName, mimeType: mime }); // espelha no balão (Fabio 29/10)
      const pergunta = String(input?.pergunta || 'O que é este documento e o que ele mostra de importante?');
      try {
        const partes = await partesParaLer(buffer, mime);
        const respostas: string[] = [];
        for (const [i, pt] of partes.entries()) {
          const r = await perguntarAoDocumento(pt.buffer, pt.mimeType, `Cliente: ${l.name}. Arquivo: ${att.fileName}${partes.length > 1 ? ` (parte ${i + 1} de ${partes.length}: ${pt.rotulo})` : ''}.\nPergunta: ${pergunta}`);
          respostas.push(partes.length > 1 ? `[${pt.rotulo}] ${r}` : r);
        }
        return { arquivo: att.fileName, ...(partes.length > 1 ? { lidoEmPartes: partes.length } : {}), resposta: respostas.join('\n\n') || '(sem resposta)' };
      } catch (e: any) { return { erro: e?.message || 'não consegui ler o documento agora' }; }
    }
    case 'ligar_para_cliente': {
      const l = await leadOf(accountId, input?.leadId);
      const st = await callApi(p.token, 'GET', `/calls/permission-state?leadId=${l.id}`);
      if (!st?.permitted) return st?.canRequest === false
        ? { erro: `o ${l.name} ainda não autorizou ligação e o pedido de permissão já foi enviado — aguardando ele tocar em "Permitir"` }
        : { erro: `o ${l.name} ainda não autorizou ligação pelo WhatsApp`, podePedirPermissao: true };
      const tel = String(st.phone || '').replace(/^55(\d{2})(\d{4,5})(\d{4})$/, '($1) $2-$3');
      return pendente({ accountId, userId, tipo: 'ligar', params: { leadId: l.id, leadName: l.name }, descricao: `Ligar agora pro ${l.name}${tel ? ` — ${tel}` : ''} pelo WhatsApp. Você fala; eu só disco (uso o seu microfone e abro a conversa dele).` }, p.fila);
    }
    case 'pedir_permissao_ligacao': {
      const l = await leadOf(accountId, input?.leadId);
      const st = await callApi(p.token, 'GET', `/calls/permission-state?leadId=${l.id}`);
      if (st?.permitted) return { ok: true, aviso: `o ${l.name} já autorizou ligação — dá pra ligar (ligar_para_cliente)` };
      if (st?.canRequest === false) return { erro: 'o pedido de permissão já foi enviado recentemente — aguardando o cliente (limite da Meta: 1/dia, 2/semana)' };
      return pendente({ accountId, userId, tipo: 'pedir_permissao_ligacao', params: { leadId: l.id }, descricao: `Mandar pro ${l.name} o pedido de permissão de ligação do WhatsApp (ele recebe o botão "Permitir").` }, p.fila);
    }
    case 'gravar_audio': {
      const l = await leadOf(accountId, input?.leadId);
      if (!(await janelaAberta(l.id))) return { erro: `a janela de 24 h do ${l.name} está fechada: o WhatsApp não deixa mandar áudio agora. Dá pra mandar uma mensagem (vai o template de atualização e a mensagem sai quando ele responder) e mandar o áudio depois.` };
      p.audio?.push({ leadId: l.id, leadName: l.name });
      return { ok: true, aviso: `Gravador aberto no balão pro ${l.name}: a pessoa grava, ouve e clica em Enviar. Diga isso em 1 frase.` };
    }
    case 'enviar_arquivo': {
      const l = await leadOf(accountId, input?.leadId);
      const ids = idsDoChat(input?.arquivoIds);
      if (!ids.length) return { erro: 'nenhum arquivo: peça pra pessoa anexar no chat ou use abrir_link na pasta do Drive' };
      const arqs = ids.map((id) => uploadDoChat(accountId, userId, id));
      if (!(await janelaAberta(l.id))) return { erro: `a janela de 24 h do ${l.name} está fechada: o WhatsApp não deixa mandar arquivo agora. Dá pra mandar uma mensagem (vai o template) e o arquivo quando ele responder.` };
      const legenda = String(input?.legenda || '').trim().slice(0, 1000);
      return pendente({ accountId, userId, tipo: 'enviar_arquivo', params: { leadId: l.id, leadName: l.name, ids, legenda }, descricao: `Mandar pro ${l.name} pelo WhatsApp: ${arqs.map((x) => `${x.nome} (${tamanhoLegivel(x.buffer.length)})`).join(', ')}.${legenda ? `\nLegenda: "${legenda}"` : ''}\nATENÇÃO: Vai pro cliente.` }, p.fila);
    }
    case 'enviar_mensagem': {
      const l = await leadOf(accountId, input?.leadId);
      const texto = String(input?.texto || '').trim();
      if (!texto) return { erro: 'mensagem vazia' };
      const aberta = await janelaAberta(l.id);
      return pendente({ accountId, userId, tipo: 'enviar_mensagem', params: { leadId: l.id, texto, aberta }, descricao: aberta ? `Mandar pro ${l.name} pelo WhatsApp: "${texto}"` : `A janela de 24 h do ${l.name} está fechada: mandar o template de atualização do processo agora, e a mensagem "${texto}" sai quando ele responder.` }, p.fila);
    }
    case 'mover_card': {
      const l = await leadOf(accountId, input?.leadId);
      const etapa = norm(input?.etapa), funil = norm(input?.funil || '');
      const stages = await prisma.stage.findMany({ where: { pipeline: { accountId } }, select: { id: true, name: true, pipeline: { select: { id: true, name: true } } } });
      let c = stages.filter((s) => norm(s.name) === etapa); if (!c.length) c = stages.filter((s) => norm(s.name).includes(etapa));
      if (funil) c = c.filter((s) => norm(s.pipeline.name).includes(funil));
      // Sem funil dito pela pessoa, o card FICA no funil em que está (Fabio 29/10): só procura a etapa nele; se não existir lá, avisa em vez de mandar pra outro funil.
      if (!funil && l.pipeline?.id) {
        const mesmoFunil = c.filter((s) => s.pipeline.id === l.pipeline?.id);
        if (!mesmoFunil.length && c.length) {
          const doFunil = stages.filter((s) => s.pipeline.id === l.pipeline?.id).map((s) => s.name);
          return { erro: `o funil "${l.pipeline.name}" não tem a etapa "${input?.etapa}" (ela existe em outro funil e eu não troco de funil sem você pedir)`, etapasDoFunil: doFunil };
        }
        c = mesmoFunil;
      }
      if (!c.length) return { erro: `não achei a etapa "${input?.etapa}"${funil ? ` no funil "${input?.funil}"` : ''}` };
      if (c.length > 1) return { erro: 'mais de uma etapa com esse nome — diga o funil', opcoes: c.slice(0, 8).map((s) => `${s.pipeline.name} → ${s.name}`) };
      return pendente({ accountId, userId, tipo: 'mover_card', params: { leadId: l.id, stageId: c[0].id }, descricao: `Mover o ${l.name} de "${l.pipeline?.name} → ${l.stage?.name}" para "${c[0].pipeline.name} → ${c[0].name}".` }, p.fila);
    }
    case 'marcar_status': {
      const l = await leadOf(accountId, input?.leadId);
      const st = String(input?.status || '').toUpperCase(), motivo = String(input?.motivo || '').trim();
      if ((st === 'PERDIDO' || st === 'REPROVADO') && !motivo) return { erro: 'preciso do motivo pra marcar como perdido/reprovado' };
      const body = st === 'GANHO' ? { status: 'WON' } : st === 'REABRIR' ? { status: 'OPEN' } : st === 'REPROVADO' ? { status: 'LOST', lostReason: motivo, rejected: true } : st === 'PERDIDO' ? { status: 'LOST', lostReason: motivo } : null;
      if (!body) return { erro: 'status: GANHO, PERDIDO, REPROVADO ou REABRIR' };
      const efeito = st === 'GANHO' ? ' (vai pro funil Concluído e a pasta vai pra CONCLUÍDOS)' : st === 'REABRIR' ? ' (a pasta volta pra LEADS ATIVOS se estiver em LEADS FRIOS)' : ' (vai pro funil Perdidos e a pasta vai pra LEADS FRIOS)';
      return pendente({ accountId, userId, tipo: 'marcar_status', params: { leadId: l.id, body }, descricao: `Marcar o ${l.name} como ${st}${motivo ? ` — motivo: ${motivo}` : ''}${efeito}.` }, p.fila);
    }
    case 'registrar_proposta': {
      const l = await leadOf(accountId, input?.leadId);
      if (/habita/i.test(l.pipeline?.department?.name || '')) return { erro: 'por enquanto a proposta registrada pelo assistente é só de Home Equity' };
      const m = montarPropostaManual(input?.dados && typeof input.dados === 'object' ? input.dados : {});
      if (m.faltam.length) return { faltam: m.faltam, instrucao: 'Pergunte à pessoa SÓ o que falta (não invente valor) e chame de novo com tudo.' };
      return { ...pendente({ accountId, userId, tipo: 'registrar_proposta', params: { leadId: l.id, texto: m.texto }, descricao: `Registrar a proposta do ${l.name} (ele não preencheu o formulário) e preencher o card com ela. A extensão do Inter passa a usar este texto:\n\n${m.texto}` }, p.fila), ...(m.avisos.length ? { avisos: m.avisos } : {}) };
    }
    case 'rodar_analise': {
      const l = await leadOf(accountId, input?.leadId);
      const banks = bancosValidos(input?.bancos);
      if (!banks.length) return { erro: 'bancos: INTER, CREDITAS ou CREDIMORAR (Santander)' };
      // Sem a proposta, a extensão falha ("não achei a proposta preenchida na conversa") — Fabio 30/10: cliente só com o documento no Drive.
      const naConversa = (await prisma.message.count({ where: { leadId: l.id, direction: 'INBOUND', OR: PROPOSTA_MARCAS.map((m) => ({ content: { contains: m } })) } })) > 0;
      if (!naConversa) {
        if (!((l.customFields || {}) as any)._propostaManual?.texto) return { erro: `o ${l.name} não tem proposta preenchida na conversa — a extensão do banco não roda sem ela`, instrucao: 'Monte a proposta com registrar_proposta: leia os documentos (ler_documento) e pergunte à pessoa o que faltar; depois rode.' };
        const semSuporte = banks.filter((b) => b !== 'INTER');
        if (semSuporte.length) return { erro: `a proposta registrada pelo assistente por enquanto só vale pro Inter — ${semSuporte.map((b) => NOME_BANCO[b]).join(' e ')} precisa${semSuporte.length > 1 ? 'm' : ''} da proposta preenchida na conversa`, podeRodar: ['INTER'] };
      }
      return pendente({ accountId, userId, tipo: 'rodar_analise', params: { leadId: l.id, banks }, descricao: `Rodar a análise de crédito do ${l.name} no ${banks.map((b) => NOME_BANCO[b]).join(', ')} (cria proposta nova no portal do banco).` }, p.fila);
    }
    case 'solicitar_vistoria': {
      const l = await leadOf(accountId, input?.leadId);
      const prev = await callApi(p.token, 'GET', `/vistorias/preview?leadId=${l.id}`);
      if (!prev?.to) return { erro: 'não achei o e-mail do consultor do Inter pra esse cliente (o e-mail de engajamento ainda não chegou?)', avisos: prev?.avisos };
      const anexos = (prev.anexos || []).filter((a: any) => a.checked);
      if (!anexos.length) return { erro: 'não há documento do imóvel marcado pra anexar (o pedido vai sempre com anexo)', avisos: prev.avisos };
      return pendente({ accountId, userId, tipo: 'solicitar_vistoria', params: { leadId: l.id, prev: { to: prev.to, cc: prev.cc, subject: prev.subject, body: prev.body, replyToId: prev.replyToId, ids: anexos.map((a: any) => a.id) } }, descricao: `${prev.jaSolicitadaEm ? `ATENÇÃO: a vistoria já foi pedida em ${quando(new Date(prev.jaSolicitadaEm))}. ` : ''}Responder o e-mail do Inter (${prev.to}) pedindo a vistoria do ${l.name}, com ${anexos.length} anexo(s): ${anexos.map((a: any) => a.name).join('; ')}.` }, p.fila);
    }
    case 'ver_extensoes': {
      const live = (await callApi(p.token, 'GET', '/credit-analysis/live')) as any[];
      const fh = await prisma.creditAnalysis.groupBy({ by: ['bank', 'status'], where: { accountId, bank: { in: ['CREDIMORAR_FH', 'INTER_FH', 'ITAU_FH'] }, status: { in: ['REQUESTED', 'RUNNING'] } }, _count: true }).catch(() => [] as any[]);
      const cert = await prisma.certidaoRequest.groupBy({ by: ['status'], where: { accountId, status: { in: ['REQUESTED', 'IN_PROGRESS', 'AWAITING_PAYMENT'] } }, _count: true }).catch(() => [] as any[]);
      const certUlt = await prisma.certidaoRequest.findFirst({ where: { accountId }, orderBy: { updatedAt: 'desc' }, select: { updatedAt: true, status: true, detail: true } });
      return {
        bancos: (live || []).map((b: any) => ({ banco: b.bank, ligada: b.online, ultimoSinal: b.lastSeenAt, precisaLogin: b.loginNeeded, foraDoHorario: b.foraDoHorario, rodandoAgora: (b.running || []).map((r: any) => `${r.leadName} (${r.kind}) — ${r.step || ''}`), naFila: (b.queue || []).length })),
        financiamento: fh.map((x: any) => `${x.bank === 'INTER_FH' ? 'Inter (nosso portal)' : x.bank === 'ITAU_FH' ? 'Itaú (portal Itaú Imóveis)' : 'Credimorar'}: ${x._count} ${x.status === 'RUNNING' ? 'rodando' : 'na fila'}`),
        certidaoOnr: { pedidos: cert.map((x: any) => `${x._count} ${x.status === 'AWAITING_PAYMENT' ? 'aguardando pagamento/emissão' : x.status === 'IN_PROGRESS' ? 'em andamento' : 'na fila'}`), ultimaAtividade: certUlt ? `${certUlt.updatedAt.toISOString()} — ${String(certUlt.detail || certUlt.status).slice(0, 120)}` : null },
        obs: 'O Financiamento do Inter roda pela extensão do Inter; o do Itaú pela extensão do Itaú Imóveis; o do Credimorar (Bradesco e Santander) pela extensão do Credimorar. Extensão sem sinal há mais de 3 min = Chrome fechado, computador dormindo ou extensão desligada.',
      };
    }
    case 'rodar_financiamento': {
      const l = await leadOf(accountId, input?.leadId);
      const pedidos: string[] = (Array.isArray(input?.bancos) ? input.bancos : []).map((b: unknown) => String(b).toUpperCase());
      // Banco que não é destas extensões (Fabio 04/12: "CAIXA" deixava a lista vazia e a rota rodava os TRÊS): recusa, nunca troca por outro.
      const fora = pedidos.filter((b) => !/CREDIMORAR|BRADESCO|SANTANDER|INTER|ITAU|ITAÚ/.test(b));
      if (fora.length) return { erro: `${fora.join(', ')} não roda por aqui`, instrucao: 'CAIXA → use rodar_caixa. BRB é feito à mão pela equipe. Não troque por outro banco sem a pessoa pedir.' };
      // Itaú tem extensão própria desde 03/11 (portal Itaú Imóveis): "Itaú" pedido vai pra ITAU_FH, não mais pro Credimorar (que fica com Bradesco e Santander).
      const banks = [...(pedidos.length === 0 || pedidos.some((b: string) => /CREDIMORAR|BRADESCO|SANTANDER/.test(b)) ? ['CREDIMORAR_FH'] : []), ...(pedidos.length === 0 || pedidos.some((b: string) => /INTER/.test(b)) ? ['INTER_FH'] : []), ...(pedidos.length === 0 || pedidos.some((b: string) => /ITAU|ITAÚ/.test(b)) ? ['ITAU_FH'] : [])];
      const quais = banks.map((b) => (b === 'INTER_FH' ? 'Inter (nosso portal)' : b === 'ITAU_FH' ? 'Itaú (portal Itaú Imóveis)' : 'Credimorar (Bradesco e Santander)')).join(' e ');
      const cf = (l.customFields || {}) as Record<string, any>;
      const valores: Record<string, number> = {};
      for (const [k, v] of [['valor_imovel', input?.valorImovel], ['valor_credito', input?.valorFinanciado], ['renda_1', input?.renda1], ['renda_2', input?.renda2], ['prazo', input?.prazoMeses]] as const) { const n = Number(v); if (Number.isFinite(n) && n > 0) valores[k] = n; }
      if (valores.prazo && (valores.prazo < 60 || valores.prazo > 420)) return { erro: 'o prazo vai de 60 a 420 meses' };
      const tem = (k: string) => !!valores[k] || !!String(cf[k] ?? '').trim();
      const faltam = ([['valor_imovel', 'valor do imóvel'], ['valor_credito', 'valor a financiar'], ['renda_1', 'renda bruta mensal'], ['cpf_1', 'CPF'], ['nascimento_1', 'data de nascimento']] as const).filter(([k]) => !tem(k)).map(([, nome]) => nome);
      if (faltam.length) return { faltam, instrucao: 'Pergunte numa mensagem só o que falta (antes, se der, leia nos documentos do card: documentos_do_cliente/ler_documento). Valores e renda: chame rodar_financiamento de novo com eles. CPF/nascimento: grave com preencher_formulario. Nunca invente.' };
      const mostra = (k: string) => (valores[k] ? valores[k].toLocaleString('pt-BR') : String(cf[k] ?? '').trim() || '—');
      return pendente({ accountId, userId, tipo: 'rodar_financiamento', params: { leadId: l.id, banks, valores }, descricao: `Rodar o Financiamento do ${l.name} no ${quais} — cria proposta nova.\nImóvel ${mostra('valor_imovel')} · financiar ${mostra('valor_credito')} · renda ${mostra('renda_1')}${tem('renda_2') ? ` + ${mostra('renda_2')}` : ''}${valores.prazo ? ` · ${valores.prazo} meses` : ''}.${Object.keys(valores).length ? ' Os valores informados são gravados no card.' : ''}` }, p.fila);
    }
    case 'rodar_caixa': {
      const l = await leadOf(accountId, input?.leadId);
      const e = (await callApi(p.token, 'GET', `/caixa-cadastro/${l.id}/card`)) as any;
      const ps: any[] = Array.isArray(e?.participantes) ? e.participantes : [];
      const av = e?.analise?.avaliacao;
      // Mesma ordem dos botões do card (Fabio 17/11): consulta → cadastro → análise.
      const consultou = !!e?.pedido || ps.some((x) => x.consultado || !!x.cadastro);
      const cadastrou = ps.some((x) => !!x.cadastro) || !!av;
      const andamento = { consulta: e?.pedido?.resultado || (consultou ? 'feita' : 'não pedida'), participantes: ps.map((x) => ({ nome: x.nome, consulta: x.consulta, cadastro: x.cadastro?.status || null })), analise: av?.status || null, resultado: e?.analise?.resultado || null };
      const passo = String(input?.passo || (!consultou ? 'consulta' : !cadastrou ? 'cadastro' : 'analise'));
      if (passo === 'ver') return { caixa: andamento };
      if (e?.fechado) return { erro: e.fechado };
      if (passo === 'consulta') {
        if (!e?.podeConsultar) return { naoPrecisa: 'a consulta da CAIXA deste card já foi pedida', caixa: andamento };
        return pendente({ accountId, userId, tipo: 'rodar_caixa', params: { leadId: l.id, passo, corpo: {} }, descricao: `Consultar o nome do ${l.name} na CAIXA (1º passo; depois vêm o cadastro e a análise). Sem restrição, o CRM avisa o cliente e pergunta do Habite-se; com restrição, orienta Serasa/SCPC.` }, p.fila);
      }
      if (!consultou) return { primeiro: 'consulta', instrucao: 'Antes vem a consulta do nome: chame rodar_caixa com passo "consulta".', caixa: andamento };
      if (passo === 'cadastro') {
        if (e?.cadastro?.trava) return { erro: e.cadastro.trava.msg, caixa: andamento };
        return pendente({ accountId, userId, tipo: 'rodar_caixa', params: { leadId: l.id, passo, corpo: { analise: false, enviar: true } }, descricao: `Fazer o cadastro do ${l.name} na CAIXA (2º passo).${e?.temFicha ? '' : ' Sem ficha de cadastro: o CRM lê os documentos primeiro e manda pra fila sozinho.'} A análise de crédito NÃO roda junto.` }, p.fila);
      }
      if (!cadastrou) return { primeiro: 'cadastro', instrucao: 'Antes vem o cadastro: chame rodar_caixa com passo "cadastro".', caixa: andamento };
      const an = e?.analise || {};
      if (an.trava && an.trava.tipo !== 'cadastro') return { erro: an.trava.msg, caixa: andamento };
      if (an.denovo && input?.denovo !== true) return { jaRodou: an.denovo, caixa: andamento, instrucao: 'A análise já rodou: diga o resultado e pergunte se roda de novo (denovo true só se a pessoa pedir).' };
      if (an.precisaConferir && input?.conferido !== true) return { falta: 'conferência do cadastro', instrucao: 'Pergunte se a pessoa já conferiu o cadastro no Caixa Aqui; só com o sim chame de novo com conferido true.' };
      const enviar = input?.enviar !== false;
      const corpo = { enviar, conferido: input?.conferido === true, ...(an.denovo ? { denovo: true } : {}), ...(input?.price === true ? { price: true } : {}) };
      return pendente({ accountId, userId, tipo: 'rodar_caixa', params: { leadId: l.id, passo: 'analise', corpo }, descricao: `Análise de crédito do ${l.name} na CAIXA (Avaliação de Risco${an.denovo ? ', DE NOVO' : ''}) — ${an.produto || ''}.\nImóvel ${an.valorImovel || '—'} · crédito ${an.valorCredito || '—'}${an.tomador ? ` · tomador ${an.tomador}` : ''}${an.incluir?.length ? ` · junto: ${an.incluir.join(', ')}` : ''}${input?.price === true ? ' · PRICE' : ''}.\n${enviar ? 'A extensão preenche e ENVIA à CAIXA.' : 'A extensão preenche e para antes de enviar.'}${an.aviso ? `\nATENÇÃO: ${an.aviso}` : ''}\nO Confirmar é a sua autorização pra este cliente.` }, p.fila);
    }
    case 'conferir_financiamento': {
      const l = await leadOf(accountId, input?.leadId);
      await callApi(p.token, 'POST', '/credit-analysis/fh-request', { leadId: l.id, kind: 'CHECK' });
      return { ok: true, obs: `Pedi pras extensões lerem a situação do Financiamento do ${l.name} (Credimorar, Inter e Itaú). O resultado entra no card em alguns minutos.` };
    }
    case 'marcar_pix_pago': {
      const l = await leadOf(accountId, input?.leadId);
      const r = await prisma.certidaoRequest.findFirst({ where: { leadId: l.id, accountId, status: 'AWAITING_PAYMENT', paidAt: null }, orderBy: { createdAt: 'desc' }, select: { id: true, protocolo: true, valorCents: true } });
      if (!r) return { naoDa: `o ${l.name} não tem certidão aguardando pagamento` };
      return pendente({ accountId, userId, tipo: 'marcar_pix_pago', params: { id: r.id }, descricao: `Marcar como PAGO o PIX da certidão do ${l.name}${r.protocolo ? ` (protocolo ${r.protocolo})` : ''}${r.valorCents ? `, R$ ${(r.valorCents / 100).toFixed(2).replace('.', ',')}` : ''} — a extensão do ONR passa a buscar a certidão emitida e guardar no Drive.` }, p.fila);
    }
    case 'buscar_certidao': {
      const l = await leadOf(accountId, input?.leadId);
      const r = await prisma.certidaoRequest.findFirst({ where: { leadId: l.id, accountId, status: { in: ['AWAITING_PAYMENT', 'REQUESTED', 'IN_PROGRESS'] }, protocolo: { not: null } }, orderBy: { createdAt: 'desc' }, select: { id: true, protocolo: true, paidAt: true } });
      if (!r) return { naoDa: `o ${l.name} não tem pedido de certidão feito no portal esperando emissão (veja com ver_certidao)` };
      const out = await callApi(p.token, 'POST', `/certidoes/${r.id}/collect-now`, {});
      return { ok: true, protocolo: r.protocolo, fora_do_horario: !!(out as any)?.queuedUntilMorning, obs: `A extensão vai ao portal agora (protocolo ${r.protocolo}); se a certidão já saiu, ela baixa e guarda na pasta IMOVEL do Drive e anota no card. Se ainda não saiu, o pedido segue aguardando.${r.paidAt ? '' : ' O PIX não está marcado como pago no CRM.'}` };
    }
    case 'enviar_onus_pos_registro': {
      const l = await leadOf(accountId, input?.leadId);
      return pendente({ accountId, userId, tipo: 'enviar_onus_pos_registro', params: { leadId: l.id }, descricao: `Enviar ao consultor do Inter (respondendo a conversa do processo) a certidão de ônus pós-registro do ${l.name}, pra pagamento ao vendedor.` }, p.fila);
    }
    case 'vincular_emails_banco': {
      const eu = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
      if (eu?.role !== 'ADMIN') return { naoPode: 'só administrador vincula e-mails de outras caixas' };
      const l = await leadOf(accountId, input?.leadId);
      const cf = (l.customFields || {}) as Record<string, any>;
      const nome = String(cf.participante_1 || l.name || '').split('/')[0].trim();
      const cpf = String(cf.cpf_1 || '').replace(/\D/g, '');
      const termos = [nome, cpf.length === 11 ? `${cpf.slice(0, 3)}.${cpf.slice(3, 6)}.${cpf.slice(6, 9)}-${cpf.slice(9)}` : '', cpf, String(cf.num_proposta || ''), ...((Array.isArray(input?.termos) ? input.termos : []) as string[])].map((t) => String(t || '').trim()).filter((t) => t.length >= 6);
      if (!termos.length) return { erro: 'sem nome/CPF/proposta pra procurar' };
      const BANCO = ['inter.co', 'bancointer.com.br', 'creditas.com', 'credimorar', 'santander.com.br', 'bradesco', 'itau', 'caixa.gov.br'];
      const achados = await prisma.emailMessage.findMany({
        where: {
          emailAccount: { accountId },
          AND: [
            { OR: termos.flatMap((t) => [{ subject: { contains: t, mode: 'insensitive' as const } }, { textBody: { contains: t, mode: 'insensitive' as const } }, { htmlBody: { contains: t, mode: 'insensitive' as const } }]) },
            { OR: BANCO.flatMap((d) => [{ fromAddress: { contains: d, mode: 'insensitive' as const } }, { folder: 'SENT', toList: { string_contains: d } } as any]) },
          ],
        },
        orderBy: { date: 'asc' }, take: 60,
        select: { id: true, leadId: true, subject: true, fromAddress: true, folder: true, date: true, emailAccount: true },
      });
      const { linkEmailToLead } = require('./email-inbox.service') as typeof import('./email-inbox.service');
      const ligados: string[] = [];
      for (const m of achados) {
        if (m.leadId === l.id) continue;
        if (m.leadId && m.leadId !== l.id) continue; // já é de outro card: não mexe
        try { await linkEmailToLead(m.emailAccount as any, m.id, l.id, (p as any).io || ({ to: () => ({ emit: () => {} }) } as any)); ligados.push(`${m.date.toISOString().slice(0, 10)} ${m.fromAddress} — ${String(m.subject || '').slice(0, 80)} (caixa ${m.emailAccount.address})`); } catch { /* segue */ }
      }
      return { procurei: termos, encontrados: achados.length, ligadosAgora: ligados, jaEramDoCard: achados.filter((m) => m.leadId === l.id).length };
    }
    case 'renomear_onus_pos_registro': { const l = await leadOf(accountId, input?.leadId); return (require('./onus-pos-registro.service') as typeof import('./onus-pos-registro.service')).renomearOnusPosRegistro(accountId, l.id); }
    case 'ler_minuta': { const l = await leadOf(accountId, input?.leadId); const r = await (require('./minuta.service') as typeof import('./minuta.service')).lerMinutaDoCard(accountId, l.id, null, input?.releitura === true); return { ok: true, ...r, obs: 'O que mudou no card está na anotação nova ("Minuta…"). Leia com ver_cliente se precisar contar.' }; }
    case 'escolher_voz': p.ui?.push('escolherVoz'); return { ok: true, instrucao: 'A lista de vozes abriu no balão: diga em 1 frase que é só tocar no ▶ pra ouvir e em Escolher.' };
    case 'consultar_cartorio': return (require('./ri-cartorios.service') as typeof import('./ri-cartorios.service')).consultarCartorios(String(input?.uf || ''), input?.cidade ? String(input.cidade) : undefined);
    case 'ver_certidao': {
      const l = await leadOf(accountId, input?.leadId);
      const rs = await prisma.certidaoRequest.findMany({ where: { leadId: l.id, accountId }, orderBy: { createdAt: 'desc' }, take: 5, select: { id: true, status: true, matricula: true, pedidoPor: true, cidade: true, uf: true, protocolo: true, valorCents: true, pixCode: true, pixExpiresAt: true, pixSentAt: true, paidAt: true, detail: true, createdAt: true, sendPix: true } });
      if (!rs.length) return { pedidos: [], obs: `o ${l.name} não tem pedido de certidão` };
      const pix = rs.find((r) => r.pixCode && r.pixCode !== 'ADOTADO' && !r.paidAt && ['REQUESTED', 'IN_PROGRESS', 'AWAITING_PAYMENT'].includes(r.status));
      if (pix) p.copiar?.push({ label: `PIX da certidão do ${l.name}${pix.valorCents ? ` (R$ ${(pix.valorCents / 100).toFixed(2).replace('.', ',')})` : ''}`, texto: pix.pixCode! });
      return {
        pedidos: rs.map((r) => ({ status: r.status, matricula: r.pedidoPor === 'ENDERECO' ? 'pelo endereço' : r.matricula, cidade: `${r.cidade}/${r.uf}`, protocolo: r.protocolo, valor: r.valorCents ? r.valorCents / 100 : null, pixGerado: !!(r.pixCode && r.pixCode !== 'ADOTADO'), pixEnviadoAoCliente: !!r.pixSentAt, pago: !!r.paidAt, pixVence: r.pixExpiresAt, situacao: r.detail, pedidoEm: r.createdAt })),
        pixNoBalao: !!pix,
        ...(rs[0]?.status === 'FAILED' && /não existe em/i.test(String(rs[0]?.detail || '')) ? { obsCartorio: 'A extensão agora procura o mesmo número de cartório nas OUTRAS cidades do estado (no DF cada Ofício fica numa região) e memoriza. NÃO sugira trocar por outro cartório: ofereça refazer o pedido com o MESMO cartório (pedir_certidao com a mesma matrícula/cidade/UF/cartório).' } : {}),
        instrucao: pix ? 'O código PIX está no balão com o botão Copiar. Diga só o valor e que está pronto pra copiar.' : 'Se o PIX ainda não foi gerado, diga que a extensão ainda está fazendo o pedido no portal e que é só perguntar de novo em alguns minutos.',
      };
    }
    case 'confirmar_endereco_certidao': {
      const l = await leadOf(accountId, input?.leadId);
      const cep = String(input?.cep || '').replace(/\D/g, ''), cidade = String(input?.cidade || '').trim(), uf = String(input?.uf || '').trim().toUpperCase();
      let endereco: any = null, cid = cidade, u = uf;
      if (cep.length === 8 && input?.logradouro && input?.numero && cidade && uf) endereco = { cep, tipoLogradouro: String(input?.tipoLogradouro || 'Rua'), logradouro: String(input.logradouro).trim(), numero: String(input.numero).trim(), complemento: String(input?.complemento || '').trim().slice(0, 30) || undefined, bairro: String(input?.bairro || '').trim() || undefined };
      else {
        const { enderecoDoImovel } = require('./certidao-offer.service') as typeof import('./certidao-offer.service');
        const e = await enderecoDoImovel(l.id, (l.customFields || {}) as Record<string, any>);
        if (!e) return { naoDaPraPedir: 'não achei o endereço do imóvel na proposta nem nos documentos', instrucao: 'Procure com ler_conversa (termo "rua avenida cep endereço apto") e ler_documento (IPTU/matrícula/escritura) e chame de novo com cep/logradouro/numero/cidade/uf.' };
        endereco = e.endereco; cid = e.cidade; u = e.uf;
      }
      const { enderecoTexto } = require('./certidao.service') as typeof import('./certidao.service');
      const pix = input?.pixNoChat === true;
      return pendente({ accountId, userId, tipo: 'confirmar_endereco_certidao', params: { leadId: l.id, endereco, cidade: cid, uf: u, cartorio: String(input?.cartorio || '').trim() || undefined, sendPix: !pix }, descricao: `Mandar pro ${l.name} pelo WhatsApp: "confirma se o endereço do imóvel é ${enderecoTexto(endereco)} — ${cid}/${u}?". Quando ele responder SIM, o CRM pede a certidão de ônus pelo endereço (${pix ? 'PIX fica com você' : 'o PIX vai pro cliente'}).` }, p.fila);
    }
    case 'ver_itbi': {
      const l = await leadOf(accountId, input?.leadId);
      const itbi = require('./itbi.service') as typeof import('./itbi.service');
      const atual = ((l.customFields || {}) as any)._itbi;
      if (atual && !['FAILED', 'CANCELED'].includes(atual.status)) return { cliente: l.name, situacao: itbi.resumoItbi(atual) };
      const pv = await itbi.previewItbi(accountId, l.id);
      return { cliente: l.name, situacao: itbi.resumoItbi(atual), seriaDeclarado: { natureza: pv.natureza, inscricao: pv.inscricao, valorTotal: pv.valorTotal, itbiEstimado: pv.itbiEstimado, declaracoes: pv.declaracoes.map((d) => `${d.transmitente.nome} → ${d.adquirente.nome}: ${d.percentual}% (R$ ${d.valorPactuado})`), anexo: pv.anexo?.nome || null, minuta: pv.minuta }, faltam: pv.faltam, avisos: pv.avisos };
    }
    case 'pedir_itbi': {
      const l = await leadOf(accountId, input?.leadId);
      const itbi = require('./itbi.service') as typeof import('./itbi.service');
      const overrides = { inscricao: input?.inscricao ? String(input.inscricao) : undefined, valorTotal: Number(input?.valorTotal) || undefined, natureza: input?.natureza === '001' || input?.natureza === '004' ? input.natureza : undefined, vendedores: Array.isArray(input?.vendedores) && input.vendedores.length ? input.vendedores : undefined };
      const pv = await itbi.previewItbi(accountId, l.id, overrides);
      if (pv.faltam.length) return { erro: `não dá pra pedir o ITBI ainda — falta: ${pv.faltam.join('; ')}`, avisos: pv.avisos, instrucao: 'Pergunte à pessoa só o que falta e chame pedir_itbi de novo com esses dados.' };
      const linhas = pv.declaracoes.map((d) => `• ${d.transmitente.nome} (${d.transmitente.cpf}) → ${d.adquirente.nome} (${d.adquirente.cpf}): ${d.percentual}% — R$ ${d.valorPactuado.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`).join('\n');
      return { ...pendente({ accountId, userId, tipo: 'pedir_itbi', params: { leadId: l.id, overrides }, descricao: `Pedir o ITBI do ${l.name} na Receita do DF — a extensão preenche e CALCULA, sem enviar (nada de imposto ainda):\nNatureza ${pv.natureza}, inscrição ${pv.inscricao}, compra e venda R$ ${pv.valorTotal.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}, anexo ${pv.anexo?.nome}\n${linhas}\nEstimado: R$ ${pv.itbiEstimado.toLocaleString('pt-BR', { minimumFractionDigits: 2 })} (${pv.aliquotaEsperada}%).` }, p.fila), ...(pv.avisos.length ? { avisos: pv.avisos } : {}) };
    }
    case 'enviar_itbi': {
      const l = await leadOf(accountId, input?.leadId);
      const atual = ((l.customFields || {}) as any)._itbi;
      if (!atual || atual.status !== 'CALCULADO') return { erro: `o ITBI do ${l.name} não está calculado esperando envio (${atual ? atual.status : 'sem pedido'})` };
      const total = (atual.declaracoes || []).reduce((s: number, d: any) => s + (Number(d.valorItbi) || 0), 0);
      return pendente({ accountId, userId, tipo: 'enviar_itbi', params: { leadId: l.id }, descricao: `ENVIAR a declaração de ITBI do ${l.name} à Receita do DF: GERA O IMPOSTO (total R$ ${total.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}). A guia vai pra pasta ITBI do Drive e pro cliente no WhatsApp. Só dá pra cancelar no portal enquanto não for paga.` }, p.fila);
    }
    case 'pedir_certidao': {
      const l = await leadOf(accountId, input?.leadId);
      const pixNoChat = input?.pixNoChat === true;
      const ondePix = pixNoChat ? 'o PIX NÃO vai pro cliente: fica com você (peça "o PIX da certidão" que eu mostro pra copiar)' : 'o PIX da certidão vai pro cliente';
      const matricula = String(input?.matricula || '').replace(/\D/g, ''), cidade = String(input?.cidade || '').trim(), uf = String(input?.uf || '').trim().toUpperCase();
      // Endereço lido pelo Jarvis num documento (conversa ou Drive) quando a busca automática não acha (Fabio 29/10).
      const cepIn = String(input?.cep || '').replace(/\D/g, '');
      if (cepIn.length === 8 && input?.logradouro && input?.numero && cidade && uf) {
        const endereco = { cep: cepIn, tipoLogradouro: String(input?.tipoLogradouro || 'Rua'), logradouro: String(input.logradouro).trim(), numero: String(input.numero).trim(), complemento: String(input?.complemento || '').trim().slice(0, 30) || undefined, bairro: String(input?.bairro || '').trim() || undefined };
        const params = { leadId: l.id, uf, cidade, cartorio: String(input?.cartorio || '').trim() || 'AUTO', matricula: '', pedidoPor: 'ENDERECO', endereco, sendPix: !pixNoChat };
        return pendente({ accountId, userId, tipo: 'pedir_certidao', params, descricao: `Pedir a certidão de ônus PELO ENDEREÇO ${endereco.tipoLogradouro} ${endereco.logradouro}, ${endereco.numero}${endereco.complemento ? ` ${endereco.complemento}` : ''} — CEP ${cepIn.slice(0, 5)}-${cepIn.slice(5)}, ${cidade}/${uf} do ${l.name} no RI Digital — ${ondePix}.` }, p.fila);
      }
      if (matricula && cidade && uf) {
        const params = { leadId: l.id, uf, cidade, cartorio: String(input?.cartorio || '').trim() || 'AUTO', matricula, sendPix: !pixNoChat };
        return pendente({ accountId, userId, tipo: 'pedir_certidao', params, descricao: `Pedir a certidão da matrícula nº ${matricula} (${params.cartorio === 'AUTO' ? cidade : params.cartorio}/${uf}) do ${l.name} no RI Digital — ${ondePix}.` }, p.fila);
      }
      // Sem os dados na fala: o mesmo caminho do botão do card (matrícula + cidade/UF dos documentos, ou o endereço do imóvel).
      const { previewCertidaoDosDocs } = require('./certidao-offer.service') as typeof import('./certidao-offer.service');
      const porEndereco = input?.porEndereco === true;
      const pv = await previewCertidaoDosDocs(accountId, l.id, { porEndereco });
      if (pv?.existe) return { naoPrecisa: `o ${l.name} já tem um pedido de certidão andando (veja na aba Financiamento do card)` };
      if (!pv?.possible) return { naoDaPraPedir: `não achei a matrícula nem o endereço completo do imóvel do ${l.name} nos documentos e no card`, falta: 'número da matrícula + cidade/UF do imóvel (o cartório é opcional), ou CEP, rua e número do imóvel', instrucao: 'Diga isso em 1 frase e peça a matrícula e a cidade; com elas chame pedir_certidao de novo. Não procure em outras ferramentas.' };
      return pendente({ accountId, userId, tipo: 'pedir_certidao_docs', params: { leadId: l.id, sendPix: !pixNoChat, porEndereco }, descricao: `Pedir a certidão ${/^pelo endere/.test(String(pv.matricula)) ? pv.matricula : `da matrícula nº ${pv.matricula}`} (${pv.cidade}/${pv.uf}) do ${l.name} no RI Digital — ${ondePix}.${pv.jaTemCertidao ? ' Atenção: o cliente já mandou uma certidão.' : ''}` }, p.fila);
    }
    case 'ler_arquivo_do_chat': {
      const u = uploadDoChat(accountId, userId, input?.arquivoId);
      const pergunta = String(input?.pergunta || 'Que documento é este e o que ele mostra de importante?');
      try {
        const partes = await partesParaLer(u.buffer, u.mimeType);
        const respostas: string[] = [];
        for (const [i, pt] of partes.entries()) {
          const r = await perguntarAoDocumento(pt.buffer, pt.mimeType, `Arquivo anexado no chat pela equipe: ${u.nome}${partes.length > 1 ? ` (parte ${i + 1} de ${partes.length}: ${pt.rotulo})` : ''}.\nPergunta: ${pergunta}`);
          respostas.push(partes.length > 1 ? `[${pt.rotulo}] ${r}` : r);
        }
        return { arquivo: u.nome, resposta: respostas.join('\n\n') || '(sem resposta)' };
      } catch (e: any) { return { erro: e?.message || 'não consegui ler o arquivo agora' }; }
    }
    case 'anexar_documento': {
      const l = await leadOf(accountId, input?.leadId);
      const ids = idsDoChat(input?.arquivoIds);
      if (!ids.length) return { erro: 'nenhum arquivo: peça pra pessoa anexar no chat (📎) e mandar de novo' };
      const arqs = ids.map((id) => uploadDoChat(accountId, userId, id));
      const { etapaConfere } = require('./docs-checker.service') as typeof import('./docs-checker.service');
      const naDoc = etapaConfere(l.stage?.name || '', (l.customFields || {}) as Record<string, any>);
      return pendente({ accountId, userId, tipo: 'anexar_documento', params: { leadId: l.id, leadName: l.name, ids }, descricao: `Colocar no card do ${l.name} ${arqs.length === 1 ? 'o arquivo' : `os ${arqs.length} arquivos`}: ${arqs.map((x) => `${x.nome} (${tamanhoLegivel(x.buffer.length)})`).join(', ')}.\nVão pra pasta do cliente no Drive e pra conversa do card${naDoc ? '. O card está na documentação: a conferência roda como se o cliente tivesse mandado (a IA pode responder o cliente e mover o card).' : ' e entram na conferência de documentos silenciosa (nada vai pro cliente e o card não sai do lugar).'}` }, p.fila);
    }
    case 'abrir_link': {
      // Fabio 04/12: "CRIA UM CARD PARA ESSE CLIENTE https://drive.google.com/drive/folders/…" — o Jarvis respondia que não abre link do Drive.
      // Abre pela conexão Google do CRM (a mesma do "arquivo por link" da conversa) e guarda cada PDF/foto como arquivo do chat (arquivoId).
      const url = String(input?.url || '').match(/https?:\/\/[^\s"'<>)\]]+/i)?.[0]?.replace(/[.,;!?]+$/, '') || '';
      if (!url) return { erro: 'não achei o link na mensagem' };
      type Baixado = { fileName: string; mimeType: string; data: Buffer; caminho?: string };
      const baixados: Baixado[] = [];
      const ignorados: string[] = [];
      let pastaNome = '';
      let cardsComEssaPasta: Array<{ leadId: string; nome: string; onde: string }> = [];
      const MAX_ARQ = 25;
      const aceita = (mime: string) => /^application\/pdf$|^image\//i.test(mime);
      try {
        const pastaId = /drive\.google\.com/i.test(url) ? url.match(/\/folders\/([\w-]{15,})/)?.[1] : undefined;
        if (pastaId) {
          const g = require('./google.service') as typeof import('./google.service');
          const drive = await g.getDrive(accountId);
          pastaNome = String((await drive.files.get({ fileId: pastaId, fields: 'name', supportsAllDrives: true })).data.name || '');
          let soma = 0;
          const varrer = async (id: string, caminho: string, nivel: number): Promise<void> => {
            const r = await drive.files.list({ q: `'${id}' in parents and trashed = false`, fields: 'files(id,name,mimeType,size)', pageSize: 100, orderBy: 'folder,name', supportsAllDrives: true, includeItemsFromAllDrives: true });
            for (const m of (r.data.files || []) as Array<{ id: string; name: string; mimeType: string; size?: string | null }>) {
              const nomeVisto = caminho ? `${caminho}/${m.name}` : m.name;
              if (m.mimeType === 'application/vnd.google-apps.folder') { if (nivel < 3) await varrer(m.id, nomeVisto, nivel + 1); else ignorados.push(`${nomeVisto}/ (subpasta funda demais)`); continue; }
              if (baixados.length >= MAX_ARQ) { ignorados.push(`${nomeVisto} (passou de ${MAX_ARQ} arquivos)`); continue; }
              const googleDoc = m.mimeType.startsWith('application/vnd.google-apps.');
              const zip = /zip/i.test(m.mimeType) || /\.zip$/i.test(m.name);
              if (!googleDoc && !zip && !aceita(m.mimeType)) { ignorados.push(`${nomeVisto} (tipo ${m.mimeType})`); continue; }
              if (Number(m.size || 0) > (zip ? 100_000_000 : UPLOAD_MAX) || soma > 120_000_000) { ignorados.push(`${nomeVisto} (grande demais)`); continue; }
              try {
                if (googleDoc) {
                  const r2 = await drive.files.export({ fileId: m.id, mimeType: 'application/pdf' }, { responseType: 'arraybuffer' });
                  const data = Buffer.from(r2.data as ArrayBuffer); soma += data.length;
                  baixados.push({ fileName: `${m.name}.pdf`, mimeType: 'application/pdf', data, caminho });
                } else {
                  const r2 = await drive.files.get({ fileId: m.id, alt: 'media', supportsAllDrives: true }, { responseType: 'arraybuffer' });
                  const data = Buffer.from(r2.data as ArrayBuffer); soma += data.length;
                  if (zip) {
                    const { lerZip } = require('./zip-attachment.service') as typeof import('./zip-attachment.service');
                    for await (const it of lerZip(data)) {
                      if (it.tipo === 'ignorado') { ignorados.push(`${m.name} → ${it.nome} (${it.motivo})`); continue; }
                      if (baixados.length >= MAX_ARQ) { ignorados.push(`${m.name} → ${it.fileName} (passou de ${MAX_ARQ} arquivos)`); continue; }
                      baixados.push({ fileName: it.fileName, mimeType: it.mimeType, data: it.data, caminho: nomeVisto });
                    }
                  } else baixados.push({ fileName: m.name, mimeType: m.mimeType, data, caminho });
                }
              } catch (e: any) { ignorados.push(`${nomeVisto} (não baixou: ${String(e?.message || e).slice(0, 80)})`); }
            }
          };
          await varrer(pastaId, '', 1);
          // A pasta já está ligada a algum card? (link_pasta_drive com o id dela)
          const ja = await prisma.$queryRaw<{ id: string; name: string; funil: string | null; etapa: string | null }[]>`
            SELECT l.id, l.name, p.name AS funil, s.name AS etapa FROM "Lead" l LEFT JOIN "Stage" s ON s.id = l."stageId" LEFT JOIN "Pipeline" p ON p.id = l."pipelineId"
            WHERE l."accountId" = ${accountId} AND l.archived = false AND COALESCE(l."customFields"->>'link_pasta_drive', '') LIKE ${'%' + pastaId + '%'} LIMIT 3`;
          cardsComEssaPasta = ja.map((d) => ({ leadId: d.id, nome: d.name, onde: `${d.funil || '?'} → ${d.etapa || '?'}` }));
        } else {
          const { baixarArquivosDoLink } = require('./share-link.service') as typeof import('./share-link.service');
          const r = await baixarArquivosDoLink(accountId, url);
          for (const a of r.arquivos) {
            if (!aceita(a.mimeType)) { ignorados.push(`${a.fileName} (tipo ${a.mimeType})`); continue; }
            if (a.data.length > UPLOAD_MAX) { ignorados.push(`${a.fileName} (grande demais)`); continue; }
            baixados.push(a);
          }
        }
      } catch (e: any) {
        const msg = String(e?.message || e);
        const semAcesso = /not ?found|404|403|permission|insufficient/i.test(msg);
        return { erro: semAcesso ? 'a conta Google do CRM não tem acesso a esse link — peça pra compartilhar com "qualquer pessoa com o link" (ou com o e-mail do Drive do CRM) e mandar de novo' : `não consegui abrir o link: ${msg.slice(0, 160)}` };
      }
      const { convertHeicIfNeeded } = require('./google.service') as typeof import('./google.service');
      const arquivos: Array<{ arquivoId: string; nome: string; tamanho: string }> = [];
      for (const b of baixados) {
        let { data: buffer, mimeType } = b;
        if (/hei[cf]/i.test(mimeType) || /\.hei[cf]$/i.test(b.fileName)) ({ buffer, mimeType } = await convertHeicIfNeeded(buffer, mimeType).catch(() => ({ buffer, mimeType })));
        const nome = b.caminho ? `${b.caminho.replace(/\//g, ' - ')} - ${b.fileName}` : b.fileName;
        const u = guardarUploadDoChat({ accountId, userId, nome, mimeType, buffer });
        arquivos.push({ arquivoId: u.id, nome: u.nome, tamanho: tamanhoLegivel(u.tamanho) });
      }
      if (!arquivos.length) return { erro: `o link abriu, mas não tem PDF nem foto pra ler${ignorados.length ? ` (ficou de fora: ${ignorados.slice(0, 8).join('; ')})` : ''}` };
      return {
        ...(pastaNome ? { pasta: pastaNome } : {}), link: url, arquivos, ...(ignorados.length ? { ignorados: ignorados.slice(0, 15) } : {}),
        ...(cardsComEssaPasta.length ? { cardsComEssaPasta } : {}),
        instrucao: cardsComEssaPasta.length
          ? 'Essa pasta já é a pasta de um card: diga qual e pergunte se é esse cliente antes de criar outro.'
          : 'Os arquivos agora são arquivos do chat (arquivoId). Pra criar card: ler_arquivo_do_chat nos documentos de identificação (RG/CNH/certidão: nome completo, CPF, nascimento; e telefone/e-mail se aparecer em ficha/proposta) — o nome da pasta costuma ser o nome do cliente. Depois pergunte SEMPRE, numa frase, o funil (Home Equity ou Habitação), o telefone e o e-mail — se achou, escreva o que achou e peça pra confirmar ou corrigir; com a resposta chame criar_card com arquivoIds de TODOS os arquivos e linkOrigem = o link.',
      };
    }
    case 'criar_card': {
      const nome = String(input?.nome || '').replace(/\s+/g, ' ').trim();
      if (nome.length < 3) return { erro: 'preciso do nome do titular' };
      // Telefone: o "+ Novo Lead" só exige o nome. Sem telefone (ex.: card feito da pasta de documentos — Fabio 04/12) o card nasce sem ele, mas só se a pessoa disse que não tem (semTelefone).
      const tel = telefoneDoCard(input?.telefone);
      if (!tel && String(input?.telefone || '').trim()) return { erro: `telefone inválido ("${input?.telefone || ''}") — preciso do DDD + número` };
      // Telefone e e-mail só com a confirmação da PESSOA, mesmo achados nos documentos (Fabio 04/12).
      const conversa = p.conversa || [];
      const email = String(input?.email || '').trim().toLowerCase();
      const tel2 = telefoneDoCard(input?.participante2?.telefone) || '';
      const perguntar: string[] = [];
      if (tel ? !confirmado(conversa, 'telefone', tel) : !(input?.semTelefone === true && dispensado(conversa, 'telefone'))) perguntar.push(tel ? `telefone (achado: ${tel} — pedir pra confirmar ou corrigir)` : 'telefone com DDD');
      if (email ? !confirmado(conversa, 'email', email) : !(input?.semEmail === true && dispensado(conversa, 'email'))) perguntar.push(email ? `e-mail (achado: ${email} — pedir pra confirmar ou corrigir)` : 'e-mail');
      if (tel2 && !confirmado(conversa, 'telefone', tel2)) perguntar.push(`telefone do 2º participante (achado: ${tel2} — confirmar ou corrigir)`);
      const f = norm(input?.funil || '');
      if (!f) perguntar.unshift('funil (Home Equity ou Habitação)');
      if (perguntar.length) return { erro: 'ainda falta a pessoa confirmar antes de criar o card', perguntar, instrucao: 'Pergunte tudo numa frase só, escrevendo os telefones/e-mails achados exatamente como estão. Não crie sem a resposta. Se ela disser que não tem, use semTelefone/semEmail true.' };
      const pipes = await prisma.pipeline.findMany({ where: { accountId }, select: { id: true, name: true, department: { select: { name: true } }, stages: { orderBy: { order: 'asc' }, select: { id: true, name: true } } } });
      const rotulo = (x: (typeof pipes)[number]) => `${x.name}${x.department?.name ? ` (${x.department.name})` : ''}`;
      const setor = /habita|financ|^fh\b/.test(f) ? 'habita' : /home|equity|^he\b|garantia/.test(f) ? 'home' : /consorc/.test(f) ? 'consorc' : '';
      let cand = pipes.filter((x) => norm(x.name) === f);
      if (!cand.length) cand = pipes.filter((x) => norm(x.name).includes(f) || norm(x.department?.name || '').includes(setor || f));
      // "Home Equity" = o funil de entrada do setor (o que tem Prospecção), não Em contratação/Concluído/Perdidos — a não ser que a pessoa diga.
      if (cand.length > 1) { const abertos = cand.filter((x) => !/conclu|perdid|caixa de entrada|contrata/.test(norm(x.name))); if (abertos.length) cand = abertos; }
      if (cand.length > 1) { const comProspec = cand.filter((x) => x.stages.some((s) => norm(s.name).includes('prospec'))); if (comProspec.length) cand = comProspec; }
      if (!cand.length) return { erro: `não achei o funil "${input?.funil}"`, funis: pipes.map(rotulo) };
      if (cand.length > 1) return { erro: 'mais de um funil com esse nome — pergunte qual', opcoes: cand.map(rotulo) };
      const pipe = cand[0];
      let etapa = pipe.stages.find((s) => norm(s.name).includes('prospec')) || pipe.stages[0];
      if (input?.etapa) {
        const e = norm(input.etapa);
        const achada = pipe.stages.find((s) => norm(s.name) === e) || pipe.stages.find((s) => norm(s.name).includes(e));
        if (!achada) return { erro: `o funil "${pipe.name}" não tem a etapa "${input.etapa}"`, etapasDoFunil: pipe.stages.map((s) => s.name) };
        etapa = achada;
      }
      if (!etapa) return { erro: `o funil "${pipe.name}" não tem etapa` };
      const d8 = (tel || '').replace(/\D/g, '').slice(-8);
      if (tel && input?.criarMesmoAssim !== true) {
        const dup = await prisma.$queryRaw<{ id: string; name: string; funil: string | null; etapa: string | null; status: string }[]>`
          SELECT l.id, l.name, p.name AS funil, s.name AS etapa, l.status FROM "Lead" l LEFT JOIN "Contact" c ON c.id = l."contactId" LEFT JOIN "Stage" s ON s.id = l."stageId" LEFT JOIN "Pipeline" p ON p.id = l."pipelineId"
          WHERE l."accountId" = ${accountId} AND l.archived = false AND l."isGroup" = false AND ${d8} IN (
            right(regexp_replace(COALESCE(l."customFields"->>'telefone_1', ''), '\\D', '', 'g'), 8),
            right(regexp_replace(COALESCE(l."customFields"->>'telefone_alt', ''), '\\D', '', 'g'), 8),
            right(regexp_replace(COALESCE(c.phone, ''), '\\D', '', 'g'), 8),
            right(regexp_replace(COALESCE(c."whatsappPhone", ''), '\\D', '', 'g'), 8))
          ORDER BY l."updatedAt" DESC LIMIT 3`;
        if (dup.length) return { jaExiste: dup.map((d) => ({ leadId: d.id, nome: d.name, onde: `${d.funil || '?'} → ${d.etapa || '?'}`, status: d.status })), instrucao: 'Esse telefone já tem card. Diga qual (nome, funil → etapa) e pergunte se abre o existente (abrir_na_tela) ou cria outro mesmo assim (criar_card com criarMesmoAssim true). Não crie sem ela responder.' };
      }
      // Sem telefone não há como achar duplicado pelo número: confere pelo nome do titular.
      if (!tel && input?.criarMesmoAssim !== true) {
        const mesmos = await prisma.lead.findMany({ where: { accountId, archived: false, isGroup: false, name: { contains: nome, mode: 'insensitive' } }, select: { id: true, name: true, status: true, pipeline: { select: { name: true } }, stage: { select: { name: true } } }, orderBy: { updatedAt: 'desc' }, take: 3 });
        if (mesmos.length) return { jaExiste: mesmos.map((d) => ({ leadId: d.id, nome: d.name, onde: `${d.pipeline?.name || '?'} → ${d.stage?.name || '?'}`, status: d.status })), instrucao: 'Já tem card com esse nome. Diga qual (nome, funil → etapa) e pergunte se abre o existente (abrir_na_tela) ou cria outro mesmo assim (criar_card com criarMesmoAssim true). Não crie sem ela responder.' };
      }
      const ids = idsDoChat(input?.arquivoIds);
      const arqs = ids.map((id) => uploadDoChat(accountId, userId, id));
      const p2 = input?.participante2 && typeof input.participante2 === 'object' ? input.participante2 : null;
      const p2nome = String(p2?.nome || '').replace(/\s+/g, ' ').trim();
      const cf: Record<string, string> = {};
      const set = (k: string, v: unknown) => { const s = String(v ?? '').trim(); if (s) cf[k] = s; };
      const cpf = (v: unknown) => { const d = String(v || '').replace(/\D/g, ''); return d.length === 11 ? `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}` : String(v || '').trim(); };
      const reais = (v: unknown) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n).toLocaleString('pt-BR') : ''; };
      set('participante_1', nome); if (tel) set('telefone_1', tel); set('cpf_1', cpf(input?.cpf)); set('email_1', input?.email); set('nascimento_1', input?.nascimento);
      if (p2nome) { set('participante_2', p2nome); set('cpf_2', cpf(p2?.cpf)); set('telefone_2', telefoneDoCard(p2?.telefone) || p2?.telefone); set('nascimento_2', p2?.nascimento); }
      set('valor_credito', reais(input?.valorCredito)); set('valor_imovel', reais(input?.valorImovel));
      const credito = Number(input?.valorCredito);
      const body = { name: p2nome ? `${nome} / ${p2nome}` : nome, ...(Number.isFinite(credito) && credito > 0 ? { value: credito } : {}), pipelineId: pipe.id, stageId: etapa.id, userId, customFields: cf };
      const dados = Object.entries(cf).filter(([k]) => !['participante_1', 'telefone_1'].includes(k)).map(([k, v]) => `${k.replace(/_/g, ' ')}: ${v}`);
      const origem = String(input?.linkOrigem || '').trim().slice(0, 300);
      return pendente({ accountId, userId, tipo: 'criar_card', params: { body, ids, onde: `${pipe.name} → ${etapa.name}`, origem }, descricao: `Criar o card "${body.name}" (${tel || 'sem telefone'}) em ${rotulo(pipe)} → ${etapa.name}, com você como responsável.${dados.length ? `\nDados: ${dados.join(' · ')}` : ''}${arqs.length ? `\nE anexar: ${arqs.map((x) => x.nome).join(', ')} (pasta do Drive + conversa + conferência).` : ''}\nAs automações de lead novo rodam como no "+ Novo Lead".` }, p.fila);
    }
    case 'consultar_crm': {
      const x = await montarPedido({ accountId, userId, input, direta: true });
      if ('erro' in x) return x;
      return respostaCrm(await callApi(p.token, x.f.m, x.url, x.corpo));
    }
    case 'acao_crm': {
      const x = await montarPedido({ accountId, userId, input, direta: false });
      if ('erro' in x) return x;
      return pendente({ accountId, userId, tipo: 'acao_crm', params: { m: x.f.m, url: x.url, corpo: x.corpo, desc: x.f.desc }, descricao: descreverPedido(x) }, p.fila);
    }
    default: return { erro: `ferramenta desconhecida: ${p.name}` };
  }
}

/** A pessoa confirmou (botão ou "sim"): executa pela rota da tela, com o login dela. */
export async function confirmPendingAction(p: { accountId: string; userId: string; token: string; id: string }): Promise<{ ok: true; resultado: string; call?: { leadId: string; leadName: string }; nav?: ScreenNav }> {
  limpar();
  const a = pendentes.get(p.id);
  if (!a || a.accountId !== p.accountId || a.userId !== p.userId) throw new Error('Essa ação expirou ou não é sua. Peça de novo.');
  pendentes.delete(p.id);
  const x = a.params, x0 = a.params;
  switch (a.tipo) {
    case 'mover_pasta': {
      const x = await pastaDoCliente(a.accountId, x0.leadId);
      if (!x.area) throw new Error('a pasta saiu do lugar desde a pergunta');
      let destino = x.area.ativos, caminho = 'LEADS ATIVOS';
      if (x0.dest === 'FRIOS') { destino = x.area.frios!; caminho = 'LEADS FRIOS'; }
      if (x0.dest === 'CONCLUIDOS') { const { monthFolderFor } = require('./drive-lifecycle.service') as typeof import('./drive-lifecycle.service'); const m = await monthFolderFor(a.accountId, x.area.concluidos!, new Date()); destino = m.id; caminho = `CONCLUÍDOS / ${m.caminho}`; }
      await x.g.moveDriveItem(a.accountId, x.pasta, destino);
      await callApi(p.token, 'POST', '/notes', { leadId: x.l.id, content: `📁 Pasta movida pelo assistente para ${caminho} (${x.area.nome}). ${x.g.folderLink(x.pasta)}` }).catch(() => {});
      return { ok: true, resultado: `Pasta movida pra ${caminho}.` };
    }
    case 'anexar_documento': {
      const nomes = await anexarNoCard(p.token, a.accountId, a.userId, x0.leadId, x0.ids);
      return { ok: true, resultado: `${nomes.length} arquivo(s) no card do ${x0.leadName}: pasta do Drive e conversa; a conferência de documentos lê em seguida.`, nav: { path: `/inbox?leadId=${x0.leadId}`, label: `Conversa do ${x0.leadName}` } };
    }
    case 'criar_card': {
      const lead = await callApi(p.token, 'POST', '/leads', x0.body);
      if (!lead?.id) throw new Error('a rota de criação não devolveu o card');
      let extra = '';
      if (x0.ids?.length) {
        try { const nomes = await anexarNoCard(p.token, a.accountId, a.userId, lead.id, x0.ids); extra = ` e ${nomes.length} arquivo(s) anexado(s)`; }
        catch (e: any) { extra = `, mas os arquivos não entraram (${String(e?.message || e).slice(0, 120)}) — peça "anexa no card" de novo`; }
      }
      if (x0.origem) await callApi(p.token, 'POST', '/notes', { leadId: lead.id, content: `🔗 Card criado pelo Jarvis a partir do link: ${x0.origem}` }).catch(() => {});
      return { ok: true, resultado: `Card criado: ${lead.name} em ${x0.onde}${extra}.`, nav: { path: `/inbox?leadId=${lead.id}`, label: `Abrir o card do ${lead.name}` } };
    }
    case 'ligar': return { ok: true, resultado: `Discando pro ${x0.leadName}…`, call: { leadId: x0.leadId, leadName: x0.leadName } };
    case 'pedir_permissao_ligacao': await callApi(p.token, 'POST', '/calls/permission-request', { leadId: x0.leadId }); return { ok: true, resultado: 'Pedido de permissão enviado; quando ele tocar em "Permitir" dá pra ligar.' };
    case 'agir_supervisao': {
      await callApi(p.token, 'POST', `/supervision/${x0.itemId}/${x0.modo}`, { text: x0.texto });
      return { ok: true, resultado: x0.modo === 'send' ? 'Mensagem enviada e o item saiu da lista.' : 'Template enviado; a mensagem sai quando o cliente responder.' };
    }
    case 'preencher_formulario': {
      const atual = await prisma.lead.findFirst({ where: { id: x0.leadId, accountId: a.accountId }, select: { customFields: true } });
      if (!atual) throw new Error('card não encontrado');
      const cf: Record<string, any> = { ...((atual.customFields || {}) as Record<string, any>) };
      for (const [k, v] of Object.entries(x0.mudar as Record<string, string>)) { if (v === '') delete cf[k]; else cf[k] = v; }
      await callApi(p.token, 'PUT', `/leads/${x0.leadId}`, { customFields: cf });
      return { ok: true, resultado: `Formulário preenchido (${Object.keys(x0.mudar).length} campo(s)).` };
    }
    case 'enviar_email': {
      await callApi(p.token, 'POST', `/email/accounts/${x0.caixaId}/send`, { to: x0.to, cc: x0.cc, subject: x0.subject, body: x0.body, replyToId: x0.replyToId, leadId: x0.leadId, attachments: x0.attachments });
      return { ok: true, resultado: 'E-mail enviado.' };
    }
    case 'alterar_regra_ia': {
      if (x0.acao === 'CRIAR') await callApi(p.token, 'POST', '/knowledge/entries', { title: x0.titulo, content: x0.conteudo, departmentId: x0.departmentId });
      else if (x0.acao === 'EDITAR') await callApi(p.token, 'PUT', `/knowledge/entries/${x0.id}`, { title: x0.titulo, content: x0.conteudo, departmentId: x0.departmentId });
      else await callApi(p.token, 'DELETE', `/knowledge/entries/${x0.id}`);
      return { ok: true, resultado: x0.acao === 'CRIAR' ? 'Regra criada — a IA já usa a partir da próxima mensagem.' : x0.acao === 'EDITAR' ? 'Regra alterada — vale a partir da próxima mensagem.' : 'Regra apagada.' };
    }
    case 'enviar_mensagem': {
      if (await janelaAberta(x.leadId)) {
        await callApi(p.token, 'POST', '/messages', { leadId: x.leadId, content: x.texto, direction: 'OUTBOUND', channel: 'WHATSAPP' });
        return { ok: true, resultado: 'Mensagem enviada.' };
      }
      const l = await leadOf(a.accountId, x.leadId);
      const habit = /habita/i.test(l.pipeline?.department?.name || '');
      const nomeTpl = habit ? 'atualizacao_processo_habitacional' : 'atualizacao_processo_credito';
      const cf = (l.customFields || {}) as Record<string, any>;
      const w = String(cf.falando_com || cf.nome_social_1 || cf.participante_1 || l.name || '').trim().split(/\s+/)[0] || '';
      const nome = w ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : 'tudo bem';
      const corpo = `Oi ${nome}, tudo bem? Temos uma atualização sobre o seu processo de ${habit ? 'financiamento habitacional' : 'crédito com garantia de imóvel'}. Responda esta mensagem para que a gente possa te passar os detalhes.`;
      await callApi(p.token, 'POST', '/messages/send-template', { leadId: x.leadId, templateName: nomeTpl, language: 'pt_BR', bodyParams: [nome], previewText: corpo });
      const { queueOnReply } = require('./reply-pending.service') as typeof import('./reply-pending.service');
      await queueOnReply(prisma as any, { leadId: x.leadId, label: `assistente ${new Date().toISOString().slice(0, 16)}`, text: x.texto, noteText: '⏳ Assistente: template de atualização enviado; a mensagem sai quando o cliente responder.' });
      return { ok: true, resultado: 'Janela fechada: mandei o template de atualização, e a mensagem sai quando ele responder.' };
    }
    case 'mover_card': await callApi(p.token, 'PATCH', `/leads/${x.leadId}/stage`, { stageId: x.stageId }); return { ok: true, resultado: 'Card movido.' };
    case 'marcar_status': await callApi(p.token, 'PUT', `/leads/${x.leadId}`, x.body); return { ok: true, resultado: 'Status alterado.' };
    case 'registrar_proposta': {
      const { parseProposalForm } = require('./campaign-detection.service') as typeof import('./campaign-detection.service');
      const lido = parseProposalForm(x0.texto);
      const campos: Record<string, unknown> = { ...(lido?.fields || {}), _propostaManual: { texto: x0.texto, at: new Date().toISOString(), userId: a.userId } };
      // Só as chaves da proposta (jsonb ||): regravar o card inteiro apaga o que outro processo gravou no meio-tempo.
      await prisma.$executeRaw`UPDATE "Lead" SET "customFields" = COALESCE("customFields", '{}'::jsonb) || ${JSON.stringify(campos)}::jsonb WHERE id = ${x0.leadId} AND "accountId" = ${a.accountId}`;
      await prisma.note.create({ data: { leadId: x0.leadId, type: 'COMMENT', content: `📋 Proposta registrada pelo assistente (o cliente não preencheu o formulário). O card foi preenchido com estes dados e a extensão do Inter usa este texto:\n\n${x0.texto}` } });
      return { ok: true, resultado: `Proposta registrada e card preenchido (${Object.keys(lido?.fields || {}).length} campos). Já dá pra rodar no Inter (rodar_analise).` };
    }
    case 'pedir_itbi': { await callApi(p.token, 'POST', '/itbi', { leadId: x0.leadId, overrides: x0.overrides || {} }); return { ok: true, resultado: 'ITBI pedido: a extensão preenche na Receita do DF e calcula (sem enviar). Te aviso quando o cálculo voltar pra você confirmar o envio.' }; }
    case 'enviar_itbi': { await callApi(p.token, 'POST', `/itbi/${x0.leadId}/enviar`); return { ok: true, resultado: 'Envio confirmado: a extensão envia a declaração, gera a guia, salva na pasta ITBI e manda ao cliente.' }; }
    case 'rodar_analise': { const r = await callApi(p.token, 'POST', '/credit-analysis/requests', { leadIds: [x.leadId], banks: x.banks, kind: 'RUN' }); return { ok: true, resultado: `Análise pedida${r?.created ? ` (${r.created} na fila)` : ''}; a extensão roda com o Chrome aberto.` }; }
    case 'solicitar_vistoria': { const v = x.prev; await callApi(p.token, 'POST', '/vistorias/request', { leadId: x.leadId, to: v.to, cc: v.cc, subject: v.subject, body: v.body, replyToId: v.replyToId, attachDriveFileIds: v.ids }); return { ok: true, resultado: 'Pedido de vistoria enviado ao Inter.' }; }
    case 'enviar_onus_pos_registro': {
      const { enviarOnusPosRegistroInter } = require('./onus-pos-registro.service') as typeof import('./onus-pos-registro.service');
      const r = await enviarOnusPosRegistroInter({ accountId: a.accountId, leadId: x0.leadId, userId: a.userId, manual: true });
      if (!r.ok) throw new Error(`não enviei: ${r.motivo}`);
      return { ok: true, resultado: `Certidão (${r.anexo}) enviada a ${r.to}.` };
    }
    case 'rodar_caixa': {
      const r = await callApi(p.token, 'POST', `/caixa-cadastro/${x0.leadId}/card/${x0.passo}`, x0.corpo);
      return { ok: true, resultado: String(r?.mensagem || 'Pedido na fila da extensão da CAIXA.') };
    }
    case 'rodar_financiamento':
      if (!x0.banks?.length) throw new Error('nenhum banco na lista');
      if (x0.valores && Object.keys(x0.valores).length) await callApi(p.token, 'PUT', '/credit-analysis/fh-valores', { leadId: x0.leadId, valores: x0.valores });
      await callApi(p.token, 'POST', '/credit-analysis/fh-request', { leadId: x0.leadId, kind: 'RUN', banks: x0.banks }); return { ok: true, resultado: 'Financiamento pedido; as extensões rodam em seguida e o resultado entra no card.' };
    case 'marcar_pix_pago': await callApi(p.token, 'POST', `/certidoes/${x0.id}/paid`, {}); return { ok: true, resultado: 'PIX marcado como pago; a extensão do ONR vai buscar a certidão.' };
    case 'confirmar_endereco_certidao': { await callApi(p.token, "POST", "/certidoes/confirmar-endereco", x0); return { ok: true, resultado: `Mensagem enviada. Quando o cliente confirmar, eu peço a certidão sozinho.` }; }
    case 'pedir_certidao_docs': await callApi(p.token, 'POST', '/certidoes/from-docs', { leadId: x0.leadId, sendPix: x0.sendPix !== false, porEndereco: x0.porEndereco === true }); return { ok: true, resultado: x0.sendPix === false ? 'Certidão pedida; quando o PIX sair (alguns minutos) você recebe um aviso — é só me pedir o PIX que eu mostro pra copiar.' : 'Certidão pedida; a extensão do ONR faz o pedido e o PIX vai pro cliente.' };
    case 'pedir_certidao': await callApi(p.token, 'POST', '/certidoes', x); return { ok: true, resultado: x.sendPix === false ? 'Certidão pedida; quando o PIX sair (alguns minutos) você recebe um aviso — é só me pedir o PIX que eu mostro pra copiar.' : 'Certidão pedida; a extensão do ONR faz o pedido e o PIX vai pro cliente.' };
    case 'enviar_arquivo': {
      const arqs = (x0.ids as string[]).map((id) => uploadDoChat(a.accountId, a.userId, id));
      for (const [i, u] of arqs.entries()) await callApi(p.token, 'POST', '/messages/send-media', { leadId: x0.leadId, fileName: u.nome, mimeType: u.mimeType, dataBase64: u.buffer.toString('base64'), ...(i === 0 && x0.legenda ? { caption: x0.legenda } : {}) });
      return { ok: true, resultado: `${arqs.length} arquivo(s) enviado(s) pro ${x0.leadName} — confira o status na conversa.`, nav: { path: `/inbox?leadId=${x0.leadId}`, label: `Conversa do ${x0.leadName}` } };
    }
    case 'acao_crm': {
      const r = await callApi(p.token, x0.m, x0.url, x0.m === 'DELETE' ? undefined : x0.corpo);
      if (r?.ok === false) throw new Error(String(r.error || r.erro || r.message || 'o CRM recusou').slice(0, 240));
      return { ok: true, resultado: String(r?.mensagem || `Feito: ${x0.desc}.`).slice(0, 400) };
    }
    default: throw new Error('ação desconhecida');
  }
}

export function cancelPendingAction(accountId: string, userId: string, id: string) {
  const a = pendentes.get(id);
  if (a && a.accountId === accountId && a.userId === userId) pendentes.delete(id);
  return { ok: true };
}
