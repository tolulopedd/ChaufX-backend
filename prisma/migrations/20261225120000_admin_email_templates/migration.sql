CREATE TABLE "AdminEmailTemplate" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "name" TEXT NOT NULL,
  "audience" "UserRole" NOT NULL CHECK ("audience" IN ('DRIVER', 'CUSTOMER')),
  "subject" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "AdminEmailTemplate_audience_name_key" ON "AdminEmailTemplate"("audience", "name");

INSERT INTO "AdminEmailTemplate" ("id", "name", "audience", "subject", "body", "updatedAt")
VALUES ('pending-booking', 'Pending booking reminder', 'DRIVER', 'A booking is waiting for a driver',
$$Hello,

Please sign in to the ChaufX Driver app to review a pending booking. If it’s still available and fits your schedule, you can accept it in the app.

Thank you,
ChaufX Team$$, CURRENT_TIMESTAMP);
