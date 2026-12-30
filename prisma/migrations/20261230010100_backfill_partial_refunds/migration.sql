-- Apply only after the enum change commits. Preserve the original captured amount.
UPDATE "Payment" AS p
SET "status" = 'PARTIALLY_REFUNDED', "updatedAt" = CURRENT_TIMESTAMP
FROM "BookingCancellation" AS c
WHERE c."paymentId" = p.id AND c."bookingId" = p."bookingId"
  AND c.state = 'SUCCEEDED' AND c."refundId" IS NOT NULL
  AND c."feeCents" > 0 AND c."refundCents" > 0
  AND c."refundCents" + c."feeCents" = c."amountCents"
  AND p.status IN ('CAPTURED', 'RECORDED');
