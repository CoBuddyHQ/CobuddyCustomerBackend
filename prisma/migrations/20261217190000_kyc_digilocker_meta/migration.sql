-- Additive nullable JSONB column for Cashfree DigiLocker verification metadata
-- (Stores reference/status flags only; never raw Aadhaar numbers, OTPs, or photos.)
ALTER TABLE "customer_kyc" ADD COLUMN IF NOT EXISTS "digilockerMeta" JSONB;
