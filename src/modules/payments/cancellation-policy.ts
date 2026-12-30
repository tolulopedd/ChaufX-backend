import type { Booking, Payment } from "@prisma/client";

export type Reason = "CUSTOMER" | "NO_DRIVER" | "OPERATOR";
type PolicyBooking = Pick<Booking, "scheduledStartAt" | "acceptedAt" | "assignedDriverId" | "expectedDurationMinutes" | "overnight">;

export function cancellationCutoffHours(booking: Pick<Booking, "overnight" | "expectedDurationMinutes">) {
  return booking.overnight || booking.expectedDurationMinutes >= 1440 ? 48 : 1;
}

export function cancellationFee(booking: PolicyBooking, reason: Reason, amountCents: number, now: Date) {
  if (reason !== "CUSTOMER" || !booking.assignedDriverId || !booking.acceptedAt) return 0;
  const cutoffHours = cancellationCutoffHours(booking);
  return booking.scheduledStartAt.getTime() - now.getTime() < cutoffHours * 3600000
    ? Math.round(amountCents / 2) : 0;
}

export function cancellationQuote(booking: PolicyBooking & { payment: Payment | null }, reason: Reason, now: Date) {
  const p = booking.payment;
  const paid = p?.status === "CAPTURED" || p?.status === "RECORDED";
  const amountCents = paid ? Math.round((p.capturedAmount ?? p.amount) * 100) : 0;
  const feeCents = cancellationFee(booking, reason, amountCents, now);
  const refundCents = amountCents - feeCents;
  const currency = p?.currency ?? "CAD";
  const money = (value: number) => currency + " " + (value / 100).toFixed(2);
  const message = paid
    ? "Cancellation fee " + money(feeCents) + ". Refund due " + money(refundCents) + "."
    : "No cancellation fee. Any card hold will be released once verified.";
  return { amountCents, currency, feeCents, refundCents, message };
}
