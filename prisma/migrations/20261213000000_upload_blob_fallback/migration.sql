-- Idempotent fallback binary column so uploaded media survives ephemeral container restarts
ALTER TABLE "customer_uploads"
  ADD COLUMN IF NOT EXISTS "size" INTEGER,
  ADD COLUMN IF NOT EXISTS "data" BYTEA;
