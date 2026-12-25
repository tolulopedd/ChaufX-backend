import type { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { prisma } from "../../lib/prisma.js";
import { isPaymentAuthorizedForDispatch } from "../payments/payment-status.js";

const bookNowMatchingWindowMs = 60 * 60_000;


/** The latest point at which an unaccepted authorized booking may remain open. */
export function unacceptedBookingExpiresAt(input: {
  requestType: "NOW" | "LATER";
  scheduledStartAt: Date;
  authorizedAt: Date | null;
  createdAt: Date;
}) {
  if (input.requestType === "LATER") return input.scheduledStartAt;
  return new Date((input.authorizedAt ?? input.createdAt).getTime() + bookNowMatchingWindowMs);
}

// Both request types reach approved drivers regardless of their current shift.
// The booking's matching deadline replaces the old per-driver countdown.
export async function broadcastBooking(bookingId: string) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Booking" WHERE id = ${bookingId} FOR UPDATE`;
    const booking = await tx.booking.findUnique({
      where: { id: bookingId },
      include: { payment: true, customer: { select: { userId: true } } }
    });
    const now = new Date();
    if (!booking || booking.assignedDriverId ||
        !["AWAITING_PAYMENT", "PENDING"].includes(booking.status) ||
        !booking.payment || !isPaymentAuthorizedForDispatch(booking.payment.status)) return null;
    const expiresAt = unacceptedBookingExpiresAt({
      requestType: booking.requestType, scheduledStartAt: booking.scheduledStartAt,
      authorizedAt: booking.payment.authorizedAt ?? booking.payment.capturedAt ?? booking.payment.recordedAt,
      createdAt: booking.payment.createdAt
    });
    if (expiresAt <= now) return null;

    if (booking.status === "AWAITING_PAYMENT") {
      await tx.booking.update({ where: { id: bookingId }, data: { status: "PENDING" } });
    }
    // Include legacy short-lived offers exactly once. A declined offer remains
    // declined for that driver. Never replace another driver's acceptance.
    const drivers = await tx.driver.findMany({
      where: {
        approvedAt: { not: null },
        user: { status: "ACTIVE", role: "DRIVER" },
        bookingDispatches: { none: {
          bookingId,
          OR: [
            { status: { in: ["ACCEPTED", "DECLINED"] } },
            { status: "PENDING", expiresAt }
          ]
        } }
      },
      select: { id: true, userId: true, bookingDispatches: { where: { bookingId }, select: { id: true } } }
    });
    const offers = drivers.map(driver => ({
      driverId: driver.id, userId: driver.userId, existing: Boolean(driver.bookingDispatches.length),
      id: driver.bookingDispatches[0]?.id ?? randomUUID()
    }));
    if (offers.length) {
      await tx.bookingDispatch.createMany({
        data: offers.filter(o => !o.existing).map(({ id, driverId }) => ({
          id, bookingId, driverId, expiresAt
        }))
      });
      await tx.bookingDispatch.updateMany({
        where: { id: { in: offers.filter(o => o.existing).map(o => o.id) }, status: { in: ["EXPIRED", "PENDING"] } },
        data: { status: "PENDING", notifiedAt: now, respondedAt: null, expiresAt }
      });
      // Store pushes in the same transaction. The delivery worker sends only
      // after commit, so a phone can immediately fetch the corresponding offer.
      await tx.notification.createMany({
        data: offers.map(({ id, userId }) => ({
          userId, type: "BOOKING_SUBMITTED" as const, channel: "PUSH" as const,
          status: "PENDING" as const, title: booking.requestType === "NOW" ? "Book Now trip available" : "Scheduled trip available",
          body: "Open ChaufX Driver and sign in if needed to review this request.",
          meta: { bookingId, dispatchId: id, requestType: booking.requestType, expiresAt: expiresAt.toISOString() },
          dedupeKey: `booking-offer:${bookingId}:${id}`
        })),
        skipDuplicates: true
      });
    }
    if (booking.status === "AWAITING_PAYMENT") {
      await tx.notification.create({
        data: {
          userId: booking.customer.userId, type: "BOOKING_SUBMITTED", channel: "IN_APP", status: "SENT",
          title: "Driver matching started", body: "Payment confirmed. We’re looking for a driver for your trip.",
          meta: { bookingId, requestType: booking.requestType }
        }
      });
    }
    return offers.length;
  });
}

// Keep walking the queue even when the earliest trips are already fully routed.
let afterId: string | undefined;
export async function reconcileBookingOffers(limit = 25) {
  const rows = await prisma.booking.findMany({
    where: {
      id: afterId ? { gt: afterId } : undefined,
      status: { in: ["AWAITING_PAYMENT", "PENDING"] },
      assignedDriverId: null,
      OR: [
        { requestType: "NOW", activationWindowEndAt: { gt: new Date() } },
        { requestType: "LATER", scheduledStartAt: { gt: new Date() } }
      ],
      payment: { is: { status: { in: ["AUTHORIZED", "CAPTURED", "RECORDED"] } } }
    },
    orderBy: { id: "asc" }, take: limit, select: { id: true }
  });
  afterId = rows.length === limit ? rows.at(-1)?.id : undefined;
  for (const row of rows) {
    await broadcastBooking(row.id).catch(error => console.error("booking_dispatch_failed", row.id, error));
  }
}

export function openOfferFilter(driverId: string): Prisma.BookingWhereInput {
  return {
    status: "PENDING" as const, assignedDriverId: null,
    payment: { is: { status: { in: ["AUTHORIZED", "CAPTURED", "RECORDED"] } } },
    OR: [{ requestType: "NOW" as const }, { requestType: "LATER" as const, scheduledStartAt: { gt: new Date() } }],
    dispatches: { some: { driverId, status: "PENDING", expiresAt: { gt: new Date() } } }
  };
}

// Every approved driver can see a booking offer. Keep precise addresses,
// customer details and notes private until a driver wins the assignment.
export function offerPreview(booking: {
  id: string; requestType: "NOW" | "LATER"; pickupLocation: string; destinationLocation: string; scheduledStartAt: Date;
  expectedDurationMinutes: number; dispatches: unknown; zoneCode: string;
}) {
  const area = (label: string) => label.split(",").slice(1, 3).join(",").replace(/\b[A-Z]\d[A-Z]\s?\d[A-Z]\d\b/ig, "").trim();
  return {
    id: booking.id, requestType: booking.requestType, status: "PENDING", assignedDriverId: null,
    pickupLocation: area(booking.pickupLocation) || booking.zoneCode,
    destinationLocation: area(booking.destinationLocation) || "Destination to be confirmed",
    scheduledStartAt: booking.scheduledStartAt, expectedDurationMinutes: booking.expectedDurationMinutes,
    dispatches: booking.dispatches, paymentReady: true
  };
}
