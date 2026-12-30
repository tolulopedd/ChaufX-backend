import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchBookingToEligibleDrivers } from "../src/modules/bookings/booking.service.js";
import { env } from "../src/config/env.js";
import { cancelExpiredUnpaidAssistedBookings } from "../src/modules/admin/admin.routes.js";
import { startBookingCheckout } from "../src/modules/payments/payments.routes.js";

const db = vi.hoisted(() => ({
  bookingCancellation: { findUnique: vi.fn().mockResolvedValue(null) },
  booking: { findMany: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
  payment: { update: vi.fn(), upsert: vi.fn() },
  bookingDispatch: { updateMany: vi.fn() },
  firstRidePromotionRedemption: { findUnique: vi.fn() },
  guestBooking: { findUnique: vi.fn().mockResolvedValue(null) },
  $queryRaw: vi.fn(),
  $transaction: vi.fn()
}));
vi.mock("../src/lib/prisma.js", () => ({ prisma: db }));
vi.mock("../src/lib/audit.js", () => ({ createAuditLog: vi.fn() }));
vi.mock("../src/lib/email.js", () => ({ sendTransactionalEmail: vi.fn().mockResolvedValue(null) }));
vi.mock("../src/lib/notifications.js", () => ({ notifyUser: vi.fn() }));
vi.mock("../src/modules/bookings/booking.service.js", () => ({ dispatchBookingToEligibleDrivers: vi.fn() }));

const stripe = vi.fn();
const key = env.STRIPE_SECRET_KEY;
const payment = {
  id: "payment", status: "PENDING", stripeCheckoutSessionId: "cs_1", updatedAt: new Date()
};
const booking = {
  id: "booking", status: "AWAITING_PAYMENT", payment, requestType: "NOW",
  createdAt: new Date(Date.now() - 16 * 60_000), scheduledStartAt: new Date(),
  customer: { user: { fullName: "Customer" } }
};
const open = { id: "cs_1", client_reference_id: booking.id, status: "open", payment_status: "unpaid", url: "https://checkout.stripe.com" };
const expired = { ...open, status: "expired" };
const sweep = () => cancelExpiredUnpaidAssistedBookings();

beforeEach(() => {
  vi.clearAllMocks();
  stripe.mockReset();
  vi.stubGlobal("fetch", stripe);
  env.STRIPE_SECRET_KEY = "sk_test";
  db.$transaction.mockImplementation((run) => run(db));
  db.booking.findMany.mockResolvedValue([booking]);
  db.booking.findUnique.mockResolvedValue(booking);
});
afterEach(() => {
  env.STRIPE_SECRET_KEY = key;
  vi.unstubAllGlobals();
  if (vi.isMockFunction(console.error)) console.error.mockRestore();
});

describe("unpaid booking sweep", () => {
  it("closes an open session and verifies expiry before cancelling", async () => {
    stripe.mockResolvedValueOnce(Response.json(open)).mockResolvedValueOnce(Response.json(expired)).mockResolvedValueOnce(Response.json(expired));
    expect(await sweep()).toBe(1);
    expect(stripe.mock.calls.map(([url, options]) => [url.split("/sessions/")[1], options.method ?? "GET"])).toEqual([
      ["cs_1?expand[]=payment_intent", "GET"], ["cs_1/expire", "POST"], ["cs_1?expand[]=payment_intent", "GET"]
    ]);
    expect(db.payment.update.mock.calls[0][0].data.status).toBe("FAILED");
    expect(db.booking.update.mock.calls[0][0].data.status).toBe("CANCELLED");
    expect(db.bookingDispatch.updateMany).toHaveBeenCalledOnce();
    expect(db.firstRidePromotionRedemption.findUnique).toHaveBeenCalledOnce();
  });

  it("leaves an uncertain close untouched and retries on the next sweep", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    stripe.mockResolvedValueOnce(Response.json(open)).mockRejectedValueOnce(new Error("timeout"));
    expect(await sweep()).toBe(0);
    expect(db.$transaction).not.toHaveBeenCalled();
    stripe.mockResolvedValueOnce(Response.json(expired));
    expect(await sweep()).toBe(1);
  });

  it.each([
    { ...open, status: "complete" },
    { ...expired, payment_intent: { id: "pi_1", status: "processing" } },
    { ...expired, payment_status: undefined },
    { ...expired, client_reference_id: "other" }
  ])("defers ambiguous or unrelated sessions %#", async (session) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    stripe.mockResolvedValueOnce(Response.json(session));
    expect(await sweep()).toBe(0);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it.each([["requires_capture", "AUTHORIZED"], ["succeeded", "CAPTURED"]])("reconciles %s winning a close race", async (status, expected) => {
    stripe.mockResolvedValueOnce(Response.json(open)).mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(
      Response.json({ ...open, status: "complete", payment_status: "paid", payment_intent: { id: "pi_1", amount: 1200, status } })
    );
    expect(await sweep()).toBe(0);
    expect(db.payment.update.mock.calls[0][0].data.status).toBe(expected);
    expect(dispatchBookingToEligibleDrivers).toHaveBeenCalledWith(booking.id);
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  it("does not trust a successful close if Stripe still reports open", async () => {
    stripe.mockImplementation(async () => Response.json(open));
    expect(await sweep()).toBe(0);
    expect(stripe).toHaveBeenCalledTimes(3);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("defers missing credentials and still processes unrelated bookings", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    env.STRIPE_SECRET_KEY = undefined;
    const other = { ...booking, id: "other", payment: null };
    db.booking.findMany.mockResolvedValue([booking, other]);
    db.booking.findUnique.mockResolvedValue(other);
    expect(await sweep()).toBe(1);
    expect(db.booking.update.mock.calls[0][0].where.id).toBe("other");
    expect(stripe).not.toHaveBeenCalled();
  });

  it("checks legacy Checkout references before cancelling", async () => {
    const legacy = { ...booking, payment: { ...payment, stripeCheckoutSessionId: null, providerReference: "cs_1" } };
    db.booking.findMany.mockResolvedValue([legacy]);
    db.booking.findUnique.mockResolvedValue(legacy);
    stripe.mockResolvedValueOnce(Response.json(expired));
    expect(await sweep()).toBe(1);
    expect(stripe).toHaveBeenCalledOnce();
  });

  it("rechecks session identity and payment status after Stripe responds", async () => {
    for (const change of [{ stripeCheckoutSessionId: "cs_new" }, { status: "RECORDED" }]) {
      db.booking.findUnique.mockResolvedValueOnce({ ...booking, payment: { ...payment, ...change } });
      stripe.mockResolvedValueOnce(Response.json(expired));
      expect(await sweep()).toBe(0);
    }
    expect(db.payment.update).not.toHaveBeenCalled();
  });

  it("rechecks the deadline and skips Stripe for bookings without a checkout", async () => {
    db.booking.findMany.mockResolvedValue([{ ...booking, payment: null }]);
    db.booking.findUnique.mockResolvedValueOnce({ ...booking, payment: null, createdAt: new Date() })
      .mockResolvedValueOnce({ ...booking, payment: null });
    expect(await sweep()).toBe(0);
    expect(await sweep()).toBe(1);
    expect(stripe).not.toHaveBeenCalled();
  });

  it("blocks late checkout and reuses a live session inside the window", async () => {
    const input = { bookingId: booking.id, amount: 12, currency: "CAD", description: "Trip", publicApiBaseUrl: "https://example.org" };
    await expect(startBookingCheckout(booking as never, input)).rejects.toMatchObject({ code: "PAYMENT_WINDOW_CLOSED" });
    stripe.mockResolvedValueOnce(Response.json(open));
    const result = await startBookingCheckout({ ...booking, createdAt: new Date() } as never, input);
    expect(result.session.url).toBe(open.url);
    expect(stripe).toHaveBeenCalledOnce();
  });
});
