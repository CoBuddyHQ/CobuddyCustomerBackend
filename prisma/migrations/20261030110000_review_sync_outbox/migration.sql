ALTER TABLE "customer_reviews"
  ADD COLUMN "companionSyncedAt" TIMESTAMP(3),
  ADD COLUMN "adminSyncedAt" TIMESTAMP(3),
  ADD COLUMN "companionSyncAttemptedAt" TIMESTAMP(3),
  ADD COLUMN "adminSyncAttemptedAt" TIMESTAMP(3);

CREATE INDEX "customer_reviews_sync_pending_idx"
  ON "customer_reviews" ("createdAt")
  WHERE "companionSyncedAt" IS NULL OR "adminSyncedAt" IS NULL;
