import { describe, expect, it } from "vitest";
import { bookingPaymentDeadline } from "../src/modules/payments/booking-payment-window.js";

describe("booking payment deadline", () => {
  const startedAt = new Date("2026-12-24T15:00:00Z");

  it("gives Book now fifteen minutes even if its provisional start is earlier", () => {
    expect(bookingPaymentDeadline({ startedAt, requestType: "NOW", scheduledStartAt: new Date("2026-12-24T15:02:00Z") }).toISOString()).toBe("2026-12-24T15:15:00.000Z");
  });

  it("ends a scheduled booking's window at the earlier of fifteen minutes and its start", () => {
    expect(bookingPaymentDeadline({ startedAt, requestType: "LATER", scheduledStartAt: new Date("2026-12-24T15:10:00Z") }).toISOString()).toBe("2026-12-24T15:10:00.000Z");
    expect(bookingPaymentDeadline({ startedAt, requestType: "LATER", scheduledStartAt: new Date("2026-12-24T17:00:00Z") }).toISOString()).toBe("2026-12-24T15:15:00.000Z");
  });
});
