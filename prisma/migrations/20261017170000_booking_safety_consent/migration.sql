ALTER TABLE "customer_bookings"
ADD COLUMN "safetyAcknowledged" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "customer_bookings"
ALTER COLUMN "isApproved" SET DEFAULT false;

UPDATE "customer_bookings"
SET "isApproved" = false;
