-- Imagem do cabeçalho dos templates da Meta (Fabio 17/12: template com imagem pro remarketing).
CREATE TABLE "WhatsAppTemplateImage" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "templateName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "data" BYTEA NOT NULL,
    "mediaId" TEXT,
    "mediaPhoneNumberId" TEXT,
    "mediaIdAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "WhatsAppTemplateImage_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "WhatsAppTemplateImage_accountId_templateName_key" ON "WhatsAppTemplateImage"("accountId", "templateName");
