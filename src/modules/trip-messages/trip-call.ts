import { AppError } from "../../common/AppError.js";
import { prisma } from "../../lib/prisma.js";

export function dialableNumber(value?: string | null) {
  const digits = value?.replace(/[ ().-]/g, "");
  if (!digits) return null;
  if (/^[2-9]\d{2}[2-9]\d{6}$/.test(digits)) return "+1" + digits;
  if (/^1[2-9]\d{2}[2-9]\d{6}$/.test(digits)) return "+" + digits;
  return /^\+[1-9]\d{7,14}$/.test(digits) ? digits : null;
}

export async function tripCallNumber(bookingId: string, assignedDriverId: string, auth: { role: string; userId: string }) {
  if (auth.role !== "driver" && auth.role !== "customer") {
    throw new AppError("Only trip participants can call.", 403, "FORBIDDEN");
  }
  // The assignment presented on the phone must still be current at confirmation.
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      status: true, assignedDriverId: true, completedAt: true, cancelledAt: true,
      cancellation: { select: { bookingId: true } },
      customer: { select: { userId: true, user: { select: { phone: true } } } },
      guestBooking: { select: { phone: true } },
      assignedDriver: { select: {
        userId: true, approvedAt: true, user: { select: { phone: true, status: true } },
        application: { select: { phone: true, userId: true } }
      } }
    }
  });
  const driver = booking?.assignedDriver;
  const isDriver = auth.role === "driver";
  if (!booking || !driver?.approvedAt || driver.user.status !== "ACTIVE" ||
      booking.assignedDriverId !== assignedDriverId ||
      (isDriver ? driver.userId : booking.customer.userId) !== auth.userId ||
      !["ACCEPTED", "ENROUTE", "ACTIVE"].includes(booking.status) ||
      booking.cancellation || booking.cancelledAt || booking.completedAt) {
    throw new AppError("Calling is unavailable for this trip.", 404, "CALL_UNAVAILABLE");
  }

  const number = dialableNumber(isDriver
    ? booking.guestBooking?.phone ?? booking.customer.user.phone
    : driver.user.phone || (driver.application?.userId === driver.userId ? driver.application.phone : null));
  if (!number) throw new AppError("No phone number is available. Try trip messages.", 409, "PHONE_UNAVAILABLE");
  return number;
}
