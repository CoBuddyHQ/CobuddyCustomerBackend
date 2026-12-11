CREATE TABLE IF NOT EXISTS "customer_uploads" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "originalName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "isPrivate" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_uploads_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "customer_uploads_filename_key" ON "customer_uploads"("filename");

CREATE INDEX IF NOT EXISTS "customer_uploads_customerId_idx" ON "customer_uploads"("customerId");

DO $$
BEGIN
    ALTER TABLE "customer_uploads"
    ADD CONSTRAINT "customer_uploads_customerId_fkey"
    FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;
