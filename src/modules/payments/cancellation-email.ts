import type { Booking, BookingCancellation } from "@prisma/client";
import { cancellationCutoffHours } from "./cancellation-policy.js";

export function cancellationEmail(
  booking: Pick<Booking, "scheduledStartAt" | "overnight" | "expectedDurationMinutes">,
  job: Pick<BookingCancellation, "reason" | "state" | "createdAt" | "feeCents" | "amountCents" | "refundCents" | "currency">,
  summary: string
) {
  let paragraphs = [summary];
  if (job.reason === "CUSTOMER" && job.feeCents > 0 &&
      (job.state === "SUCCEEDED" || job.state === "REFUND_PENDING")) {
    const cutoff = cancellationCutoffHours(booking) === 48 ? "48 hours" : "one hour";
    const timing = job.createdAt >= booking.scheduledStartAt
      ? "at or after your scheduled pickup time"
      : `less than ${cutoff} before your scheduled pickup`;
    const money = (cents: number) => `${job.currency} ${(cents / 100).toFixed(2)}`;
    const refund = money(job.refundCents);
    paragraphs = [
      "Your booking has been cancelled.",
      `Your driver had already accepted the trip when you cancelled ${timing}. Under our cancellation policy, a 50% cancellation fee applies.`,
      `You paid ${money(job.amountCents)}. The cancellation fee is ${money(job.feeCents)}.`,
      job.state === "SUCCEEDED" ? `We’ve confirmed your refund of ${refund}.` : `Your refund of ${refund} is pending.`
    ];
  }

  return {
    text: paragraphs.join("\n\n"),
    html: paragraphs.map(line => "<p>" + line.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;") + "</p>").join("")
  };
}
