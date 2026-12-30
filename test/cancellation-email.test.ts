import { expect, it } from "vitest";
import { cancellationEmail } from "../src/modules/payments/cancellation-email.js";

const booking = { scheduledStartAt: new Date("2026-12-30T01:20:00Z"), overnight: false, expectedDurationMinutes: 120 };
const job = {
  reason: "CUSTOMER", state: "SUCCEEDED", createdAt: new Date("2026-12-30T00:22:00Z"),
  feeCents: 2750, amountCents: 5500, refundCents: 2750, currency: "CAD"
} as const;

it("explains the fee and confirmed partial refund in both email formats", () => {
  const email = cancellationEmail(booking, job, "Booking cancelled.");
  for (const body of [email.text, email.html]) {
    expect(body).toContain("less than one hour before your scheduled pickup");
    expect(body).toContain("50% cancellation fee");
    expect(body).toContain("You paid CAD 55.00. The cancellation fee is CAD 27.50.");
    expect(body).toContain("confirmed your refund of CAD 27.50");
  }
});

it.each([[true, 120], [false, 1440]] as const)("uses the longer cutoff for overnight %s, duration %i", (overnight, expectedDurationMinutes) => {
  const email = cancellationEmail({ ...booking, overnight, expectedDurationMinutes }, { ...job, state: "REFUND_PENDING" }, "");
  expect(email.text).toContain("less than 48 hours");
  expect(email.text).toContain("CAD 27.50 is pending");
  expect(email.text).not.toContain("confirmed");
});

it("does not describe a past pickup as upcoming", () => {
  expect(cancellationEmail(booking, { ...job, createdAt: booking.scheduledStartAt }, "").text).toContain("at or after");
});

it("keeps the existing summary for full refunds and reviews", () => {
  for (const other of [{ ...job, feeCents: 0, refundCents: 5500 }, { ...job, state: "MANUAL_REVIEW" as const }]) {
    expect(cancellationEmail(booking, other, "Summary")).toEqual({ text: "Summary", html: "<p>Summary</p>" });
  }
});
