import type { BookingCancellation } from "@prisma/client";
import { env } from "../../config/env.js";

type Refund = { id: string; amount: number; currency: string; payment_intent: string; status: string;
  metadata?: { cancellation?: string } };

async function stripe(path: string, key?: string, body?: URLSearchParams) {
  if (!env.STRIPE_SECRET_KEY) throw new Error("Refund provider unavailable");
  const result = await fetch("https://api.stripe.com/v1/" + path, {
    method: body ? "POST" : "GET", signal: AbortSignal.timeout(10000),
    headers: { Authorization: "Bearer " + env.STRIPE_SECRET_KEY, ...(key ? { "Idempotency-Key": key } : {}) }, body
  });
  if (!result.ok) throw new Error("Refund provider returned an error");
  return result.json();
}

// Recover a lost response even after Stripe's idempotency cache expires.
// Never add another refund on top of an unexplained adjustment.
export async function reconcileRefund(job: BookingCancellation) {
  const review = { state: "MANUAL_REVIEW" as const };
  if (!job.intentId || job.refundCents <= 0) return review;
  const intent = encodeURIComponent(job.intentId);
  let refund: Refund;
  if (job.refundId) {
    refund = await stripe("refunds/" + encodeURIComponent(job.refundId));
  } else {
    const payment = await stripe("payment_intents/" + intent);
    if (payment.id !== job.intentId || payment.status !== "succeeded" ||
      payment.amount_received !== job.amountCents || payment.currency !== job.currency.toLowerCase()) return review;
    const existing = await stripe("refunds?payment_intent=" + intent + "&limit=100");
    if (!Array.isArray(existing.data) || existing.has_more || existing.data.length > 1) return review;
    refund = existing.data[0] ?? await stripe("refunds", "booking-cancel-" + job.paymentId, new URLSearchParams({
      payment_intent: job.intentId, amount: String(job.refundCents), "metadata[cancellation]": job.bookingId
    }));
  }
  if (!refund?.id || refund.metadata?.cancellation !== job.bookingId || refund.payment_intent !== job.intentId ||
      refund.amount !== job.refundCents || refund.currency !== job.currency.toLowerCase() ||
      (job.refundId && job.refundId !== refund.id)) return review;
  const state = refund.status === "succeeded" ? "SUCCEEDED" :
    ["failed", "canceled"].includes(refund.status) ? "FAILED" :
    refund.status === "pending" ? "REFUND_PENDING" : "MANUAL_REVIEW";
  return { state, refundId: refund.id } as const;
}
