-- Existing notifications remain silent. Only new successful pushes arm reminders.
ALTER TABLE "Notification"
  ADD COLUMN "nextBookingReminderAt" TIMESTAMP(3),
  ADD COLUMN "bookingReminderUntil" TIMESTAMP(3);
CREATE INDEX "Notification_nextBookingReminderAt_idx" ON "Notification"("nextBookingReminderAt");
