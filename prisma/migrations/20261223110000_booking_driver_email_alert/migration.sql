ALTER TABLE "Booking"
  ADD COLUMN "driverEmailAlertSentAt" TIMESTAMP(3),
  ADD COLUMN "driverEmailAlertRecipientCount" INTEGER,
  ADD COLUMN "driverEmailAlertProvince" TEXT;
