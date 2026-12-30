import { describe, expect, it, vi, afterEach } from "vitest";
import type { BookingCancellation } from "@prisma/client";
import { cancellationFee } from "../src/modules/payments/cancellation-policy.js";
import { reconcileRefund } from "../src/modules/payments/stripe-refund.js";
import { calculateBookingSettlement } from "../src/modules/settlements/settlement-calculation.js";

vi.mock("../src/config/env.js", () => ({ env: { STRIPE_SECRET_KEY: "test" } }));
const now = new Date("2027-03-01T12:00:00Z");
const trip = { scheduledStartAt: now, acceptedAt: now, assignedDriverId: "driver", overnight: false, expectedDurationMinutes: 120 };
describe("cancellation fees", () => {
  it.each([[false,120,60,0],[false,120,59,2750],[true,120,2880,0],[true,120,2879,2750],[false,1440,120,2750]] as const)(
    "overnight %s, duration %i, notice %i minutes", (overnight, expectedDurationMinutes, minutes, fee) => {
      expect(cancellationFee({ ...trip, overnight, expectedDurationMinutes, scheduledStartAt: new Date(+now + minutes*60000) }, "CUSTOMER", 5500, now)).toBe(fee);
    });
  it("waives operational, unmatched and pre-acceptance fees", () => {
    expect(cancellationFee(trip, "OPERATOR", 5500, now)).toBe(0);
    expect(cancellationFee(trip, "NO_DRIVER", 5500, now)).toBe(0);
    expect(cancellationFee({ ...trip, acceptedAt: null }, "CUSTOMER", 5500, now)).toBe(0);
  });
  it("never pays a driver from cancellation fees", () => {
    expect(calculateBookingSettlement({ status: "CANCELLED", fareEstimate: 55, payment: { amount: 55 } },30).driverShareAmount).toBe(0);
  });
});
const job = { bookingId: "booking", paymentId: "payment", intentId: "pi_test", currency: "CAD", refundCents: 2750, amountCents: 5500 } as BookingCancellation;
const refund = { id: "re_test", metadata: { cancellation: "booking" }, currency: "cad", payment_intent: "pi_test", amount: 2750, status: "succeeded" };
afterEach(() => vi.unstubAllGlobals());
it("recovers a lost response without another POST and flags unrelated refunds", async () => {
  for (const existing of [refund, { ...refund, metadata: {} }]) {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ id: "pi_test", currency: "cad", amount_received: 5500, status: "succeeded" }))
      .mockResolvedValueOnce(Response.json({ data: [existing], has_more: false }));
    vi.stubGlobal("fetch",fetch);
    expect((await reconcileRefund(job)).state).toBe(existing === refund ? "SUCCEEDED" : "MANUAL_REVIEW");
    expect(fetch).toHaveBeenCalledTimes(2);
  }
});
it.each([["pending","REFUND_PENDING"],["failed","FAILED"],["succeeded","SUCCEEDED"]])("checks provider status %s", async (status,state) => {
  vi.stubGlobal("fetch",vi.fn().mockResolvedValue(Response.json({ ...refund, status })));
  expect((await reconcileRefund({ ...job, refundId: refund.id })).state).toBe(state);
});
