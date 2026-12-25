import { afterAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { signAccessToken } from "../src/lib/auth.js";
import { prisma } from "../src/lib/prisma.js";
import { env } from "../src/config/env.js";

const url = new URL(process.env.DATABASE_URL || "postgresql://localhost/default");
const isolated = process.env.RUN_MANUAL_DB_TEST === "1" && url.hostname === "127.0.0.1" && url.pathname === "/chaufx_manual_test";
describe.skipIf(!isolated)("manual booking customer search", () => {
  const originalKey = env.RESEND_API_KEY;
  afterAll(async () => {
    env.RESEND_API_KEY = originalKey;
    vi.unstubAllGlobals();
    await prisma.$disconnect();
  });

  it("searches beyond the first 50 and uses the guest's real booking contact", async () => {
    const app = createApp();
    const admin = await prisma.user.create({ data: { role: "ADMIN", email: "admin@example.com", fullName: "Admin", passwordHash: "-" } });
    const auth = "Bearer " + signAccessToken({ userId: admin.id, role: "admin" });
    const base = "/api/admin/assisted-bookings";
    const search = (query: string) => request(app).post(base + "/customers/search").set("Authorization", auth).send({ query }).expect(200);
    const customer = (fullName: string, email: string) => prisma.user.create({
      data: { fullName, email, passwordHash: "-", role: "CUSTOMER", customerProfile: { create: { savedAddresses: [] } } },
      include: { customerProfile: true }
    });
    await Promise.all(Array.from({ length: 55 }, (_, i) => customer("Aaron " + i, "a" + i + "@example.com")));
    const registered = await customer("Zoe Example", "zoe@example.com");
    const guest = await customer("Zora Example", "guest-test@guest.chaufx.invalid");
    const contact = { fullName: "Zora Example", email: "zora+ride@example.com", phone: "5551234567" };
    const start = new Date(Date.now() + 86400000);
    const trip = {
      pickupLocation: "1 Main St, Winnipeg, Manitoba", pickupLat: 49.9, pickupLng: -97.1, zoneCode: "Manitoba",
      scheduledStartAt: start, requestType: "LATER" as const, expectedDurationMinutes: 120, vehicleDetails: "Test car"
    };
    await prisma.booking.create({ data: {
      ...trip, customerId: guest.customerProfile!.id, status: "CANCELLED", fareEstimate: 70,
      destinationLocation: "Destination to be confirmed", destinationLat: 49.9, destinationLng: -97.1,
      activationWindowStartAt: start, activationWindowEndAt: new Date(+start + 7200000),
      guestBooking: { create: { ...contact, accessTokenHash: "old", accessTokenExpiresAt: start } }
    } });
    await request(app).post(base + "/customers/search").send({ query: "Zora" }).expect(401);
    expect((await search(" ZOE@Example.COM ")).body).toMatchObject([{ id: registered.id, isGuest: false }]);
    for (const q of [contact.email, "zora", "5551234"]) {
      const results = (await search(q)).body;
      expect(results).toMatchObject([{ id: guest.id, ...contact, isGuest: true }]);
      expect(JSON.stringify(results)).not.toContain("guest.chaufx.invalid");
    }
    await prisma.pricingSetting.createMany({ data: [
      { code: "PROVINCE::Manitoba::FLAT_FEE", name: "fee", value: 35 },
      { code: "PROVINCE::Manitoba::MIN_HOURS", name: "minimum", value: 2 }
    ] });
    const input = { ...trip, customerUserId: guest.id, sendPaymentInstructions: true };
    await request(app).post(base + "/estimate").set("Authorization", auth).send(input).expect(200);
    env.RESEND_API_KEY = "mock";
    const emails: string[][] = [];
    vi.stubGlobal("fetch", vi.fn(async (endpoint, options) => {
      expect(endpoint).toBe("https://api.resend.com/emails");
      emails.push(JSON.parse(options.body).to);
      return Response.json({ id: "mock" });
    }));
    const created = await request(app).post(base).set("Authorization", auth).send(input).expect(201);
    expect(emails).toEqual([[contact.email]]);
    expect(await prisma.guestBooking.findUnique({ where: { bookingId: created.body.booking.id } })).toMatchObject(contact);
  });
});
