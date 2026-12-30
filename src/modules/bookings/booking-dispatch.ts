import { env } from "../../config/env.js";
import { matchingStartedAt, offerRadiusKm, pickupDistanceKm } from "./offer-distance.js";
import { servesPickup } from "./offer-region.js";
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

// Both request types reach approved drivers serving the pickup province, even off shift.
// The booking's matching deadline replaces the old per-driver countdown.
export async function broadcastBooking(bookingId: string) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Booking" WHERE id = ${bookingId} FOR UPDATE`;
    const booking = await tx.booking.findUnique({
      where: { id: bookingId },
      include: { cancellation: true, payment: true, customer: { select: { userId: true } } }
    });
    const now = new Date();
    if (!booking || booking.cancellation || booking.assignedDriverId ||
        !["AWAITING_PAYMENT", "PENDING"].includes(booking.status) ||
        !booking.payment || !isPaymentAuthorizedForDispatch(booking.payment.status)) return null;
    const started = matchingStartedAt(booking.payment);
    const radius = offerRadiusKm(booking.requestType, started, now);
    const expiresAt = unacceptedBookingExpiresAt({
      requestType: booking.requestType, scheduledStartAt: booking.scheduledStartAt,
      authorizedAt: started,
      createdAt: booking.payment.createdAt
    });
    if (expiresAt <= now) return null;

    if (booking.status === "AWAITING_PAYMENT") {
      await tx.booking.update({ where: { id: bookingId }, data: { status: "PENDING" } });
    }
    const drivers = await tx.driver.findMany({
      where: { approvedAt: { not: null }, user: { status: "ACTIVE", role: "DRIVER" } },
      select: {
        id: true, userId: true, serviceAreas: true,
        currentLatitude: true, currentLongitude: true, locationUpdatedAt: true
      }
    });
    const eligible = drivers.filter(driver => servesPickup(driver.serviceAreas, booking));
    const eligibleIds = new Set(eligible.map(driver => driver.id));
    const existing = await tx.bookingDispatch.findMany({
      where: { bookingId }, select: { id: true, driverId: true, status: true, expiresAt: true }
    });
    // Withdraw old broadcasts and stale offers after a service-area change.
    // Preserve the dispatch history, but retire queued pushes in the same transaction.
    const stale = existing.filter(d => d.status === "PENDING" && !eligibleIds.has(d.driverId));
    if (stale.length) {
      await tx.bookingDispatch.updateMany({
        where: { id: { in: stale.map(d => d.id) }, status: "PENDING" },
        data: { status: "EXPIRED", respondedAt: now }
      });
      await tx.notification.updateMany({
        where: { status: "PENDING", channel: "PUSH", dedupeKey: { in: stale.map(d => `booking-offer:${bookingId}:${d.id}`) } },
        data: { status: "READ", readAt: now }
      });
    }
    const previous = new Map(existing.map(d => [d.driverId, d]));
    const freshness = booking.requestType === "NOW"
      ? env.DRIVER_REALTIME_LOCATION_FRESHNESS_MINUTES : env.DRIVER_SCHEDULED_LOCATION_FRESHNESS_MINUTES;
    const offers = eligible.flatMap(driver => {
      const prior = previous.get(driver.id);
      if (prior && (prior.status === "ACCEPTED" || prior.status === "DECLINED" ||
          (prior.status === "PENDING" && prior.expiresAt?.getTime() === expiresAt.getTime()))) return [];
      // Radius gates new invitations only. A driver's earlier offer stays live
      // if their location changes or ages out while they consider the request.
      const km = pickupDistanceKm(booking, driver, now, freshness);
      if (prior?.status !== "PENDING" && radius !== null && (km === null || km > radius)) return [];
      return [{
        driverId: driver.id, userId: driver.userId, existing: !!prior, id: prior?.id ?? randomUUID(),
        distanceKm: km === null ? null : Number(km.toFixed(2))
      }];
    });
    if (offers.length) {
      await tx.bookingDispatch.createMany({
        data: offers.filter(o => !o.existing).map(({ id, driverId, distanceKm }) => ({
          id, bookingId, driverId, expiresAt, distanceKm
        }))
      });
      for (const offer of offers.filter(o => o.existing)) {
        await tx.bookingDispatch.updateMany({
          where: { id: offer.id, status: { in: ["EXPIRED", "PENDING"] } },
          data: { status: "PENDING", notifiedAt: now, respondedAt: null, expiresAt, distanceKm: offer.distanceKm }
        });
      }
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
      cancellation: null,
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
    cancellation: null, status: "PENDING" as const, assignedDriverId: null,
    payment: { is: { status: { in: ["AUTHORIZED", "CAPTURED", "RECORDED"] } } },
    OR: [{ requestType: "NOW" as const }, { requestType: "LATER" as const, scheduledStartAt: { gt: new Date() } }],
    dispatches: { some: { driverId, status: "PENDING", expiresAt: { gt: new Date() } } }
  };
}

// Keep precise addresses,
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
