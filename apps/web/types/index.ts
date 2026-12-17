export type Role = 'ADMIN' | 'MANAGER' | 'AGENT';
export type FieldType = 'TEXT' | 'NUMBER' | 'DATE' | 'SELECT' | 'EMAIL' | 'PHONE' | 'LINK';

export interface FieldDefinition {
  id: string;
  accountId: string;
  tab: string;
  name: string;
  key: string;
  type: FieldType;
  options: string[];
  order: number;
  createdAt: string;
}
export type LeadStatus = 'OPEN' | 'WON' | 'LOST';
export type NoteType = 'COMMENT' | 'CALL' | 'EMAIL' | 'STAGE_CHANGE' | 'DATA_EDIT';
export type Direction = 'INBOUND' | 'OUTBOUND';
export type Channel = 'WHATSAPP' | 'INSTAGRAM' | 'TELEGRAM' | 'WEBCHAT' | 'EMAIL';

export interface User {
  id: string;
  name: string;
  email: string;
  role: Role;
  accountId: string;
  themeColor?: string;
  themeImage?: string | null;
  themeOpacity?: number;
  // Permissões efetivas (as "caixinhas"). Pode faltar em sessões antigas — nesse
  // caso o front recalcula pelo papel via effectivePermissions().
  permissions?: Record<string, boolean>;
  // Setor(es) do colaborador — array vazio/ausente = sem setor definido
  // (vê tudo, por ora). Pode pertencer a mais de um.
  departmentIds?: string[];
}

export interface Account {
  id: string;
  name: string;
}

export interface Company {
  id: string;
  name: string;
  email?: string;
  phone?: string;
}

export interface Contact {
  id: string;
  name: string;
  email?: string;
  phone?: string;
  whatsappPhone?: string;
  company?: Company;
  companyId?: string;
}

export interface Stage {
  id: string;
  name: string;
  color: string;
  order: number;
  pipelineId: string;
}

export interface Pipeline {
  id: string;
  name: string;
  stages: Stage[];
  department?: { id: string; name: string } | null;
}

export interface Lead {
  id: string;
  name: string;
  value?: number;
  status: LeadStatus;
  lostReason?: string | null;
  pipelineId: string;
  stageId: string;
  stage: Stage;
  userId: string;
  user: Pick<User, 'id' | 'name' | 'email'>;
  contactId?: string;
  contact?: Contact;
  companyId?: string;
  company?: Company;
  tags: string[];
  customFields?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  archived?: boolean;
  /** Marcado como importante/prioridade — estrela no card do Kanban. */
  starred?: boolean;
  messages?: Message[];
  _count?: { messages: number };
}

export interface LeadDetail extends Lead {
  pipeline: Pipeline & { stages: Stage[] };
  tasks: Task[];
  notes: Note[];
  messages: Message[];
}

export interface Task {
  id: string;
  title: string;
  dueAt: string;
  done: boolean;
  userId: string;
  user: Pick<User, 'id' | 'name'>;
  leadId?: string;
  lead?: Pick<Lead, 'id' | 'name'>;
}

export type TransactionType = 'INCOME' | 'EXPENSE' | 'SAVINGS';

export interface Transaction {
  id: string;
  description: string;
  amount: number;
  type: TransactionType;
  date: string;
  userId?: string;
  user?: Pick<User, 'id' | 'name'>;
  createdAt: string;
  /** true no lançamento "molde" que repete todo mês sozinho. */
  isRecurring?: boolean;
  /** preenchido nas ocorrências geradas automaticamente a partir de um molde fixo. */
  recurringParentId?: string | null;
}

export type CommissionSuggestionStatus = 'PENDING' | 'CONFIRMED' | 'DISMISSED';

export interface CommissionSuggestion {
  id: string;
  leadId: string;
  leadName: string;
  baseAmount: number;
  suggestedAmount: number;
  status: CommissionSuggestionStatus;
  createdAt: string;
}

/** Provisão de comissão de um processo — lançada à mão no Financeiro; não entra no saldo até virar Receita. */
export interface CommissionProvision {
  id: string;
  leadId: string;
  leadName: string;
  /** funil · etapa atual do card */
  leadStage: string;
  /** onde o processo está: em contratação, concluído (falta receber), perdido (não paga) ou card removido */
  leadSituacao?: 'CONTRATACAO' | 'CONCLUIDO' | 'PERDIDO' | 'REMOVIDO';
  product?: string | null;
  payer?: string | null;
  baseAmount: number;
  ratePct: number;
  amount: number;
  expectedDate?: string | null;
  status: 'OPEN' | 'RECEIVED';
  receivedAmount?: number | null;
  receivedAt?: string | null;
  note?: string | null;
  /** nota de comissão que trouxe o valor real deste processo (Fabio 14/11) */
  noteId?: string | null;
  /** estimativa pela % antes da nota */
  estimatedAmount?: number | null;
  rateLocked?: boolean;
  createdAt: string;
}

