import { afterAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { prisma } from "../src/lib/prisma.js";
import { signAccessToken } from "../src/lib/auth.js";
import { retryPendingPushNotifications } from "../src/lib/notifications.js";
import { broadcastBooking, reconcileBookingOffers } from "../src/modules/bookings/booking-dispatch.js";
import { dispatchBookingToEligibleDrivers, expireTimedOutDispatches } from "../src/modules/bookings/booking.service.js";

// Run against a disposable, empty local database after prisma db push.
const url = new URL(process.env.DATABASE_URL || "postgresql://localhost/default");
const isolated = process.env.RUN_DISPATCH_DB_TEST === "1" && url.hostname === "127.0.0.1" && url.pathname === "/chaufx_offers_test";
describe.skipIf(!isolated)("persistent booking offers", () => {
  afterAll(async () => { vi.unstubAllGlobals(); await prisma.$disconnect(); });

  it("reconciles existing paid trips, persists offers and lets only one driver win", async () => {
    const pushes: any[] = [];
    vi.stubGlobal("fetch", vi.fn(async (endpoint, options) => {
      if (endpoint !== "https://exp.host/--/api/v2/push/send") throw new Error("Unexpected outbound request");
      const batch = JSON.parse(options.body);
      pushes.push(...batch);
      return Response.json({ data: batch.map(() => ({ status: "ok" })) });
    }));
    const app = createApp();
    const customer = await prisma.customerProfile.create({ data: {
      savedAddresses: [], user: { create: { fullName: "Test rider", role: "CUSTOMER", email: "rider@example.invalid", passwordHash: "-" } }
    } });
    const drivers = [];
    for (let i = 0; i < 60; i++) {
      const driver = await prisma.driver.create({ data: {
        licenseNumber: String(i), emergencyContact: "-", yearsOfExperience: 3, serviceAreas: [],
        approvedAt: i === 58 ? null : new Date(), availabilityStatus: false,
        user: { create: { email: `driver${i}@example.invalid`, fullName: "Test driver", role: "DRIVER",
          status: i === 59 ? "DISABLED" : "ACTIVE", passwordHash: "-",
          pushDevices: { create: { appVariant: "driver", platform: i % 2 ? "ios" : "android", expoPushToken: `test-device-${i}` } }
        } }
      } });
      drivers.push(driver);
    }
    const auth = (i: number) => "Bearer " + signAccessToken({ userId: drivers[i].userId, role: "driver" });
    // A registered device can receive a generic alert without a login session.
    await request(app).post("/api/auth/logout").set("Authorization", auth(3)).expect(204);
    await request(app).get("/api/bookings").expect(401);
    for (const requestType of ["LATER", "NOW"] as const) {
      pushes.length = 0;
      const recordedAt = new Date();
      const start = new Date(Date.now() + (requestType === "LATER" ? 3 * 86400_000 : -300000));
      const expiresAt = requestType === "LATER" ? start : new Date(+recordedAt + 3600000);
      const trip = {
        customerId: customer.id, requestType, status: "PENDING" as const,
        scheduledStartAt: start, expectedDurationMinutes: 120, pickupLocation: "123 Test Street, Etobicoke, Ontario M1M 1M1, Canada",
        destinationLocation: "Destination to be confirmed", pickupLat: 43, pickupLng: -79, destinationLat: 43, destinationLng: -79,
        zoneCode: "ON", fareEstimate: 55, activationWindowStartAt: start, activationWindowEndAt: new Date(+start + 7200000)
      };
      const payment = { create: { status: "RECORDED" as const, amount: 55, recordedAt } };
      const booking = await prisma.booking.create({ data: { ...trip, payment } });
      const cancelled = await prisma.booking.create({ data: { ...trip, status: "CANCELLED", payment } });
      const unpaid = await prisma.booking.create({ data: trip });
      await prisma.bookingDispatch.create({ data: { driverId: drivers[0].id, bookingId: booking.id, status: "EXPIRED" } });
      await Promise.all([reconcileBookingOffers(), dispatchBookingToEligibleDrivers(booking.id)]);
      await reconcileBookingOffers();
      await expireTimedOutDispatches();
      expect(await prisma.bookingDispatch.count({ where: { bookingId: booking.id, status: "PENDING", expiresAt } })).toBe(58);
      expect(await prisma.bookingDispatch.count({ where: { bookingId: { in: [cancelled.id, unpaid.id] } } })).toBe(0);
      expect(await prisma.notification.count({ where: { channel: "PUSH", dedupeKey: { startsWith: `booking-offer:${booking.id}:` } } })).toBe(58);
      await retryPendingPushNotifications();
      await retryPendingPushNotifications();
      expect(pushes).toHaveLength(58);
      expect(new Set(pushes.map(p => p.to)).size).toBe(58);
      expect(JSON.stringify(pushes)).not.toContain("Test Street");
      const alert = pushes.find(push => push.to === "test-device-3");
      expect(alert.data.requestType).toBe(requestType);
      expect(alert.title).toBe(requestType === "NOW" ? "Book Now trip available" : "Scheduled trip available");
      expect(alert.body).toContain("sign in");
      expect(alert.data.bookingId).toBe(booking.id);
      await request(app).get(`/api/bookings/${alert.data.bookingId}`).expect(401);
      const afterLogin = await request(app).get("/api/bookings").set("Authorization", auth(3)).expect(200);
      expect(afterLogin.body[0].requestType).toBe(requestType);
      expect(afterLogin.body[0].dispatches[0].id).toBe(alert.data.dispatchId);
      const list = (i: number) => request(app).get("/api/bookings").set("Authorization", auth(i));
      const pending = await list(2).expect(200);
      expect(pending.body[0].pickupLocation).toBe("Etobicoke, Ontario");
      expect(pending.body[0].pickupLat).toBeUndefined();
      const detail = await request(app).get(`/api/bookings/${booking.id}`).set("Authorization", auth(2)).expect(200);
      expect(detail.body).toEqual(pending.body[0]);
      expect(JSON.stringify(detail.body)).not.toContain("Test Street");
      await list(58).expect(401);
      await list(59).expect(401);
      const results = await Promise.all([0, 1].map(i =>
        request(app).post(`/api/bookings/${booking.id}/accept`).set("Authorization", auth(i))));
      expect(results.map(r => r.status).sort()).toEqual([200, 409]);
      expect(await prisma.bookingDispatch.count({ where: { bookingId: booking.id, status: "ACCEPTED" } })).toBe(1);
      expect(await prisma.bookingDispatch.count({ where: { bookingId: booking.id, status: "PENDING" } })).toBe(0);
      expect((await list(2)).body).toEqual([]);
      await request(app).get(`/api/bookings/${booking.id}`).set("Authorization", auth(2)).expect(404);
      const other = await prisma.booking.create({ data: { ...trip, payment } });
      await broadcastBooking(other.id);
      await prisma.booking.update({ where: { id: other.id }, data: { status: "CANCELLED" } });
      await retryPendingPushNotifications(100);
      expect(pushes).toHaveLength(58);
      expect(await prisma.notification.count({ where: { dedupeKey: { startsWith: `booking-offer:${other.id}:` }, status: "PENDING" } })).toBe(0);
      const past = await prisma.booking.create({ data: { ...trip, payment: { create: { ...payment.create, recordedAt: new Date(Date.now() - 3660000) } }, scheduledStartAt: new Date(Date.now() - 1000) } });
      expect(await broadcastBooking(past.id)).toBeNull();
      expect(await prisma.bookingDispatch.count({ where: { bookingId: past.id } })).toBe(0);
    }
  }, 30000);
});
