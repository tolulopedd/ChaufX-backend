-- A guest is represented by a temporary customer account, so customerId alone
-- cannot prevent the same person from claiming a first-ride offer repeatedly.
ALTER TABLE "FirstRidePromotionRedemption" ADD COLUMN "guestEmail" TEXT;

-- Preserve the redemption history of existing guest bookings. If legacy data
-- contains more than one redemption for an email, retain the earliest one as
-- the eligibility record and leave later duplicates unkeyed.
WITH ranked_guest_redemptions AS (
  SELECT
    redemption."id",
    LOWER(guest."email") AS "email",
    ROW_NUMBER() OVER (
      PARTITION BY redemption."configId", LOWER(guest."email")
      ORDER BY redemption."createdAt" ASC, redemption."id" ASC
    ) AS "rank"
  FROM "FirstRidePromotionRedemption" redemption
  INNER JOIN "GuestBooking" guest ON guest."bookingId" = redemption."bookingId"
  WHERE redemption."status" IN ('RESERVED', 'REDEEMED')
)
UPDATE "FirstRidePromotionRedemption" redemption
SET "guestEmail" = ranked."email"
FROM ranked_guest_redemptions ranked
WHERE redemption."id" = ranked."id" AND ranked."rank" = 1;

-- NULL guestEmail values are for registered customers and remain unrestricted
-- by this key. A guest email can have one active or redeemed offer per promo.
CREATE UNIQUE INDEX "FirstRidePromotionRedemption_configId_guestEmail_key"
ON "FirstRidePromotionRedemption"("configId", "guestEmail");
