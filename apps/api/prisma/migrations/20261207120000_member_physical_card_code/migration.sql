-- Número da carteirinha física (sistema antigo), só dígitos; ex.: 006206.02 -> 00620602
ALTER TYPE "AccessMethod" ADD VALUE IF NOT EXISTS 'PHYSICAL_CARD';
ALTER TABLE "members" ADD COLUMN "cardCode" TEXT;
CREATE UNIQUE INDEX "members_cardCode_key" ON "members"("cardCode");
