import 'dotenv/config';
import { installProcessGuards } from './lib/process-guards';
installProcessGuards(); // antes de tudo: erro de banco/rede momentâneo não derruba mais o servidor
import { installAnthropicSafeFetch } from './lib/anthropic-safe-fetch';
installAnthropicSafeFetch(); // corpo pra Anthropic sem metade de emoji (HTTP 400 silencioso)
import express from 'express';
import http from 'http';
import cors from 'cors';
import { setupWebSocket } from './websocket';
import { startMessageWorker } from './workers/message.worker';
import { probeUdpEgress } from './services/ai-call-bridge.service';

import authRoutes from './routes/auth';
import leadRoutes from './routes/leads';
import contactRoutes from './routes/contacts';
import messageRoutes from './routes/messages';
import taskRoutes from './routes/tasks';
import pipelineRoutes from './routes/pipelines';
import reportRoutes from './routes/reports';
import webhookRoutes from './routes/webhooks';
import settingsRoutes from './routes/settings';
import fieldRoutes from './routes/fields';
import noteRoutes from './routes/notes';
import userRoutes from './routes/users';
import aiRoutes from './routes/ai';
import knowledgeRoutes from './routes/knowledge';
import financeRoutes from './routes/finance';
import googleRoutes from './routes/google';
import dashboardNoteRoutes from './routes/dashboard-notes';
import importRoutes from './routes/import';
import messageTemplateRoutes from './routes/message-templates';
import custasRoutes from './routes/custas';
import departmentRoutes from './routes/departments';
import automationRoutes from './routes/automations';
import pushRoutes from './routes/push';
import activityRoutes from './routes/activity';
import notificationRoutes from './routes/notifications';
import { setNotificationIo } from './services/notification.service';
import callRoutes from './routes/calls';
import aiQuestionRoutes from './routes/ai-questions';
import remarketingRoutes from './routes/remarketing';
import creditAnalysisRoutes from './routes/credit-analysis';
import certidaoRoutes from './routes/certidoes';
import itbiRoutes from './routes/itbi';
import caixaCadastroRoutes from './routes/caixa-cadastro';
import vistoriaCaixaRoutes from './routes/vistoria-caixa';
import simulacaoCaixaRoutes from './routes/simulacao-caixa';
import siopiPropostaRoutes from './routes/siopi-proposta';
import laudoCaixaRoutes from './routes/laudo-caixa';
import caixaCodigoQrRoutes from './routes/caixa-codigo-qr';
import vistoriaRoutes from './routes/vistorias';
import certidoesPessoaisRoutes from './routes/certidoes-pessoais';
import supervisionRoutes from './routes/supervision';
import { processWeeklySupervision } from './services/supervision.service';
import { processDriveLifecycle, ligarPastaNaHora } from './services/drive-lifecycle.service';
import automationMetricsRoutes from './routes/automation-metrics';
import costsRoutes from './routes/costs';
import emailRoutes from './routes/email';
import assistantRoutes from './routes/assistant';
import { syncAllEmailAccounts, probeMailEgress } from './services/email-inbox.service';
import { checkInactivityAutomations, processDeferredAutomations } from './services/automation.service';
import { organizeReceivedDocsLeads } from './services/received-docs.service';
import { processRemarketing } from './services/remarketing.service';
import { processVendaFutura } from './services/venda-futura.service';
import { processTaskReminders } from './services/task-reminders.service';
import { processLearningReview } from './services/learning-review.service';
import { backfillVoiceTranscripts } from './services/speech-to-text.service';
import { processApprovalNotices, processApprovalReminders, processScheduledNotices } from './services/approval-notice.service';
import { processCreditAutomation } from './services/credit-auto.service';
import { setWhatsAppAlertIo, checkWhatsAppHealth } from './services/whatsapp-alert.service';
import { autoMergeDuplicatesByPhone } from './services/lead.service';
import { configureWebPush } from './services/push.service';
import { archiveOldAttachmentsAllAccounts } from './services/google.service';
import { syncAllKnowledgeBases } from './services/knowledge.service';
import { generateRecurringTransactions } from './routes/finance';

const app = express();
const httpServer = http.createServer(app);

