-- A delivered card copy whose edit to the current state of its case was
-- refused by Telegram. The hourly batch retries the edit until it succeeds.
-- Additive: existing copies start as up to date.

-- AlterTable
ALTER TABLE "case_cards" ADD COLUMN     "refresh_pending" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE INDEX "case_cards_refresh_pending_idx" ON "case_cards"("refresh_pending");
