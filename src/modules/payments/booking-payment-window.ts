import type { Booking } from "@prisma/client";
import { AppError } from "../../common/AppError.js";

export const bookingPaymentWindowMs = 15 * 60_000;

/** Determine the latest time at which a booking can be paid. */
export function bookingPaymentDeadline(input: {
  startedAt: Date;
  requestType: "NOW" | "LATER";
  scheduledStartAt: Date;
}): Date {
  const deadline = new Date(input.startedAt.getTime() + bookingPaymentWindowMs);
  return input.requestType === "LATER" && input.scheduledStartAt < deadline
    ? input.scheduledStartAt
    : deadline;
}

type PaymentWindowBooking = Pick<Booking, "createdAt" | "requestType" | "scheduledStartAt" | "status">;

export function paymentDeadlineForBooking(booking: PaymentWindowBooking) {
  return bookingPaymentDeadline({ ...booking, startedAt: booking.createdAt });
}

export function assertPaymentWindowOpen(booking: PaymentWindowBooking) {
  if (booking.status === "CANCELLED" ||
      (booking.status === "AWAITING_PAYMENT" && paymentDeadlineForBooking(booking) <= new Date())) {
    throw new AppError("The payment window has closed. Please check your booking status.", 409, "PAYMENT_WINDOW_CLOSED");
  }
}