const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map(o => o.trim()).filter(Boolean);
app.use(cors({
  origin: (origin, cb) => {
    if (!origin) return cb(null, true);
    if (origin.endsWith('.netlify.app')) return cb(null, true);
    if (origin.endsWith('.pages.dev')) return cb(null, true);
    // Cobre qualquer subdomínio (crm., www.) E o domínio raiz sem "www" —
    // o site institucional roda em https://aefsolucoesfinanceiras.com.br
    // (sem www), que "endsWith" sozinho não cobria (achado ao configurar o
    // envio dos simuladores pro webhook de captação de lead).
    if (origin === 'https://aefsolucoesfinanceiras.com.br' || origin.endsWith('.aefsolucoesfinanceiras.com.br')) return cb(null, true);
    if (allowedOrigins.length === 0 || allowedOrigins.some(o => origin.startsWith(o))) return cb(null, true);
    cb(new Error('Not allowed by CORS'));
  },
  credentials: true,
}));
// Limite elevado para permitir envio de documentos/imagens em base64 pela Inbox
// verify: guarda o corpo cru do webhook do WhatsApp pra conferir a assinatura da Meta (X-Hub-Signature-256) — ver routes/webhooks.ts.
app.use(express.json({ limit: '30mb', verify: (req, _res, buf) => { if ((req as any).originalUrl?.startsWith('/api/webhooks/whatsapp')) (req as any).rawBody = buf; } }));

const io = setupWebSocket(httpServer);
app.set('io', io);
setNotificationIo(io); // aviso fantasma + sineta (notification.service)

