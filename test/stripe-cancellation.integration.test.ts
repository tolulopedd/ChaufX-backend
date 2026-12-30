// Opt-in only. Uses real Stripe test objects and a disposable local PostgreSQL cluster.
import { randomUUID, createHmac } from "node:crypto";
import { afterAll, expect, it, vi } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { env } from "../src/config/env.js";
import { prisma } from "../src/lib/prisma.js";
import { sendTransactionalEmail } from "../src/lib/email.js";
import { requestCancellation, resolveOutstandingBookings } from "../src/modules/payments/booking-cancellation.js";

vi.mock("../src/lib/notifications.js", () => ({ notifyUser: vi.fn(), notifyUsers: vi.fn() }));
vi.mock("../src/lib/email.js", () => ({ sendTransactionalEmail: vi.fn() }));

const url = new URL(env.DATABASE_URL);
const enabled = process.env.RUN_STRIPE_CANCEL_TEST === "1" && env.NODE_ENV === "test" &&
  url.hostname === "localhost" && url.pathname === "/chaufx_cancel_test" &&
  url.searchParams.get("schema") === "payments_test" && url.searchParams.get("host")?.startsWith("/private/tmp/chx-cancel.");

async function stripe(path: string, body?: URLSearchParams) {
  if (!env.STRIPE_SECRET_KEY?.startsWith("sk_test_")) throw new Error("Test key required");
  const response = await fetch("https://api.stripe.com/v1/" + path, {
    method: body ? "POST" : "GET", body, signal: AbortSignal.timeout(15000),
    headers: { Authorization: "Bearer " + env.STRIPE_SECRET_KEY }
  });
  const data = await response.json();
  if (!response.ok || data.livemode === true || (data.object !== "refund" && data.livemode !== false)) throw new Error("Stripe test request failed: " + response.status);
  return data;
}

afterAll(() => prisma.$disconnect());

it.skipIf(!enabled)("verifies scheduled expiry, Book Now release, late refunds and emails in Stripe Test mode", async () => {
  const run = randomUUID();
  const customer = await prisma.customerProfile.create({ data: {
    savedAddresses: [], user: { create: { fullName: "Test", email: run+"@example.invalid", role: "CUSTOMER", passwordHash: "-" } }
  } });
  const driver = await prisma.driver.create({ data: {
    licenseNumber: run, emergencyContact: "-", yearsOfExperience: 5, serviceAreas: ["Manitoba"],
    user: { create: { fullName: "Test driver", email: "d"+run+"@example.invalid", role: "DRIVER", passwordHash: "-" } }
  } });
  for (const scenario of ["unmatched scheduled", "unmatched now", "standard", "overnight"]) {
    const hold = scenario === "unmatched now";
    const overnight = scenario === "overnight";
    const accepted = !scenario.startsWith("unmatched");
    const cents = overnight ? 40500 : 5500;
    const start = new Date(Date.now() + (overnight ? 24 * 60 : accepted ? 30 : -1) * 60000);
    const intent = await stripe("payment_intents", new URLSearchParams({
      amount: String(cents), currency: "cad", payment_method: "pm_card_visa", "payment_method_types[]": "card",
      confirm: "true", capture_method: hold ? "manual" : "automatic", description: "ChaufX local QA " + scenario
    }));
    expect(intent.status).toBe(hold ? "requires_capture" : "succeeded");
    const booking = await prisma.booking.create({ data: {
      customerId: customer.id, requestType: hold ? "NOW" : "LATER", status: accepted ? "ACCEPTED" : "PENDING",
      assignedDriverId: accepted ? driver.id : null, acceptedAt: accepted ? new Date() : null,
      scheduledStartAt: start, overnight, expectedDurationMinutes: overnight ? 720 : 120,
      pickupLocation: "Winnipeg, Manitoba", destinationLocation: "Destination to be confirmed",
      pickupLat: 49.89, pickupLng: -97.13, destinationLat: 49.89, destinationLng: -97.13,
      zoneCode: "Manitoba", fareEstimate: cents / 100, activationWindowStartAt: start, activationWindowEndAt: start,
      payment: { create: { status: hold ? "AUTHORIZED" : "CAPTURED", currency: "CAD", amount: cents / 100,
        stripePaymentIntentId: intent.id, authorizedAt: hold ? new Date(Date.now() - 3660000) : null,
        capturedAmount: hold ? null : cents / 100 } }
    } });
    vi.mocked(sendTransactionalEmail).mockClear();
    if (accepted) await requestCancellation(booking.id, "CUSTOMER", undefined, { feeCents: cents / 2 });
    await resolveOutstandingBookings();
    await resolveOutstandingBookings();
    const result = await prisma.booking.findUniqueOrThrow({ where: { id: booking.id }, include: { payment: true, cancellation: true } });
    const refund = hold ? 0 : accepted ? cents / 2 : cents;
    expect(result.status).toBe("CANCELLED");
    expect(result.cancellation).toMatchObject({ state: hold ? "CLOSED" : "SUCCEEDED",
      reason: accepted ? "CUSTOMER" : "NO_DRIVER", refundCents: refund, feeCents: accepted ? cents / 2 : 0 });
    const status = hold ? "AUTHORIZATION_RELEASED" : accepted ? "PARTIALLY_REFUNDED" : "REFUNDED";
    expect(result.payment?.status).toBe(status);
    const final = await stripe("payment_intents/" + intent.id + "?expand[]=latest_charge");
    expect(final.status).toBe(hold ? "canceled" : "succeeded");
    expect(final.amount_capturable).toBe(0);
    expect(final.amount_received).toBe(hold ? 0 : cents);
    if (!hold) {
      expect(final.latest_charge.amount_refunded).toBe(refund);
      const confirmed = await stripe("refunds/" + result.cancellation!.refundId);
      expect(confirmed.status).toBe("succeeded");
      expect(confirmed.payment_intent).toBe(intent.id);
      expect(confirmed.amount).toBe(refund);
      const email = vi.mocked(sendTransactionalEmail).mock.calls.at(-1)![0];
      expect(email.subject).toBe("Refund confirmed");
      for (const body of [email.text, email.html]) {
        expect(body).toContain(accepted ? overnight ? "less than 48 hours" : "less than one hour" : "No driver accepted");
        expect(body).toContain("CAD " + (refund / 100).toFixed(2));
      }
      // A late replay of the original success event must not undo a refund.
      const payload = JSON.stringify({ type: "payment_intent.succeeded", data: { object: { id: intent.id, status: "succeeded", amount: cents } } });
      const timestamp = Math.floor(Date.now() / 1000);
      const signature = createHmac("sha256", env.STRIPE_WEBHOOK_SECRET!).update(timestamp + "." + payload).digest("hex");
      await request(createApp()).post("/api/payments/stripe/webhook").set("Content-Type", "application/json")
        .set("stripe-signature", "t=" + timestamp + ",v1=" + signature).send(payload).expect(200);
      expect((await prisma.payment.findUniqueOrThrow({ where: { bookingId: booking.id } })).status).toBe(status);
    }
    console.info(scenario, status, "refund cents", refund);
  }
}, 120000);
