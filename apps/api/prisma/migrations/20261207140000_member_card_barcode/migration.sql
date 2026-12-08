-- Código de barras da carteirinha física (ITF de 12 dígitos do sistema antigo). Não é o número impresso:
-- a carteirinha 006206.02 traz no código de barras 088000950740. Só dígitos.
ALTER TABLE "members" ADD COLUMN "cardBarcode" TEXT;
CREATE UNIQUE INDEX "members_cardBarcode_key" ON "members"("cardBarcode");