app.use('/api/auth', authRoutes);
app.use('/api/leads', leadRoutes);
app.use('/api/contacts', contactRoutes);
app.use('/api/messages', messageRoutes);
app.use('/api/tasks', taskRoutes);
app.use('/api/pipelines', pipelineRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/webhooks', webhookRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/fields', fieldRoutes);
app.use('/api/notes', noteRoutes);
app.use('/api/users', userRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/knowledge', knowledgeRoutes);
app.use('/api/finance', financeRoutes);
app.use('/api/google', googleRoutes);
app.use('/api/dashboard-notes', dashboardNoteRoutes);
app.use('/api/import', importRoutes);
app.use('/api/message-templates', messageTemplateRoutes);
app.use('/api/custas', custasRoutes);
app.use('/api/departments', departmentRoutes);
app.use('/api/automations', automationRoutes);
app.use('/api/push', pushRoutes);
app.use('/api/activity', activityRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/calls', callRoutes);
app.use('/api/ai-questions', aiQuestionRoutes);
app.use('/api/remarketing', remarketingRoutes);
app.use('/api/credit-analysis', creditAnalysisRoutes);
app.use('/api/certidoes', certidaoRoutes);
app.use('/api/itbi', itbiRoutes);
app.use('/api/caixa-cadastro', caixaCadastroRoutes);
app.use('/api/vistoria-caixa', vistoriaCaixaRoutes);
app.use('/api/simulacao-caixa', simulacaoCaixaRoutes);
app.use('/api/siopi-proposta', siopiPropostaRoutes);
app.use('/api/laudo-caixa', laudoCaixaRoutes);
app.use('/api/caixa-codigo-qr', caixaCodigoQrRoutes);
app.use('/api/vistorias', vistoriaRoutes);
app.use('/api/certidoes-pessoais', certidoesPessoaisRoutes);
app.use('/api/supervision', supervisionRoutes);
app.use('/api/automation-metrics', automationMetricsRoutes);
app.use('/api/costs', costsRoutes);
app.use('/api/email', emailRoutes);
app.use('/api/assistant', assistantRoutes);

configureWebPush();

app.get('/health', (_, res) => res.json({ status: 'ok', version: '2.0.0', features: ['whatsapp', 'settings'] }));

// Nome da empresa desta cópia do CRM pras telas de antes do login (plano do piloto 23/11) — público, só nome e selo; sem nada gravado, vem vazio.
app.get('/api/empresa-publica', async (_req, res) => {
  const { dadosDaContaPrincipal } = require('./lib/empresa') as typeof import('./lib/empresa');
  const e = await dadosDaContaPrincipal().catch(() => null);
  res.json({ nome: e?.nome || '', nomeCurto: e?.nomeCurto || '', marca: e?.marca || '' });
});

// Política de Privacidade — URL pública para uso no Meta Developer Console
app.get('/privacidade', (_, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <title>Política de Privacidade — A&F Soluções Financeiras</title>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#1e293b;background:#f8fafc}
    .container{max-width:760px;margin:0 auto;padding:48px 24px}
    .logo{display:flex;align-items:center;gap:12px;margin-bottom:40px}
    .logo-icon{width:44px;height:44px;background:linear-gradient(135deg,#1e3a5f,#2d6a9f);border-radius:10px;display:flex;align-items:center;justify-content:center;color:#fff;font-weight:900;font-size:18px}
    h1{font-size:28px;font-weight:700;color:#1e3a5f;margin-bottom:8px}
    .sub{color:#64748b;font-size:14px;margin-bottom:36px}
    .card{background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:32px;margin-bottom:24px}
    h2{font-size:17px;font-weight:700;color:#1e3a5f;margin-bottom:12px}
    p,li{font-size:14px;color:#475569;line-height:1.7;margin-bottom:8px}
    ul{padding-left:20px}
    .footer{text-align:center;color:#94a3b8;font-size:13px;margin-top:40px}
    a{color:#2d6a9f}
  </style>
</head>
<body>
<div class="container">
  <div class="logo">
    <div class="logo-icon">A&amp;F</div>
    <span style="font-size:20px;font-weight:700;color:#1e3a5f">A&amp;F Soluções Financeiras</span>
  </div>
  <h1>Política de Privacidade</h1>
  <p class="sub">Última atualização: maio de 2026</p>

  <div class="card">
    <h2>1. Quem somos</h2>
    <p>A <strong>A&amp;F Soluções Financeiras</strong> é especializada em crédito imobiliário e financiamentos. Esta política descreve como coletamos, usamos e protegemos seus dados em conformidade com a LGPD (Lei nº 13.709/2018).</p>
    <p>Contato: <a href="mailto:credimobcc@gmail.com">credimobcc@gmail.com</a></p>
  </div>

  <div class="card">
    <h2>2. Dados coletados</h2>
    <ul>
      <li>Nome completo e CPF</li>
      <li>Número de telefone e e-mail</li>
      <li>Data de nascimento e renda mensal</li>
      <li>Informações sobre imóvel de interesse</li>
      <li>Mensagens trocadas via WhatsApp e outros canais</li>
    </ul>
  </div>

  <div class="card">
    <h2>3. Finalidade</h2>
    <ul>
      <li>Análise de crédito e viabilidade de financiamento</li>
      <li>Comunicação sobre propostas e negociações</li>
      <li>Cumprimento de obrigações legais e regulatórias</li>
    </ul>
  </div>

  <div class="card">
    <h2>4. Compartilhamento</h2>
    <p>Não vendemos seus dados. Compartilhamos apenas com instituições financeiras parceiras (para análise de crédito), órgãos reguladores (quando exigido por lei) e parceiros de tecnologia sob contrato de confidencialidade.</p>
  </div>

  <div class="card">
    <h2>5. Segurança</h2>
    <p>Dados armazenados em servidores seguros com criptografia. Adotamos medidas técnicas para proteger suas informações contra acesso não autorizado.</p>
  </div>

  <div class="card">
    <h2>6. Seus direitos (LGPD)</h2>
    <ul>
      <li>Acessar, corrigir ou excluir seus dados</li>
      <li>Revogar consentimento a qualquer momento</li>
      <li>Solicitar portabilidade dos dados</li>
    </ul>
    <p style="margin-top:10px">Contato: <a href="mailto:credimobcc@gmail.com">credimobcc@gmail.com</a></p>
  </div>

  <div class="card">
    <h2>7. WhatsApp Business API</h2>
    <p>Utilizamos a API oficial do WhatsApp Business (Meta) para comunicação. As mensagens seguem as políticas da Meta disponíveis em <a href="https://www.whatsapp.com/legal/privacy-policy" target="_blank">whatsapp.com/legal</a>.</p>
  </div>

  <div class="footer">
    <p>&copy; 2026 A&amp;F Soluções Financeiras. Todos os direitos reservados.</p>
  </div>
</div>
</body>
</html>`);
});

// Handler de erro genérico — SEM isso, um erro não tratado (ex.: CORS
// rejeitando a origem) caía no handler padrão do Express, que devolve uma
// página HTML em vez de JSON. Todo cliente aqui (web, extensão) espera JSON;
// uma resposta HTML só quebra silenciosamente com "Unexpected token '<'".
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('[Erro não tratado]', err.message);
  if (res.headersSent) return;
  res.status(500).json({ error: err.message || 'Erro interno' });
});

const PORT = parseInt(process.env.PORT || '3001', 10);

try {
  startMessageWorker();
  console.log('[Worker] Message worker iniciado');
} catch (err) {
  console.warn('[Worker] Redis não disponível, worker desabilitado:', err);
}

httpServer.listen(PORT, () => {
  console.log(`🚀 API AF CRM rodando em http://localhost:${PORT}`);
  probeUdpEgress().catch(() => {});
  probeMailEgress().catch(() => {});
  setInterval(() => probeMailEgress().catch(() => {}), 30 * 60 * 1000); // reavalia (ex.: plano mudou)

  // Válvula de segurança do disco: arquiva no Drive só os anexos com 30+ dias,
  // numa pasta técnica separada — nunca mexe na organização manual do usuário.
  // Primeira rodada 10min após o boot (não compete com a restauração de sessões
  // acima); depois repete a cada 6h. Nunca derruba o processo se falhar.
  const SIX_HOURS = 6 * 60 * 60 * 1000;
  setTimeout(() => {
    archiveOldAttachmentsAllAccounts().catch((err) => console.error('[Drive] Arquivamento automático (boot):', err?.message));
    generateRecurringTransactions().catch((err) => console.error('[Financeiro] Lançamentos fixos (boot):', err?.message));
    setInterval(() => {
      archiveOldAttachmentsAllAccounts().catch((err) => console.error('[Drive] Arquivamento automático:', err?.message));
      generateRecurringTransactions().catch((err) => console.error('[Financeiro] Lançamentos fixos:', err?.message));
    }, SIX_HOURS);
  }, 10 * 60 * 1000);

  // Automações — gatilho de inatividade (é granularidade de dias, não faz
  // sentido pollar rápido). Escalonado 90s após o boot pra não competir com
  // a restauração de sessões.
  const AUTOMATION_INACTIVITY_POLL_MS = 15 * 60 * 1000;
  setTimeout(() => {
    checkInactivityAutomations(io).catch((err) => console.error('[Automation] Poll inatividade (boot):', err?.message));
    // Ações adiadas (ex.: boas-vindas 10 min depois): confere a cada 1 min.
    setInterval(() => processDeferredAutomations(io).catch((err) => console.error('[Automation] Ações adiadas:', err?.message)), 60 * 1000);
    setInterval(() => {
      checkInactivityAutomations(io).catch((err) => console.error('[Automation] Poll inatividade:', err?.message));
    }, AUTOMATION_INACTIVITY_POLL_MS);
  }, 90 * 1000);

  // Aviso vermelho se a Meta bloquear o envio (pagamento, conta restrita…): checa a saúde a cada 30 min.
  setWhatsAppAlertIo(io);
  setTimeout(() => {
    checkWhatsAppHealth().catch(() => {});
    setInterval(() => checkWhatsAppHealth().catch(() => {}), 30 * 60 * 1000);
  }, 4 * 60 * 1000);

  // Aviso de crédito aprovado (template) pra quem nunca falou no WhatsApp.
  setTimeout(() => {
    setInterval(() => {
      processApprovalNotices(io)
        .then(() => processApprovalReminders(io))
        .then(() => processScheduledNotices(io))
        .catch((err) => console.error('[Aprovação] Poll:', err?.message));
    }, 2 * 60 * 1000);
  }, 150 * 1000);

  // Análise automática de crédito (chave desligada por padrão): confere a proposta, pede as análises, roda no 2º participante e avisa o cliente.
  setTimeout(() => {
    setInterval(() => {
      processCreditAutomation(io).catch((err) => console.error('[Análise automática] Poll:', err?.message));
    }, 60 * 1000);
  }, 100 * 1000);

  // Remarketing por WhatsApp: manda as mensagens do rodízio que venceram
  // (só 9h–19h, seg–sáb, aos poucos) e encerra quem respondeu.
  setTimeout(() => {
    setInterval(() => {
      processRemarketing(io).catch((err) => console.error('[Remarketing] Poll:', err?.message));
    }, 60 * 1000);
  }, 2 * 60 * 1000);

  // Áudios de cliente que ficaram sem transcrição (ElevenLabs sem crédito): reprocessa 2 por rodada, a cada 2 min.
  setTimeout(() => {
    setInterval(() => { backfillVoiceTranscripts().catch((err) => console.error('[Transcrição] Poll:', err?.message)); }, 2 * 60 * 1000);
  }, 4 * 60 * 1000);

  // Push das tarefas na hora do vencimento (Fabio 22/10: "tarefas ou agendamentos em push") — só pro dono da tarefa.
  setTimeout(() => {
    // Supervisão de sexta (08h lista + push pro Fabio; 14h lembrete) e pasta do cliente acompanhando o status do card (Ganho → Concluídos/ano/mês, Perdido → Leads frios, reaberto → Leads ativos).
    setInterval(() => { processWeeklySupervision().catch((err) => console.error('[Supervisão] Poll:', err?.message)); }, 60 * 1000);
    setInterval(() => { processDriveLifecycle().catch((err) => console.error('[Pasta do card] Poll:', err?.message)); }, 5 * 60 * 1000);
    ligarPastaNaHora(); // e na hora em que o status do card muda (Fabio 10/11)
    setInterval(() => { processTaskReminders().catch((err) => console.error('[Tarefas] Lembretes:', err?.message)); }, 60 * 1000);
    // Certidão (Fabio 30/10): lembrete das 18h do PIX que vence hoje + PIX vencido refeito 1x — no servidor, sem depender do Chrome da extensão.
    setInterval(() => { (require('./services/certidao.service') as typeof import('./services/certidao.service')).processCertidaoPix((require('./lib/prisma') as typeof import('./lib/prisma')).prisma as any, io as any).catch((err: any) => console.error('[Certidão] PIX:', err?.message)); }, 5 * 60 * 1000);
  }, 90 * 1000);

  // Aprendizado por conversa (Fabio 22/10): conversas relevantes da IA/equipe viram aviso em push pro administrador responder e a IA aprender.
  setTimeout(() => {
    setInterval(() => { processLearningReview(io).catch((err) => console.error('[Aprendizado] Poll:', err?.message)); }, 10 * 60 * 1000);
  }, 6 * 60 * 1000);

  // Ligação conversada que ficou como "perdida" (desligar pelo CRM + aviso atrasado da Meta, Fabio 06/11): volta pra encerrada com a duração.
  setTimeout(() => {
    (require('./services/whatsapp-calling.service') as typeof import('./services/whatsapp-calling.service')).repairHungUpCallsMarkedMissed().catch((err: any) => console.error('[Calling] Reparo:', err?.message));
  }, 60 * 1000);

  // Resposta da IA cortada pelo reinício (Fabio 08/11, Deyvede): 90 s depois de subir — o servidor antigo já parou — responde quem ficou sem resposta.
  setTimeout(() => {
    (require('./services/whatsapp.service') as typeof import('./services/whatsapp.service')).retomarRespostasInterrompidas(io).catch((err: any) => console.error('[IA] Retomada após reinício:', err?.message));
  }, 90 * 1000);

  // Resposta da IA que a API da Anthropic recusou (fora/sobrecarregada — Fabio 13/11, Marcos): tenta de novo a cada 3 min, por até 30 min.
  setTimeout(() => {
    setInterval(() => {
      (require('./services/whatsapp.service') as typeof import('./services/whatsapp.service')).retomarRespostasSemApi(io).catch((err: any) => console.error('[IA] Retomada sem API:', err?.message));
    }, 2 * 60 * 1000);
  }, 2 * 60 * 1000);

  // .zip do cliente aberto pela metade quando o servidor reiniciou (Fabio 12/11): 2 min depois de subir, abre de novo — não duplica o que já foi anexado.
  setTimeout(() => {
    (require('./services/zip-attachment.service') as typeof import('./services/zip-attachment.service')).retomarZipsInterrompidos(io).catch((err: any) => console.error('[Zip] Retomada após reinício:', err?.message));
  }, 120 * 1000);

  // Conferência de documentos cortada pelo reinício (Fabio 12/11): 150 s depois de subir — o servidor antigo já parou —, roda de novo (a leitura já feita foi guardada).
  setTimeout(() => {
    (require('./services/docs-check-resume.service') as typeof import('./services/docs-check-resume.service')).retomarConferenciasInterrompidas(io).catch((err: any) => console.error('[Docs] Retomada após reinício:', err?.message));
  }, 150 * 1000);

  // WhatsApp por QR só pra receber o código do simulador da CAIXA (Fabio 12/11): reconecta quem já escaneou.
  setTimeout(() => {
    (require('./services/caixa-codigo-qr.service') as typeof import('./services/caixa-codigo-qr.service')).retomarQrNoBoot().catch((err: any) => console.error('[QR código CAIXA] boot:', err?.message));
  }, 20 * 1000);

  // Vistoria CAIXA pelo SIOPI (Fabio 06/11): contato da vistoria chegou → fila da extensão; extensão que sumiu no meio → volta pra fila.
  setTimeout(() => {
    const rodar = () => (require('./services/vistoria-caixa.service') as typeof import('./services/vistoria-caixa.service')).processVistoriaCaixa(io as any).catch((err: any) => console.error('[Vistoria CAIXA] Poll:', err?.message));
    rodar();
    setInterval(rodar, 2 * 60 * 1000);
  }, 3 * 60 * 1000);

  // Feedback do processo concluído (Fabio 14/11): card marcado Ganho → no dia seguinte, 09h–21h, o template de feedback (uma vez por card).
  setTimeout(() => {
    const rodar = () => (require('./services/feedback-concluido.service') as typeof import('./services/feedback-concluido.service')).processFeedbackConcluido(io as any).catch((err: any) => console.error('[Feedback] Poll:', err?.message));
    rodar();
    setInterval(rodar, 10 * 60 * 1000);
  }, 6 * 60 * 1000);

  // Pedido de vistoria armado pelo botão sem o contato confirmado (Fabio 14/11): o contato chegou (resposta do cliente ou a equipe preencheu) → o pedido sai com ele.
  setTimeout(() => {
    const rodar = () => (require('./services/vistoria-contato.service') as typeof import('./services/vistoria-contato.service')).processVistoriasArmadas(io as any).catch((err: any) => console.error('[Vistoria armada] Poll:', err?.message));
    rodar();
    setInterval(rodar, 2 * 60 * 1000);
  }, 3 * 60 * 1000);

  // Santander em análise manual (Fabio 13/11, Claudemir): pedido de documentos segurado sai dentro do horário e, com tudo recebido, os documentos vão por e-mail à Letícia.
  setTimeout(() => {
    const rodar = () => (require('./services/santander-manual.service') as typeof import('./services/santander-manual.service')).processSantanderManual(io as any).catch((err: any) => console.error('[Santander manual] Poll:', err?.message));
    rodar();
    setInterval(rodar, 5 * 60 * 1000);
  }, 4 * 60 * 1000);

  // Gênero dos participantes (Fabio 06/11): "Gênero"/"Gênero 2" vazios ganham Feminino/Masculino pela proposta ou pelo primeiro nome (nunca por cima da equipe).
  setTimeout(() => {
    const varrer = () => (require('./services/genero.service') as typeof import('./services/genero.service')).varrerGenero(io as any).catch((err: any) => console.error('[Gênero] Poll:', err?.message));
    varrer();
    setInterval(varrer, 10 * 60 * 1000);
  }, 5 * 60 * 1000);

  // Finalidade do imóvel (Fabio 06/11): card mexido com a Finalidade vazia ganha Residencial/Apartamento/Terreno/Construção/Comercial/Sala/Loja/Galpão pela proposta e documentos.
  setTimeout(() => {
    const varrer = () => (require('./services/finalidade-imovel.service') as typeof import('./services/finalidade-imovel.service')).varrerFinalidade(io as any).catch((err: any) => console.error('[Finalidade] Poll:', err?.message));
    varrer();
    setInterval(varrer, 10 * 60 * 1000);
  }, 4 * 60 * 1000);

  // Venda Futura com data (Fabio 16/10): manda a retomada no dia combinado com o cliente e depois de 30 em 30 dias, até ele responder.
  setTimeout(() => {
    setInterval(() => {
      processVendaFutura(io).catch((err) => console.error('[Venda Futura] Poll:', err?.message));
    }, 60 * 1000);
  }, 3 * 60 * 1000);


  // Caixa de e-mail do CRM: busca e-mails novos (IMAP) de todas as caixas
  // conectadas — a da empresa e as pessoais. E-mail de cliente conhecido
  // também cai na conversa do card.
  setTimeout(() => {
    (require('./services/email-bounce.service') as typeof import('./services/email-bounce.service')).importarDevolucoes().catch((err) => console.error('[Devolução e-mail] Importar:', err?.message));
    syncAllEmailAccounts(io).catch((err) => console.error('[E-mail] Poll (boot):', err?.message));
    setInterval(() => {
      syncAllEmailAccounts(io).catch((err) => console.error('[E-mail] Poll:', err?.message));
    }, 60 * 1000);
  }, 75 * 1000);

  // Arquivos incluídos na pasta do Drive por FORA da conversa (Fabio 16/11): viram anexo e entram na leitura de documentos — drive-de-fora.service.
  setTimeout(() => {
    const { vigiarPastasDeFora } = require('./services/drive-de-fora.service') as typeof import('./services/drive-de-fora.service');
    vigiarPastasDeFora(io).catch((err) => console.error('[Drive de fora] Poll (boot):', err?.message));
    setInterval(() => { vigiarPastasDeFora(io).catch((err) => console.error('[Drive de fora] Poll:', err?.message)); }, 15 * 60 * 1000);
  }, 4 * 60 * 1000);

  // Card que entrou em "Documentação Recebida": organiza a pasta do cliente
  // no Drive (LEADS ATIVOS do setor) e grava o link no card.
  setTimeout(() => {
    organizeReceivedDocsLeads().catch((err) => console.error('[DocsRecebidos] Poll (boot):', err?.message));
    setInterval(() => {
      organizeReceivedDocsLeads().catch((err) => console.error('[DocsRecebidos] Poll:', err?.message));
    }, 2 * 60 * 1000);
  }, 2 * 60 * 1000);

  // Unificação automática de leads duplicados por TELEFONE (pedido real:
  // campanha cria o 1º card pelo webhook do site, cliente preenche a
  // proposta e manda pelo WhatsApp, criava um 2º card — causa raiz já
  // corrigida em whatsapp.service.ts, isso aqui é a rede de segurança pra
  // qualquer duplicata que ainda escapar). Mesma cadência do poll de
  // inatividade, escalonado mais 30s pra não competir no boot.
  const AUTO_MERGE_PHONE_POLL_MS = 5 * 60 * 1000; // (era 15 min; agora também junta por CPF e e-mail)
  setTimeout(() => {
    autoMergeDuplicatesByPhone(io).catch((err) => console.error('[Auto-merge telefone] Poll (boot):', err?.message));
    setInterval(() => {
      autoMergeDuplicatesByPhone(io).catch((err) => console.error('[Auto-merge telefone] Poll:', err?.message));
    }, AUTO_MERGE_PHONE_POLL_MS);
  }, 120 * 1000);

  // Base de Conhecimento: sincroniza sozinha a cada 15min, sem precisar
  // clicar em "Sincronizar" toda vez que alguém sobe um arquivo novo na
  // pasta do Drive — pedido do usuário. syncKnowledgeBase já é idempotente
  // (pula arquivo que não mudou), então rodar em intervalo é barato.
  const KNOWLEDGE_SYNC_MS = 15 * 60 * 1000;
  setTimeout(() => {
    syncAllKnowledgeBases().catch((err) => console.error('[Base de Conhecimento] Sync automático (boot):', err?.message));
    setInterval(() => {
      syncAllKnowledgeBases().catch((err) => console.error('[Base de Conhecimento] Sync automático:', err?.message));
    }, KNOWLEDGE_SYNC_MS);
  }, 3 * 60 * 1000);
});
