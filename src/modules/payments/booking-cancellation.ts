import type { Booking, BookingCancellation, Payment, Prisma } from "@prisma/client";
import { z } from "zod";
import { AppError } from "../../common/AppError.js";
import { prisma } from "../../lib/prisma.js";
import { notifyUser } from "../../lib/notifications.js";
import { sendTransactionalEmail } from "../../lib/email.js";
import { releaseFirstRidePromotion } from "../promotions/first-ride-promotion.service.js";
import { unacceptedBookingExpiresAt } from "../bookings/booking-dispatch.js";
import { cancelStripePaymentIntent, confirmUnpaidCheckout } from "./payments.routes.js";
import { cancellationQuote, type Reason } from "./cancellation-policy.js";
import { cancellationEmail } from "./cancellation-email.js";
import { reconcileRefund } from "./stripe-refund.js";

type Snapshot = Booking & { payment: Payment | null };
const conflict = (message: string) => new AppError(message, 409, "CANCELLATION_CONFLICT");

async function locked(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT id FROM "Booking" WHERE id = ${id} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "Payment" WHERE "bookingId" = ${id} FOR UPDATE`;
  return tx.booking.findUniqueOrThrow({ where: { id }, include: { payment: true, cancellation: true, trip: true } });
}

function expired(b: Snapshot, now: Date) {
  const p = b.payment;
  return p && ["AUTHORIZED", "CAPTURED", "RECORDED"].includes(p.status) &&
    unacceptedBookingExpiresAt({ ...b, authorizedAt: p.authorizedAt ?? p.capturedAt ?? p.recordedAt, createdAt: p.createdAt }) <= now;
}

// Serialize competing acceptances without holding a transaction across Stripe calls.
export async function reserveAcceptance(id: string) {
  return prisma.$transaction(async tx => {
    const b = await locked(tx, id);
    const now = new Date();
    if (b.cancellation || b.assignedDriverId || b.status !== "PENDING" || expired(b, now) ||
        (b.acceptanceLeaseUntil && b.acceptanceLeaseUntil > now)) throw conflict("Booking unavailable. Refresh your requests.");
    const until = new Date(now.getTime() + 60000);
    await tx.booking.update({ where: { id }, data: { acceptanceLeaseUntil: until } });
    return until;
  });
}

export async function requestCancellation(id: string, reason: Reason, actorId?: string, input?: unknown, customerId?: string) {
  const options = z.object({ preview: z.boolean().optional(), feeCents: z.number().int().nonnegative().optional() }).parse(input ?? {});
  const result = await prisma.$transaction(async tx => {
    const b = await locked(tx, id);
    if (customerId && customerId !== b.customerId) throw new AppError("Booking unavailable", 404, "BOOKING_NOT_FOUND");
    if (b.cancellation) return b.cancellation;
    const now = new Date();
    if (!["AWAITING_PAYMENT", "PENDING", "ACCEPTED", "ENROUTE"].includes(b.status) || b.trip?.startedAt ||
        (b.acceptanceLeaseUntil && b.acceptanceLeaseUntil > now)) throw conflict("Trip started or changing. Refresh before cancelling.");
    if (reason === "NO_DRIVER" && (b.assignedDriverId || !expired(b, now))) throw conflict("Matching has changed.");
    const quote = cancellationQuote(b, reason, now);
    // Old records lack an explicit overnight choice. Route ambiguous late fees to support.
    if (!b.automaticResolution && reason === "CUSTOMER" && b.acceptedAt && b.assignedDriverId &&
        b.expectedDurationMinutes < 1440 && !b.overnight && b.scheduledStartAt.getTime() - now.getTime() >= 3600000 &&
        b.scheduledStartAt.getTime() - now.getTime() < 48 * 3600000) {
      throw conflict("Please contact ChaufX to verify the trip category and cancellation fee.");
    }
    if (options.preview) return quote;
    if (reason === "CUSTOMER" && quote.feeCents !== (options.feeCents ?? 0)) {
      throw conflict("Review the current cancellation fee before confirming.");
    }
    const { amountCents, feeCents, currency } = quote;
    return tx.bookingCancellation.create({ data: {
      // Reconcile against the exact time used for the quote, including at the cutoff.
      createdAt: now, nextAttemptAt: now,
      bookingId: id, reason, actorId, amountCents, currency, feeCents, paymentId: b.payment?.id
    } });
  });
  if ("message" in result) return result;
  if (result.state === "VERIFYING") await processCancellation(result);
  const job = await prisma.bookingCancellation.findUniqueOrThrow({ where: { bookingId: id } });
  return { cancelled: job.state !== "VERIFYING", state: job.state, message: outcome(job) };
}

function outcome(job: BookingCancellation) {
  const amount = job.currency + " " + (job.refundCents / 100).toFixed(2);
  const prefix = job.reason === "NO_DRIVER" ? "No driver accepted. Booking cancelled. " : "Booking cancelled. ";
  switch (job.state) {
    case "VERIFYING": return "Cancellation requested. We’re verifying payment. Please do not pay again.";
    case "REFUND_PENDING": return prefix + "Refund pending for " + amount + ".";
    case "SUCCEEDED": return prefix + "Refund confirmed for " + amount + ".";
    case "FAILED": case "MANUAL_REVIEW": return prefix + "ChaufX will review your payment" + (job.refundCents ? " and refund of " + amount : "") + ".";
    default: return prefix + "No charge is due.";
  }
}

async function closeBooking(job: BookingCancellation) {
  const bookingId = job.bookingId;
  const b = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, include: { payment: true } });
  const p = b.payment;
  let released = false;
  const captured = p?.status === "CAPTURED";
  if (p?.status === "AUTHORIZED") {
    if (!p.stripePaymentIntentId) return;
    const intent = await cancelStripePaymentIntent(p.stripePaymentIntentId, "cancel-" + p.id);
    if (intent.id !== p.stripePaymentIntentId) return;
    if (intent.status === "succeeded") {
      await prisma.payment.updateMany({ where: { id: p.id, updatedAt: p.updatedAt }, data: {
        status: "CAPTURED", capturedAt: new Date(), capturedAmount: (intent.amount_received ?? intent.amount) / 100
      } });
      return;
    }
    if (intent.status !== "canceled") return;
    released = true;
  } else if ((!p || p.status === "PENDING" || p.status === "FAILED") &&
      !p?.interacTransferConfirmedAt && !await confirmUnpaidCheckout(bookingId, p)) return;

  return prisma.$transaction(async tx => {
    const current = await locked(tx, bookingId);
    if (current.cancellation?.state !== "VERIFYING" || current.cancellation.attempts !== job.attempts ||
      current.payment?.id !== p?.id || current.payment?.updatedAt.getTime() !== p?.updatedAt.getTime() ||
      current.status !== b.status || current.assignedDriverId !== b.assignedDriverId || current.trip?.startedAt) return;
    const now = new Date();
    const quote = cancellationQuote(current, job.reason as Reason, job.createdAt);
    const review = p?.status === "RECORDED" || !!p?.interacTransferConfirmedAt ||
      (captured && (!p?.stripePaymentIntentId || !current.automaticResolution || p.method !== "STRIPE")) ||
      quote.feeCents !== job.feeCents;
    if (p && !review && !captured && p.status !== "REFUNDED") {
      await tx.payment.update({ where: { id: p.id }, data: released || p.status === "AUTHORIZATION_RELEASED"
        ? { status: "AUTHORIZATION_RELEASED", authorizationReleasedAt: now }
        : { status: "FAILED", notes: "Cancelled before payment." } });
    }
    await tx.booking.update({ where: { id: bookingId }, data: {
      status: "CANCELLED", cancelledAt: now, acceptanceLeaseUntil: null,
      trip: current.trip ? { update: { status: "CANCELLED", liveTrackingEnabled: false, navigationEnabled: false } } : undefined
    } });
    await tx.bookingDispatch.updateMany({ where: { bookingId, status: { in: ["ACCEPTED","PENDING"] } },
      data: { status: "EXPIRED", respondedAt: now } });
    await tx.customerOverageCharge.updateMany({ where: { appliedToBookingId: bookingId, status: "PENDING" }, data: { appliedToBookingId: null } });
    await releaseFirstRidePromotion(tx, bookingId);
    return tx.bookingCancellation.update({ where: { bookingId }, data: {
      paymentId: p?.id, intentId: p?.stripePaymentIntentId, amountCents: quote.amountCents, currency: quote.currency,
      refundCents: quote.refundCents, state: review ? "MANUAL_REVIEW" : captured ? "REFUND_PENDING" : "CLOSED",
      attempts: 0, nextAttemptAt: now
    } });
  });
}

async function notify(job: BookingCancellation) {
  const b = await prisma.booking.findUniqueOrThrow({ where: { id: job.bookingId }, include: {
    guestBooking: true, customer: { include: { user: true } }, assignedDriver: true
  } });
  const body = outcome(job);
  const key = "cancel-" + b.id;
  const title = job.state === "SUCCEEDED" ? "Refund confirmed" : "Booking cancelled";
  await Promise.all([
    notifyUser({ userId: b.customer.userId, type: "BOOKING_SUBMITTED", title, body, channel: "PUSH", dedupeKey: key + job.state }),
    b.assignedDriver && notifyUser({ userId: b.assignedDriver.userId, type: "BOOKING_SUBMITTED", title: "Booking cancelled",
      body: "This trip is no longer scheduled.", channel: "PUSH", dedupeKey: key + "-driver" }),
    sendTransactionalEmail({ to: b.guestBooking?.email ?? b.customer.user.email, subject: title, ...cancellationEmail(b, job, body) })
  ]);
}

async function processCancellation(row: BookingCancellation) {
  const bookingId = row.bookingId;
  const now = new Date();
  const lease = await prisma.bookingCancellation.updateMany({
    where: { bookingId, state: row.state, attempts: row.attempts, nextAttemptAt: { lte: now } },
    data: { attempts: { increment: 1 }, nextAttemptAt: new Date(now.getTime() + Math.min(900000, 60000 * (row.attempts + 1))) }
  });
  if (!lease.count) return;
  const job = { ...row, attempts: row.attempts + 1 };
  try {
    let updated: BookingCancellation | undefined;
    if (job.state === "VERIFYING") {
      updated = await closeBooking(job);
    } else if (job.state === "REFUND_PENDING") {
      const result = await reconcileRefund(job);
      updated = await prisma.$transaction(async tx => {
        const current = await locked(tx, bookingId);
        if (current.cancellation?.state !== job.state || current.cancellation.attempts !== job.attempts) return;
        if (result.state === "SUCCEEDED" && job.paymentId) {
          await tx.payment.update({ where: { id: job.paymentId }, data: { status: job.refundCents < job.amountCents ? "PARTIALLY_REFUNDED" : "REFUNDED" } });
        }
        return tx.bookingCancellation.update({ where: { bookingId }, data: result });
      });
    }
    if (updated && updated.state !== row.state) {
      await notify(updated).catch(() => console.error("Cancellation notification failed", { bookingId }));
    }
  } catch {
    console.error("Cancellation needs reconciliation", { bookingId, attempt: job.attempts });
  }
}

export async function recordTransferRefund(bookingId: string, actorId: string, input: unknown) {
  const { reference, amountCents } = z.object({
    reference: z.string().trim().min(3).max(100), amountCents: z.number().int().positive()
  }).parse(input);
  const updated = await prisma.$transaction(async tx => {
    const { cancellation: job, payment, status } = await locked(tx, bookingId);
    if (job?.state !== "MANUAL_REVIEW" || status !== "CANCELLED" || payment?.status !== "RECORDED" ||
        job.paymentId !== payment.id || payment.stripePaymentIntentId || amountCents !== job.refundCents) {
      throw conflict("Check the transfer amount and refund status before recording a refund.");
    }
    await tx.auditLog.create({ data: { actorId, action: "MANUAL_REFUND_CONFIRMED", entityType: "Booking",
      entityId: bookingId, details: { reference, amountCents, paymentId: payment.id } } });
    await tx.payment.update({ where: { id: payment.id }, data: { status: job.refundCents < job.amountCents ? "PARTIALLY_REFUNDED" : "REFUNDED" } });
    return tx.bookingCancellation.update({ where: { bookingId }, data: { state: "SUCCEEDED", refundId: "transfer:" + reference } });
  });
  await notify(updated).catch(() => console.error("Refund notification failed", { bookingId }));
  return { state: updated.state };
}

export async function resolveOutstandingBookings() {
  const now = new Date();
  const due = await prisma.bookingCancellation.findMany({ where: {
    state: { in: ["VERIFYING","REFUND_PENDING"] }, nextAttemptAt: { lte: now }
  }, orderBy: { nextAttemptAt: "asc" }, take: 25 });
  for (let i = 0; i < due.length; i += 4) await Promise.all(due.slice(i, i + 4).map(processCancellation));
  const cutoff = new Date(now.getTime() - 3600000);
  const candidates = await prisma.booking.findMany({ where: {
    // Do not initiate a historical cancellation or email campaign on the first sweep.
    AND: [{ OR: [{ automaticResolution: true }, { payment: { is: { status: "AUTHORIZED" } } }] }],
    cancellation: null, assignedDriverId: null, status: { in: ["PENDING","AWAITING_PAYMENT"] },
    payment: { is: { status: { in: ["AUTHORIZED","CAPTURED","RECORDED"] } } },
    OR: [{ requestType: "LATER", scheduledStartAt: { lte: now } },
      { requestType: "NOW", payment: { is: { OR: [
        { authorizedAt: { lte: cutoff } },
        { authorizedAt: null, capturedAt: { lte: cutoff } },
        { authorizedAt: null, capturedAt: null, recordedAt: { lte: cutoff } },
        { authorizedAt: null, capturedAt: null, recordedAt: null, createdAt: { lte: cutoff } }
      ] } } }]
  }, select: { id: true }, orderBy: { scheduledStartAt: "asc" }, take: 25 });
  for (const b of candidates) {
    try { await requestCancellation(b.id, "NO_DRIVER"); }
    catch { console.warn("Matching changed during cancellation", { bookingId: b.id }); }
  }
}