/** Nota de comissão: NF ou demonstrativo do banco com um ou vários processos (Fabio 14/11). */
export interface CommissionNote {
  id: string;
  payer: string;
  number?: string | null;
  issueDate?: string | null;
  /** valor bruto da nota */
  totalAmount: number;
  /** impostos retidos na nota (saem do que cai na conta) */
  retainedAmount?: number;
  /** líquido que cai na conta */
  netAmount?: number | null;
  /** impostos da nota não retidos (ex.: ISS) — a A&F paga depois */
  taxesToPay?: number;
  taxes?: Record<string, number | boolean | null> | null;
  docType?: 'NFSE' | 'DEMONSTRATIVO' | null;
  driveLink?: string | null;
  drivePath?: string | null;
  fileName?: string | null;
  fileMime?: string | null;
  status: 'DRAFT' | 'OPEN' | 'RECEIVED';
  receivedAt?: string | null;
  note?: string | null;
  aiRead?: { observacao?: string | null; itens?: Array<{ cliente: string; valor: number | null; candidatoId?: string | null }> } | null;
  createdAt: string;
  processos?: Array<{ id: string; leadId: string; leadName: string; product?: string | null; payer?: string | null; baseAmount: number; amount: number; estimatedAmount?: number | null; receivedAmount?: number | null }>;
}
export interface CommissionNoteCandidate { id: string; kind: 'PROVISION' | 'SUGGESTION'; leadId: string; cliente: string; produto: string | null; pagador: string | null; credito: number; estimado: number; etapa: string }
export interface LearnedRate { banco: string; bancoNome: string; produto: 'HE' | 'FH' | 'OUTRO'; pct: number; processos: number; notas: number; ultimaNota: string | null }

export interface ProvisionCandidate {
  id: string;
  name: string;
  stage: string;
  product: string | null;
  baseAmount: number;
  ratePct: number;
  payer: string | null;
  hasProvision: boolean;
}

export interface Note {
  id: string;
  content: string;
  type: NoteType;
  leadId: string;
  userId?: string;
  user?: Pick<User, 'id' | 'name'>;
  updatedAt: string;
  createdAt: string;
}

export type MsgStatus = 'SENT' | 'DELIVERED' | 'READ' | 'FAILED';

export interface MessageAttachment {
  id: string;
  fileName: string;
  mimeType: string;
  driveFileId?: string | null;
}

export interface Message {
  id: string;
  content: string;
  direction: Direction;
  channel: Channel;
  leadId: string;
  read: boolean;
  externalId?: string;
  status?: MsgStatus;
  statusError?: string | null;
  whatsappNumberId?: string | null;
  attachments?: MessageAttachment[];
  createdAt: string;
  /** Só canal EMAIL: quem mandou, pra quem e os anexos do e-mail original (Fabio 30/10). part null = anexo ainda sem endereço pra baixar. */
  email?: {
    fromName?: string | null; fromAddress?: string | null;
    to?: { name?: string | null; address?: string }[]; cc?: { name?: string | null; address?: string }[];
    attachments?: { part: string | null; filename: string; contentType?: string; size?: number }[];
  };
  /** Preenchido quando esta mensagem foi encaminhada de outra conversa. */
  forwardedFromLeadId?: string | null;
  forwardedFromLeadName?: string | null;
  /** Preenchido quando esta mensagem é um contato compartilhado no WhatsApp. */
  sharedContactName?: string | null;
  sharedContactPhone?: string | null;
  /** Preenchido quando esta mensagem é uma resposta com citação a outra. */
  replyToExternalId?: string | null;
  replyToContent?: string | null;
  replyToSender?: string | null;
  /** Menu de mensagem estilo WhatsApp — apagar/reagir/fixar/favoritar. */
  deleted?: boolean;
  reactions?: { emoji: string; fromMe: boolean; at: string }[] | null;
  pinned?: boolean;
  pinnedAt?: string | null;
  starred?: boolean;
  /** Preenchido só quando esta mensagem foi um template Meta enviado pela
   *  Inbox — permite reenviar o MESMO template (botão "Tentar de novo"). */
  templateName?: string | null;
  templateLanguage?: string | null;
  templateParams?: string[] | null;
  /** Preenchido quando esta mensagem representa uma ligação de voz (Calling
   *  API) — aparece como um card de ligação na conversa em vez de texto. */
  callWaCallId?: string | null;
  callStatus?: string | null;
  callDurationSec?: number | null;
}

export interface Conversation {
  id: string;
  name: string;
  contact?: Contact;
  messages: Message[];
  _count: { messages: number };
  updatedAt: string;
  isGroup?: boolean;
  /** Lead marcado como importante/prioridade — mesma estrela do Kanban. */
  starred?: boolean;
  whatsappNumberId?: string | null;
  whatsappNumber?: { id: string; label: string; phone?: string | null } | null;
  aiAutoReplyActive?: boolean;
  // getConversations() devolve o Lead inteiro (sem `select`) — customFields
  // vem junto mesmo sem estar listado aqui antes; usado na busca avançada da
  // Inbox (nome corrigido no card pode estar em participante_1/2, não em
  // contact.name — esse é só o nome que veio do perfil do WhatsApp).
  customFields?: Record<string, string> | null;
  // Todo número de WhatsApp que já mandou/recebeu alguma mensagem deste lead
  // (não só o último usado, que é o que whatsappNumberId guarda) — usado pra
  // um card aparecer em TODAS as abas de número que ele já passou, não só a
  // do contato mais recente.
  usedNumberIds?: string[];
  /** Setor do card (null = Caixa de Entrada) — abas por funil da Inbox. */
  pipeline?: { departmentId: string | null } | null;
  /** Recebeu o remarketing e ainda não respondeu — fica só na aba Remarketing da Inbox. */
  remarketing?: boolean;
}

export interface ReportSummary {
  totalRevenue: number;
  newLeads: number;
  conversionRate: number;
  totalLeads: number;
  monthlyRevenue: { month: string; revenue: number }[];
  /** Clientes que enviaram a documentação (Em contratação + Concluído) — a conversão. */
  docsSent?: number;
  docsSentMonth?: number;
  lost?: number;
  lostMonth?: number;
}

export interface ReportConversion {
  stages: { name: string; count: number; color: string }[];
  topAgents: { name: string; leads: number; revenue: number }[];
  weeklyData: { week: string; rate: number }[];
}
