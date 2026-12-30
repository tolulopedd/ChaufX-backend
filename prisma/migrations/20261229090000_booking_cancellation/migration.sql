-- Existing payments require review before any automated historical refund.
ALTER TABLE "Booking" ADD COLUMN "automaticResolution" BOOLEAN NOT NULL DEFAULT false,
 ADD COLUMN "acceptanceLeaseUntil" TIMESTAMP(3),
 ADD COLUMN "overnight" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Booking" ALTER COLUMN "automaticResolution" SET DEFAULT true;
CREATE TYPE "CancellationState" AS ENUM ('VERIFYING','REFUND_PENDING','MANUAL_REVIEW','FAILED','SUCCEEDED','CLOSED');
CREATE TABLE "BookingCancellation" (
 "bookingId" TEXT PRIMARY KEY REFERENCES "Booking"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
 "reason" TEXT NOT NULL, "actorId" TEXT,
 "state" "CancellationState" NOT NULL DEFAULT 'VERIFYING',
 "paymentId" TEXT, "intentId" TEXT, "amountCents" INTEGER NOT NULL,
 "feeCents" INTEGER NOT NULL, "refundCents" INTEGER NOT NULL DEFAULT 0,
 "currency" TEXT NOT NULL, "refundId" TEXT,
 "attempts" INTEGER NOT NULL DEFAULT 0,
 "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "BookingCancellation_refundId_key" ON "BookingCancellation"("refundId");
CREATE INDEX "BookingCancellation_state_nextAttemptAt_idx" ON "BookingCancellation"("state","nextAttemptAt");
