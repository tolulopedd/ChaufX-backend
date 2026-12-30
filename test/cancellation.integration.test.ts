import request from "supertest";
import { createApp } from "../src/app.js";
import { signAccessToken } from "../src/lib/auth.js";
import { afterAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/prisma.js";
import { env } from "../src/config/env.js";
import { recordTransferRefund, requestCancellation, reserveAcceptance, resolveOutstandingBookings } from "../src/modules/payments/booking-cancellation.js";
vi.mock("../src/lib/notifications.js", () => ({ notifyUser: vi.fn() }));
vi.mock("../src/lib/email.js", () => ({ sendTransactionalEmail: vi.fn() }));
const url = new URL(process.env.DATABASE_URL || "postgresql://localhost/default");
const isolated = process.env.RUN_CANCEL_DB_TEST === "1" && url.hostname === "localhost" &&
  url.pathname === "/chaufx_cancel_test" && url.searchParams.get("schema") === "payments_test" &&
  url.searchParams.get("host")?.startsWith("/private/tmp/chx-cancel.");
describe.skipIf(!isolated)("disposable cancellation database", () => {
  const previous = env.STRIPE_SECRET_KEY;
  afterAll(async () => { env.STRIPE_SECRET_KEY = previous; vi.unstubAllGlobals(); await prisma.$disconnect(); });
  it("reconciles unmatched, concurrent, historical and late cancellations", async () => {
    env.STRIPE_SECRET_KEY = "test";
    const run = randomUUID();
    const customer = await prisma.customerProfile.create({ data: {
      savedAddresses: [], user: { create: { fullName: "Test", email: run+"@example.invalid", role: "CUSTOMER", passwordHash: "-" } }
    } });
    const driver = await prisma.driver.create({ data: {
      licenseNumber: run, emergencyContact: "-", yearsOfExperience: 5, serviceAreas: [],
      user: { create: { fullName: "Driver", email: "d"+run+"@example.invalid", role: "DRIVER", passwordHash: "-" } }
    } });
    const start = new Date(Date.now() + 1800000);
    const make = (extra: Record<string,unknown> = {}, status: "AUTHORIZED" | "CAPTURED" | "RECORDED" = "CAPTURED") =>
      prisma.booking.create({ data: {
        customerId: customer.id, requestType: "LATER", status: "PENDING", scheduledStartAt: start,
        expectedDurationMinutes: 120, pickupLocation: "Test", destinationLocation: "Test", pickupLat: 43, pickupLng: -79,
        destinationLat: 43, destinationLng: -79, zoneCode: "ON", fareEstimate: 55, activationWindowStartAt: start, activationWindowEndAt: start,
        payment: { create: { status, currency: "CAD", amount: 55, stripePaymentIntentId: "pi_"+randomUUID() } }, ...extra
      } });
    const app = createApp();
    const auth = "Bearer " + signAccessToken({ userId: customer.userId, role: "customer" });
    for (const requestType of ["NOW", "LATER"]) {
      const b = await make({ requestType, status: "AWAITING_PAYMENT", payment: undefined });
      let capture: string | null = "missing";
      vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
        if (!url.endsWith("/checkout/sessions")) throw new Error("Unexpected request");
        capture = new URLSearchParams(String(options.body)).get("payment_intent_data[capture_method]");
        return Response.json({ id: "cs_" + b.id, url: "https://example.invalid" });
      });
      await request(app).post("/api/payments/"+b.id+"/checkout-session").set("Authorization", auth).send({}).expect(201);
      expect(capture).toBe(requestType === "NOW" ? "manual" : null);
      await request(app).post("/api/payments/"+b.id+"/interac-instructions").set("Authorization", auth).send({}).expect(409);
    }
    const posts: number[] = [];
    let offline = false;
    vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
      if (offline) throw new Error("test timeout");
      if (url.includes("payment_intents/")) return Response.json({ id: url.split("/").pop(), currency: "cad", amount_received: 5500, status: "succeeded" });
      if (url.includes("refunds?")) return Response.json({ data: [], has_more: false });
      if (!url.endsWith("/refunds")) throw new Error("Unexpected call");
      const body = options.body as URLSearchParams;
      posts.push(Number(body.get("amount")));
      return Response.json({ id: randomUUID(), amount: Number(body.get("amount")), payment_intent: body.get("payment_intent"),
        metadata: { cancellation: body.get("metadata[cancellation]") }, currency: "cad", status: "succeeded" });
    });
    const overdue = { scheduledStartAt: new Date(Date.now()-60000) };
    const expired = await make(overdue);
    const old = await make({ ...overdue, automaticResolution: false });
    const manual = await make({ ...overdue, payment: { create: { amount: 55, currency: "CAD", method: "INTERAC", status: "RECORDED" } } });
    const paid = await make();
    const accepted = await make({ status: "ACCEPTED", assignedDriverId: driver.id, acceptedAt: new Date() });
    const state = async (bookingId: string) => (await prisma.bookingCancellation.findUniqueOrThrow({ where: { bookingId } })).state;
    await expect(requestCancellation(accepted.id, "CUSTOMER")).rejects.toThrow("fee");
    expect(await requestCancellation(accepted.id, "CUSTOMER", undefined, { preview: true })).toMatchObject({ feeCents: 2750 });
    await requestCancellation(accepted.id, "CUSTOMER", undefined, { feeCents: 2750 });
    await Promise.all([requestCancellation(paid.id,"CUSTOMER"),requestCancellation(paid.id,"CUSTOMER")]);
    await expect(reserveAcceptance(paid.id)).rejects.toThrow();
    await resolveOutstandingBookings();
    await Promise.all([resolveOutstandingBookings(), resolveOutstandingBookings()]);
    expect(await prisma.bookingCancellation.findUnique({ where: { bookingId: old.id } })).toBeNull();
    await requestCancellation(old.id, "OPERATOR");
    expect(await state(old.id)).toBe("MANUAL_REVIEW");
    expect(await state(manual.id)).toBe("MANUAL_REVIEW");
    await recordTransferRefund(manual.id, customer.userId, { reference: run, amountCents: 5500 });
    expect(await state(manual.id)).toBe("SUCCEEDED");
    await expect(recordTransferRefund(manual.id, customer.userId, { reference: run, amountCents: 5500 })).rejects.toThrow();
    const reserved = await make();
    await reserveAcceptance(reserved.id);
    await expect(requestCancellation(reserved.id, "CUSTOMER")).rejects.toThrow();
    await expect(reserveAcceptance(reserved.id)).rejects.toThrow();
    expect(await state(expired.id)).toBe("SUCCEEDED");
    expect(await state(accepted.id)).toBe("SUCCEEDED");
    for (const [id, status] of [[accepted.id, "PARTIALLY_REFUNDED"], [paid.id, "REFUNDED"], [manual.id, "REFUNDED"]]) {
      expect((await prisma.payment.findUniqueOrThrow({ where: { bookingId: id } })).status).toBe(status);
    }
    expect(posts.sort()).toEqual([2750,5500,5500]);
    const admin = await prisma.user.create({ data: {
      fullName: "Admin", email: "admin"+run+"@example.invalid", role: "ADMIN", passwordHash: "-"
    } });
    const revenue = async () => (await request(app).get("/api/admin/dashboard")
      .set("Authorization", "Bearer " + signAccessToken({ userId: admin.id, role: "admin" })).expect(200)).body.metrics.revenue;
    const before = await revenue();
    const transfer = await make({ status: "ACCEPTED", assignedDriverId: driver.id, acceptedAt: new Date(),
      payment: { create: { amount: 55, currency: "CAD", method: "INTERAC", status: "RECORDED" } } });
    await requestCancellation(transfer.id, "CUSTOMER", undefined, { feeCents: 2750 });
    await resolveOutstandingBookings();
    expect(await state(transfer.id)).toBe("MANUAL_REVIEW");
    await recordTransferRefund(transfer.id, admin.id, { reference: randomUUID(), amountCents: 2750 });
    expect((await prisma.payment.findUniqueOrThrow({ where: { bookingId: transfer.id } })).status).toBe("PARTIALLY_REFUNDED");
    expect(await revenue()).toBeCloseTo(before + 27.5);
    const adminAuth = "Bearer " + signAccessToken({ userId: admin.id, role: "admin" });
    const summaryPath = "/api/admin/bookings?view=summary";
    await request(app).get(summaryPath).set("Authorization", auth).expect(403);
    const summary = await request(app).get(summaryPath).set("Authorization", adminAuth).expect(200);
    const details = await request(app).get("/api/admin/bookings").set("Authorization", adminAuth).expect(200);
    expect(summary.body).toHaveLength(details.body.length);
    expect(summary.text).not.toMatch(/customer|email|pickupLocation|passwordHash|accessTokenHash/i);
    expect(details.text).not.toMatch(/passwordHash|accessTokenHash/);
    for (const [id, method] of [[transfer.id, "INTERAC"], [accepted.id, "STRIPE"]]) {
      const expected = {
        status: "CANCELLED",
        payment: expect.objectContaining({ method, status: "PARTIALLY_REFUNDED" }),
        cancellation: expect.objectContaining({ state: "SUCCEEDED", refundCents: 2750, feeCents: 2750 })
      };
      expect(summary.body).toContainEqual(expect.objectContaining(expected));
      expect(details.body).toContainEqual(expect.objectContaining({ id, ...expected }));
    }
    const hold = await make({}, "AUTHORIZED");
    offline = true;
    await requestCancellation(hold.id,"CUSTOMER");
    expect(await state(hold.id)).toBe("VERIFYING");
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: hold.id } })).status).toBe("PENDING");
    vi.stubGlobal("fetch", async (url: string) => Response.json({ id: url.split("/").pop(), status: "canceled" }));
    await prisma.bookingCancellation.update({ where: { bookingId: hold.id }, data: { nextAttemptAt: new Date(0) } });
    await resolveOutstandingBookings();
    expect(await state(hold.id)).toBe("CLOSED");
  });
});
