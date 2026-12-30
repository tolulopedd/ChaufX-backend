import { pickupProvince } from "../bookings/offer-region.js";
import { requestCancellation, recordTransferRefund } from "../payments/booking-cancellation.js";
import { randomBytes } from "node:crypto";
import { audienceEmail } from "./audience-email.js";
import type { Payment } from "@prisma/client";
import { assertPaymentWindowOpen, bookingPaymentWindowMs, paymentDeadlineForBooking } from "../payments/booking-payment-window.js";
import { confirmUnpaidCheckout } from "../payments/payments.routes.js";
import {
  AccountStatus,
  BookingPaymentMethod,
  BookingStatus,
  DriverApplicationReviewAuthor,
  DriverApplicationReviewEvent,
  MembershipBillingCycle,
  MembershipStatus,
  MembershipTier,
  PaymentStatus,
  PromotionDiscountType,
  TripStatus,
  UserRole,
  type Prisma
} from "@prisma/client";
import { Router, type Response } from "express";
import { constants as fsConstants } from "node:fs";
import { access } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { asyncHandler, paramValue } from "../../lib/http.js";
import { prisma } from "../../lib/prisma.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";
import { createAuditLog } from "../../lib/audit.js";
import { AppError } from "../../common/AppError.js";
import { createDocumentAccessUrl, isS3DocumentReference } from "../../lib/document-storage.js";
import { sendTransactionalEmail } from "../../lib/email.js";
import { env } from "../../config/env.js";
import { hashPassword } from "../../lib/auth.js";
import { DRIVER_WELCOME_PASSWORD_TTL_MS, issuePasswordResetToken } from "../../lib/password-reset.js";
import {
  DRIVER_ABSTRACT_SUBMISSION_TTL_MS,
  DRIVER_APPLICATION_UPDATE_TTL_MS,
  issueEmailVerificationToken
} from "../../lib/email-verification.js";
import { EmailVerificationPurpose } from "@prisma/client";
import { calculateBookingSettlement } from "../settlements/settlement-calculation.js";
import { firstRidePromotionConfigId, releaseFirstRidePromotion } from "../promotions/first-ride-promotion.service.js";
import {
  createBookingRecord,
  dispatchBookingToEligibleDrivers,
  findMatchingAwaitingPaymentBooking,
  resolveBookingPricing
} from "../bookings/booking.service.js";
import { notifyUser } from "../../lib/notifications.js";
import { NotificationChannel, NotificationType } from "@prisma/client";

export const adminRoutes = Router();

adminRoutes.use(requireAuth, requireRole(["admin"]));
adminRoutes.use("/admin/audience-email", audienceEmail);

const canadaRegions = [
  "Alberta",
  "British Columbia",
  "Manitoba",
  "New Brunswick",
  "Newfoundland and Labrador",
  "Northwest Territories",
  "Nova Scotia",
  "Nunavut",
  "Ontario",
  "Prince Edward Island",
  "Quebec",
  "Saskatchewan",
  "Yukon"
] as const;

const provincePricingPrefix = "PROVINCE::";
const cityPricingPrefix = "CITY::";
const fallbackPricingPrefix = "FALLBACK::";
const settlementConfigPrefix = "SETTLEMENT::";
const platformSharePercentCode = `${settlementConfigPrefix}PLATFORM_SHARE_PERCENT`;
const fallbackFlatFeeCode = `${fallbackPricingPrefix}FLAT_FEE`;
const fallbackMinHoursCode = `${fallbackPricingPrefix}MIN_HOURS`;
const tritonCriminalCheckEnglishUrl = "https://secure.tritoncanada.ca/Eiv/InitiateEiv?id=c01c17a3-10f6-fdfd-f460-831fb25a3dc7&language=en";
const tritonCriminalCheckFrenchUrl = "https://secure.tritoncanada.ca/Eiv/InitiateEiv?id=c01c17a3-10f6-fdfd-f460-831fb25a3dc7&language=fr";

function disableResponseCache(response: Response) {
  response.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  response.set("Pragma", "no-cache");
  response.set("Expires", "0");
}

function firstNameFromFullName(fullName: string) {
  return fullName.trim().split(/\s+/)[0] ?? fullName.trim();
}

const interacRecipientEmail = "payment@chaufx.ca";

function assistedBookingReference(bookingId: string) {
  return `CHX-TRIP-${bookingId.replace(/-/g, "").slice(-10).toUpperCase()}`;
}

export function isValidAssistedBookingStartTime(requestType: "NOW" | "LATER", scheduledStartAt: Date, now = new Date()) {
  return requestType === "NOW"
    ? scheduledStartAt.getTime() >= now.getTime()
    : scheduledStartAt.getTime() >= now.getTime() + 60 * 60_000;
}

export function canConfirmAdminAssistedInteracPayment(input: {
  method: BookingPaymentMethod;
  paymentStatus: PaymentStatus;
  bookingStatus: BookingStatus;
  adminAssistedAt: Date | null;
}) {
  return input.method === BookingPaymentMethod.INTERAC &&
    input.paymentStatus === PaymentStatus.PENDING &&
    input.bookingStatus === BookingStatus.AWAITING_PAYMENT &&
    Boolean(input.adminAssistedAt);
}

type CancelledPendingPaymentBooking = {
  id: string;
  customerUserId: string;
  customerEmail: string;
  customerName: string;
  assisted: boolean;
};

async function cancelUnpaidBooking(
  bookingId: string,
  reason: string,
  candidate: { payment: Payment | null },
  expired: boolean
): Promise<CancelledPendingPaymentBooking | null> {
  if (candidate.payment && (!["PENDING", "FAILED"].includes(candidate.payment.status) ||
      candidate.payment.interacTransferConfirmedAt)) return null;
  if (!await confirmUnpaidCheckout(bookingId, candidate.payment)) return null;
  return prisma.$transaction(async (tx) => {
    // Payment confirmation and cancellation can be actioned at nearly the
    // same time. Lock the booking so only one terminal transition wins.
    await tx.$queryRaw`SELECT id FROM "Booking" WHERE id = ${bookingId} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM "Payment" WHERE "bookingId" = ${bookingId} FOR UPDATE`;
    const booking = await tx.booking.findUnique({
      where: { id: bookingId },
      include: { cancellation: true, payment: true, customer: { include: { user: true } }, guestBooking: true }
    });
    if (
      !booking || booking.cancellation ||
      booking.status !== BookingStatus.AWAITING_PAYMENT ||
      booking.assignedDriverId ||
      (expired && paymentDeadlineForBooking(booking) > new Date()) ||
      booking.payment?.id !== candidate.payment?.id ||
      booking.payment?.updatedAt.getTime() !== candidate.payment?.updatedAt.getTime() ||
      booking.payment?.stripeCheckoutSessionId !== candidate.payment?.stripeCheckoutSessionId ||
      booking.payment?.stripePaymentIntentId !== candidate.payment?.stripePaymentIntentId ||
      booking.payment?.providerReference !== candidate.payment?.providerReference ||
      booking.payment?.interacTransferConfirmedAt ||
      (booking.payment && booking.payment.status !== PaymentStatus.PENDING && booking.payment.status !== PaymentStatus.FAILED)
    ) {
      return null;
    }

    const now = new Date();
    if (booking.payment) {
      await tx.payment.update({
        where: { id: booking.payment.id },
        data: { status: PaymentStatus.FAILED, notes: reason }
      });
    }
    await tx.booking.update({
      where: { id: booking.id },
      data: { status: BookingStatus.CANCELLED, cancelledAt: now }
    });
    await tx.bookingDispatch.updateMany({
      where: { bookingId: booking.id, status: "PENDING" },
      data: { status: "EXPIRED", respondedAt: now }
    });
    await releaseFirstRidePromotion(tx, booking.id);

    return {
      id: booking.id,
      assisted: Boolean(booking.adminAssistedAt),
      customerUserId: booking.customer.userId,
      customerEmail: booking.guestBooking?.email ?? booking.customer.user.email,
      customerName: booking.guestBooking?.fullName ?? booking.customer.user.fullName
    };
  });
}

async function notifyPendingPaymentBookingCancellation(
  booking: CancelledPendingPaymentBooking,
  reason: "ADMIN_CANCELLED" | "PAYMENT_WINDOW_EXPIRED",
  actorId?: string
) {
  const expired = reason === "PAYMENT_WINDOW_EXPIRED";
  const message = expired
    ? "Your booking was cancelled because payment was not completed within 15 minutes or before scheduled pickup, whichever came first."
    : "Your booking was cancelled before payment was confirmed.";
  await createAuditLog({
    actorId,
    action: expired ? (booking.assisted ? "ADMIN_ASSISTED_BOOKING_PAYMENT_EXPIRED" : "BOOKING_PAYMENT_EXPIRED") : "ADMIN_ASSISTED_BOOKING_CANCELLED",
    entityType: "Booking",
    entityId: booking.id,
    details: { reason }
  });
  await notifyUser({
    userId: booking.customerUserId,
    type: NotificationType.BOOKING_SUBMITTED,
    title: "Booking cancelled",
    body: message,
    channel: NotificationChannel.IN_APP,
    dedupeKey: `assisted-booking-cancelled:${booking.id}`
  });
  await sendTransactionalEmail({
    to: booking.customerEmail,
    subject: "Your ChaufX booking was cancelled",
    text: `Hello ${firstNameFromFullName(booking.customerName)},\n\n${message}\n\nChaufX Team`,
    html: `<div style="font-family:Arial,sans-serif;color:#0f172a;line-height:1.6"><p>Hello ${escapeHtml(firstNameFromFullName(booking.customerName))},</p><p>${escapeHtml(message)}</p><p>ChaufX Team</p></div>`
  }).catch((error) => console.error("Unable to send pending-payment booking cancellation email", error));
}

// Rotate through batches so unresolved Stripe checks cannot block newer bookings.
let lastCheckedId: string | undefined;

let expirySweep: Promise<number> | undefined;

export function cancelExpiredUnpaidAssistedBookings(limit = 25) {
  expirySweep ??= sweepUnpaidBookings(limit).finally(() => { expirySweep = undefined; });
  return expirySweep;
}

async function sweepUnpaidBookings(limit: number) {
  const now = new Date();
  const candidates = await prisma.booking.findMany({
    where: {
      status: BookingStatus.AWAITING_PAYMENT,
      assignedDriverId: null,
      cancellation: null,
      id: lastCheckedId ? { gt: lastCheckedId } : undefined,
      OR: [
        { createdAt: { lte: new Date(now.getTime() - bookingPaymentWindowMs) } },
        { requestType: "LATER", scheduledStartAt: { lte: now } }
      ],
      AND: [{ OR: [
        { payment: null },
        { payment: { is: { status: { in: ["PENDING", "FAILED"] }, interacTransferConfirmedAt: null } } }
      ] }]
    },
    select: { id: true, payment: true },
    orderBy: { id: "asc" },
    take: limit
  });
  lastCheckedId = candidates.length === limit ? candidates.at(-1)?.id : undefined;
  let cancelled = 0;
  for (const candidate of candidates) {
    try {
      const booking = await cancelUnpaidBooking(candidate.id, "Booking payment window expired.", candidate, true);
      if (!booking) continue;
      cancelled += 1;
      await notifyPendingPaymentBookingCancellation(booking, "PAYMENT_WINDOW_EXPIRED");
    } catch (error) {
      console.error("Unable to process booking expiry", candidate.id, error);
    }
  }
  return cancelled;
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" })[character] ?? character);
}

const pickupTimeZones: Record<string, string> = {
  Ontario: "America/Toronto", Manitoba: "America/Winnipeg", Alberta: "America/Edmonton",
  "British Columbia": "America/Vancouver", Saskatchewan: "America/Regina", Quebec: "America/Toronto",
  "Nova Scotia": "America/Halifax", "Prince Edward Island": "America/Halifax",
  "New Brunswick": "America/Moncton", "Newfoundland and Labrador": "America/St_Johns"
};

export function assistedBookingEmail(input: {
  zoneCode: string;
  fullName: string;
  reference: string;
  amount: number;
  pickupLocation: string;
  destinationLocation: string;
  scheduledStartAt: Date;
  hours: number;
}) {
  const firstName = escapeHtml(firstNameFromFullName(input.fullName));
  const route = `${escapeHtml(input.pickupLocation)}${input.destinationLocation === "Destination to be confirmed" ? "" : ` to ${escapeHtml(input.destinationLocation)}`}`;
  const date = input.scheduledStartAt.toLocaleString("en-CA", {
    timeZone: pickupTimeZones[pickupProvince(input) ?? ""] ?? "UTC", timeZoneName: "short",
    year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit"
  });
  const amount = `$${input.amount.toFixed(2)} CAD`;
  const text = `Hello ${firstNameFromFullName(input.fullName)},\n\nYour ChaufX booking is awaiting payment. Please pay within 15 minutes or before scheduled pickup, whichever comes first.\n\nBooking reference: ${input.reference}\nTrip: ${input.pickupLocation}${input.destinationLocation === "Destination to be confirmed" ? "" : ` to ${input.destinationLocation}`}\nDate and time: ${date}\nDuration: ${input.hours} hours\nAmount payable: ${amount}\n\nSend an Interac e-Transfer to ${interacRecipientEmail}. Include ${input.reference} in the transfer message. Your booking is activated and routed to drivers only after ChaufX confirms receipt.\n\nChaufX Team`;
  return {
    subject: `ChaufX booking payment instructions — ${input.reference}`,
    text,
    html: `<div style="font-family:Arial,sans-serif;color:#0f172a;line-height:1.6;max-width:620px"><p>Hello ${firstName},</p><p>Your ChaufX booking is awaiting payment. Please pay within 15 minutes or before scheduled pickup, whichever comes first.</p><p><strong>Booking reference:</strong> ${input.reference}<br/><strong>Trip:</strong> ${route}<br/><strong>Date and time:</strong> ${date}<br/><strong>Duration:</strong> ${input.hours} hours<br/><strong>Amount payable:</strong> ${amount}</p><p>Send an Interac e-Transfer to <strong>${interacRecipientEmail}</strong>. Include <strong>${input.reference}</strong> in the transfer message.</p><p>Your booking is activated and routed to drivers only after ChaufX confirms receipt.</p><p>ChaufX Team</p></div>`
  };
}

function buildDriverAvailabilitySummary(rawAvailabilitySchedule?: string | null) {
  const rawValue = String(rawAvailabilitySchedule ?? "").trim();
  if (!rawValue) {
    return null;
  }

  const details = Object.fromEntries(
    rawValue
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const separator = line.indexOf(":");
        if (separator === -1) {
          return [line, ""];
        }

        return [line.slice(0, separator).trim(), line.slice(separator + 1).trim()];
      })
  ) as Record<string, string>;

  const preferredWorkingHours = details["Preferred working hours"];
  const weeklyAvailability = details["Availability per week"];

  if (!preferredWorkingHours && !weeklyAvailability) {
    return rawValue.length <= 240 ? rawValue : null;
  }

  return [
    preferredWorkingHours ? `Preferred working hours: ${preferredWorkingHours}` : null,
    weeklyAvailability ? `Availability per week: ${weeklyAvailability}` : null
  ]
    .filter(Boolean)
    .join("\n");
}

const DRIVER_APP_STORE_URL = "https://apps.apple.com/ca/app/chaufx-driver/id6782411963";
const DRIVER_GOOGLE_PLAY_URL = "https://play.google.com/store/apps/details?id=ca.chaufx.driver&pcampaignid=web_share";

function buildDriverApplicationStatusEmail(params: {
  decision: "approved" | "rejected" | "additional_info";
  fullName: string;
  email: string;
  note: string;
  setPasswordUrl?: string;
  applicationUpdateUrl?: string;
}) {
  const firstName = firstNameFromFullName(params.fullName);
  const statusUrl = new URL("/driver/status", env.CLIENT_APP_URL);
  statusUrl.searchParams.set("email", params.email);

  if (params.decision === "approved") {
    return {
      subject: "Welcome to ChaufX Driver - set your password",
      html: `
        <div style="font-family: Arial, sans-serif; color: #0f172a; line-height: 1.7; max-width: 620px; margin: 0 auto;">
          <p style="margin: 0 0 16px;">Dear ${firstName},</p>
          <p style="margin: 0 0 16px;">Your ChaufX driver application has been approved.</p>
          <p style="margin: 0 0 16px;">${params.note}</p>
          <p style="margin: 24px 0;">
            <a href="${params.setPasswordUrl}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:14px 24px;border-radius:999px;background:#2563eb;color:#ffffff;text-decoration:none;font-weight:600;">
              Set your password
            </a>
          </p>
          <p style="margin: 0 0 16px;">After setting your password, download the <strong>ChaufX Driver</strong> app and sign in with your approved email address and new password.</p>
          <p style="margin: 0 0 24px;">
            <a href="${DRIVER_APP_STORE_URL}" target="_blank" rel="noopener noreferrer" style="display:inline-block;margin:0 10px 10px 0;padding:12px 18px;border-radius:999px;background:#0f172a;color:#ffffff;text-decoration:none;font-weight:600;">
              Download on the App Store
            </a>
            <a href="${DRIVER_GOOGLE_PLAY_URL}" target="_blank" rel="noopener noreferrer" style="display:inline-block;margin:0 10px 10px 0;padding:12px 18px;border-radius:999px;background:#0f172a;color:#ffffff;text-decoration:none;font-weight:600;">
              Get it on Google Play
            </a>
          </p>
          <p style="margin: 0;">Your password setup link expires in 24 hours.</p>
          <p style="margin: 24px 0 0;">Regards,<br />ChaufX Team</p>
        </div>
      `,
      text: `Dear ${firstName},\n\nYour ChaufX driver application has been approved. ${params.note}\n\nSet your password: ${params.setPasswordUrl}\n\nAfter setting your password, download the ChaufX Driver app and sign in with your approved email address and new password.\n\nApp Store: ${DRIVER_APP_STORE_URL}\nGoogle Play: ${DRIVER_GOOGLE_PLAY_URL}\n\nYour password setup link expires in 24 hours.\n\nRegards,\nChaufX Team`
    };
  }

  if (params.decision === "additional_info") {
    return {
      subject: "Additional information is required for your ChaufX application",
      html: `
        <div style="font-family: Arial, sans-serif; color: #0f172a; line-height: 1.7; max-width: 620px; margin: 0 auto;">
          <p style="margin: 0 0 16px;">Dear ${firstName},</p>
          <p style="margin: 0 0 16px;">Additional information is required to continue reviewing your ChaufX driver application.</p>
          <p style="margin: 0 0 16px;">${params.note}</p>
          <p style="margin: 24px 0;">
            <a href="${params.applicationUpdateUrl}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:14px 24px;border-radius:999px;background:#2563eb;color:#ffffff;text-decoration:none;font-weight:600;">
              Update application
            </a>
          </p>
          <p style="margin: 0;">This link expires in 48 hours.</p>
          <p style="margin: 24px 0 0;">Regards,<br />ChaufX Team</p>
        </div>
      `,
      text: `Dear ${firstName}, additional information is required to continue reviewing your ChaufX driver application. ${params.note} Update application: ${params.applicationUpdateUrl} This link expires in 48 hours.\n\nRegards,\nChaufX Team`
    };
  }

  return {
    subject: "Update on your ChaufX driver application",
    html: `
      <div style="font-family: Arial, sans-serif; color: #0f172a; line-height: 1.7; max-width: 620px; margin: 0 auto;">
        <p style="margin: 0 0 16px;">Dear ${firstName},</p>
        <p style="margin: 0 0 16px;">Thank you for your interest in becoming a driver with ChaufX and for taking the time to complete your application.</p>
        <p style="margin: 0 0 16px;">After reviewing your application, we are unable to proceed with your driver onboarding at this time.</p>
        <p style="margin: 0 0 16px;">${params.note}</p>
        <p style="margin: 0 0 16px;">You can review your application status and any additional information using the link below:</p>
        <p style="margin: 24px 0;">
          <a href="${statusUrl.toString()}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:14px 24px;border-radius:999px;background:#2563eb;color:#ffffff;text-decoration:none;font-weight:600;">
            Check Application Status
          </a>
        </p>
        <p style="margin: 0;">Thank you for your interest in ChaufX. We wish you all the best.</p>
        <p style="margin: 24px 0 0;">Regards,<br />ChaufX Team</p>
      </div>
    `,
    text: `Dear ${firstName},\n\nThank you for your interest in becoming a driver with ChaufX and for taking the time to complete your application.\n\nAfter reviewing your application, we are unable to proceed with your driver onboarding at this time.\n\n${params.note}\n\nYou can review your application status and any additional information using the link below:\n${statusUrl.toString()}\n\nThank you for your interest in ChaufX. We wish you all the best.\n\nRegards,\nChaufX Team`
  };
}

function buildCriminalCheckInvitationEmail(params: { fullName: string; note: string }) {
  const firstName = firstNameFromFullName(params.fullName);

  return {
    subject: "Continue your ChaufX criminal record verification",
    html: `
      <div style="font-family: Arial, sans-serif; color: #0f172a; line-height: 1.7; max-width: 620px; margin: 0 auto;">
        <p style="margin: 0 0 16px;">Dear ${firstName},</p>
        <p style="margin: 0 0 16px;">Your driver abstract review is complete. Please continue with your <strong>Criminal Record and</strong> judicial matters check.</p>
        <p style="margin: 0 0 16px;">ChaufX will cover the cost of this verification. There is no charge to you.</p>
        <p style="margin: 0 0 16px;">${params.note}</p>
        <p style="margin: 24px 0 12px;">Choose your preferred language:</p>
        <p style="margin: 0 0 12px;">
          <a href="${tritonCriminalCheckEnglishUrl}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:14px 24px;border-radius:999px;background:#2563eb;color:#ffffff;text-decoration:none;font-weight:600;">Continue in English</a>
        </p>
        <p style="margin: 0;">
          <a href="${tritonCriminalCheckFrenchUrl}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:14px 24px;border-radius:999px;background:#2563eb;color:#ffffff;text-decoration:none;font-weight:600;">Continuer en français</a>
        </p>
        <p style="margin: 24px 0 0;">Regards,<br />ChaufX Team</p>
      </div>
    `,
    text: `Dear ${firstName}, your driver abstract review is complete. Please continue with your Criminal Record and judicial matters check. ChaufX will cover the cost of this verification. There is no charge to you. ${params.note} English: ${tritonCriminalCheckEnglishUrl} French: ${tritonCriminalCheckFrenchUrl}\n\nRegards,\nChaufX Team`
  };
}

function buildDriverAbstractReminderEmail(params: { fullName: string; driverAbstractUrl: string }) {
  const firstName = firstNameFromFullName(params.fullName);

  return {
    subject: "Complete your ChaufX Driver Abstract check",
    html: `
      <div style="font-family: Arial, sans-serif; color: #0f172a; line-height: 1.7; max-width: 620px; margin: 0 auto;">
        <p style="margin: 0 0 16px;">Dear ${firstName},</p>
        <p style="margin: 0 0 16px;">We noticed that you have not yet completed your Driver Abstract check on our partner Triton’s website.</p>
        <p style="margin: 0 0 16px;">Please use the link below to complete your <strong>Triton Driver Abstract Check</strong>. Once completed, return to the ChaufX platform and submit your application for review.</p>
        <p style="margin: 24px 0;">
          <a href="${params.driverAbstractUrl}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:14px 24px;border-radius:999px;background:#2563eb;color:#ffffff;text-decoration:none;font-weight:600;">
            Complete Driver Abstract
          </a>
        </p>
        <p style="margin: 0;">Please note that this link will expire in <strong>48 hours</strong>.</p>
        <p style="margin: 24px 0 0;">Regards,<br />ChaufX Team</p>
      </div>
    `,
    text: `Dear ${firstName},\n\nWe noticed that you have not yet completed your Driver Abstract check on our partner Triton’s website.\n\nPlease use the link below to complete your Triton Driver Abstract Check. Once completed, return to the ChaufX platform and submit your application for review.\n\nComplete Driver Abstract: ${params.driverAbstractUrl}\n\nPlease note that this link will expire in 48 hours.\n\nRegards,\nChaufX Team`
  };
}

function encodePricingKeyPart(value: string) {
  return encodeURIComponent(value.trim());
}

function decodePricingKeyPart(value: string) {
  return decodeURIComponent(value);
}

function buildProvincePricingCode(province: string, kind: "FLAT_FEE" | "MIN_HOURS") {
  return `${provincePricingPrefix}${encodePricingKeyPart(province)}::${kind}`;
}

function buildCityPricingCode(province: string, city: string, kind: "FLAT_FEE" | "MIN_HOURS") {
  return `${cityPricingPrefix}${encodePricingKeyPart(province)}::${encodePricingKeyPart(city)}::${kind}`;
}

function parseProvincePricing(settings: Array<{ code: string; value: number }>) {
  const map = new Map<string, { province: string; flatFee: number; minHours: number }>();

  for (const setting of settings) {
    if (!setting.code.startsWith(provincePricingPrefix)) {
      continue;
    }

    const [, encodedProvince, kind] = setting.code.split("::");
    const province = decodePricingKeyPart(encodedProvince);
    const current = map.get(province) ?? { province, flatFee: 29, minHours: 2 };

    if (kind === "FLAT_FEE") {
      current.flatFee = setting.value;
    }

    if (kind === "MIN_HOURS") {
      current.minHours = setting.value;
    }

    map.set(province, current);
  }

  return canadaRegions.map((province) => map.get(province) ?? { province, flatFee: 29, minHours: 2 });
}

function parseCityPricing(settings: Array<{ code: string; value: number }>) {
  const map = new Map<string, { province: string; city: string; flatFee: number; minHours: number }>();

  for (const setting of settings) {
    if (!setting.code.startsWith(cityPricingPrefix)) {
      continue;
    }

    const [, encodedProvince, encodedCity, kind] = setting.code.split("::");
    const province = decodePricingKeyPart(encodedProvince);
    const city = decodePricingKeyPart(encodedCity);
    const key = `${province}::${city}`;
    const current = map.get(key) ?? { province, city, flatFee: 29, minHours: 2 };

    if (kind === "FLAT_FEE") {
      current.flatFee = setting.value;
    }

    if (kind === "MIN_HOURS") {
      current.minHours = setting.value;
    }

    map.set(key, current);
  }

  return Array.from(map.values()).sort((left, right) =>
    `${left.province} ${left.city}`.localeCompare(`${right.province} ${right.city}`)
  );
}

function parseFallbackPricing(settings: Array<{ code: string; value: number }>) {
  return {
    flatFee: settings.find((setting) => setting.code === fallbackFlatFeeCode)?.value ?? 35,
    minHours: settings.find((setting) => setting.code === fallbackMinHoursCode)?.value ?? 2
  };
}

function parseSettlementConfig(settings: Array<{ code: string; value: number }>) {
  const platformSharePercent = settings.find((setting) => setting.code === platformSharePercentCode)?.value ?? 30;
  const normalizedPlatformSharePercent = Math.max(0, Math.min(100, platformSharePercent));

  return {
    platformSharePercent: normalizedPlatformSharePercent,
    driverSharePercent: Math.max(0, 100 - normalizedPlatformSharePercent)
  };
}

function getSettlementWeekStart(dateInput: string | Date) {
  const date = new Date(dateInput);
  const normalized = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const weekday = normalized.getUTCDay();
  const daysSinceMonday = (weekday + 6) % 7;
  normalized.setUTCDate(normalized.getUTCDate() - daysSinceMonday);
  return normalized;
}

function getSettlementWeekEnd(weekStart: Date) {
  const weekEnd = new Date(weekStart);
  weekEnd.setUTCDate(weekStart.getUTCDate() + 6);
  return weekEnd;
}

adminRoutes.get(
  "/admin/dashboard",
  asyncHandler(async (_request, response) => {
    const [totalUsers, totalDrivers, pendingApplications, activeBookings, activeTrips, revenue, retainedFees] = await Promise.all([
      prisma.user.count(),
      prisma.driver.count(),
      prisma.driverApplication.count({
        where: {
          status: {
            in: ["SUBMITTED", "UNDER_REVIEW"]
          }
        }
      }),
      prisma.booking.count({
        where: {
          status: {
            in: ["AWAITING_PAYMENT", "PENDING", "ACCEPTED", "ENROUTE", "ACTIVE"]
          }
        }
      }),
      prisma.booking.findMany({
        where: {
          status: "ACTIVE"
        },
        select: {
          id: true, status: true, pickupLocation: true, destinationLocation: true,
          assignedDriver: { select: { user: { select: { fullName: true } } } }
        }
      }),
      prisma.payment.aggregate({
        _sum: {
          amount: true
        },
        where: {
          status: { in: [PaymentStatus.CAPTURED, PaymentStatus.RECORDED] }
        }
      }),
      prisma.bookingCancellation.aggregate({
        where: { state: "SUCCEEDED", booking: { payment: { is: { status: "PARTIALLY_REFUNDED" } } } },
        _sum: { feeCents: true }
      })
    ]);

    response.json({
      metrics: {
        totalUsers,
        totalDrivers,
        pendingApplications,
        activeBookings,
        revenue: (Math.round((revenue._sum.amount ?? 0) * 100) + (retainedFees._sum.feeCents ?? 0)) / 100
      },
      activeTrips
    });
  })
);

adminRoutes.get(
  "/admin/applications",
  asyncHandler(async (_request, response) => {
    const applications = await prisma.driverApplication.findMany({
      include: {
        documents: true,
        user: { include: { referralAttribution: { include: { partner: true } } } },
        reviewHistory: {
          orderBy: { createdAt: "asc" }
        }
      },
      orderBy: {
        createdAt: "desc"
      }
    });

    response.json(applications);
  })
);

adminRoutes.post(
  "/admin/applications/:applicationId/review",
  asyncHandler(async (request, response) => {
    const applicationId = paramValue(request.params.applicationId);
    const schema = z.object({
      decision: z.enum(["approved", "rejected", "additional_info"]),
      note: z.string().min(2)
    });
    const input = schema.parse(request.body);

    const application = await prisma.driverApplication.findUnique({
      where: {
        id: applicationId
      },
      include: {
        user: true
      }
    });

    if (!application?.userId || !application.user) {
      throw new AppError("Driver application is missing its linked account", 400, "INVALID_APPLICATION");
    }

    if (application.status === "APPROVED" || application.status === "REJECTED") {
      throw new AppError("A finalised application cannot be reviewed again.", 409, "APPLICATION_FINALISED");
    }

    const approved = input.decision === "approved";
    const additionalInfo = input.decision === "additional_info";

    const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const sanitizedAvailabilitySchedule = buildDriverAvailabilitySummary(application.availabilitySchedule);
      const updatedApplication = await tx.driverApplication.update({
        where: { id: application.id },
        data: {
          status: approved ? "APPROVED" : additionalInfo ? "UNDER_REVIEW" : "REJECTED",
          reviewNote: input.note,
          applicantResponse: additionalInfo ? null : application.applicantResponse,
          reviewedByUserId: request.auth!.userId,
          reviewedAt: new Date()
        }
      });

      await tx.driverApplicationReviewHistory.create({
        data: {
          applicationId: application.id,
          author: DriverApplicationReviewAuthor.ADMIN,
          event: additionalInfo
            ? DriverApplicationReviewEvent.ADDITIONAL_INFORMATION_REQUESTED
            : approved
              ? DriverApplicationReviewEvent.APPROVED
              : DriverApplicationReviewEvent.REJECTED,
          note: input.note
        }
      });

      await tx.user.update({
        where: { id: application.userId! },
        data: {
          status: approved ? AccountStatus.ACTIVE : additionalInfo ? AccountStatus.PENDING_APPROVAL : AccountStatus.DISABLED
        }
      });

      if (approved) {
        await tx.driver.upsert({
          where: {
            userId: application.userId!
          },
          create: {
            userId: application.userId!,
            applicationId: application.id,
            licenseNumber: application.licenseNumber,
            yearsOfExperience: application.yearsOfExperience,
            emergencyContact: application.emergencyContact,
            serviceAreas: application.preferredServiceAreas,
            availabilitySchedule: sanitizedAvailabilitySchedule,
            approvedAt: new Date()
          },
          update: {
            applicationId: application.id,
            licenseNumber: application.licenseNumber,
            yearsOfExperience: application.yearsOfExperience,
            emergencyContact: application.emergencyContact,
            serviceAreas: application.preferredServiceAreas,
            availabilitySchedule: sanitizedAvailabilitySchedule,
            approvedAt: new Date()
          }
        });
      }

      await tx.notification.create({
        data: {
          userId: application.userId!,
          type: "APPLICATION_REVIEWED",
          title: approved ? "Application approved" : additionalInfo ? "Additional information requested" : "Application reviewed",
          body: approved ? `Your driver account is now active. ${input.note}`.trim() : input.note,
          channel: "EMAIL",
          status: "SENT",
          meta: {
            applicationId: application.id,
            decision: input.decision
          }
        }
      });

      return updatedApplication;
    });

    await createAuditLog({
      actorId: request.auth!.userId,
      action: approved ? "DRIVER_APPLICATION_APPROVED" : additionalInfo ? "DRIVER_APPLICATION_INFO_REQUESTED" : "DRIVER_APPLICATION_REJECTED",
      entityType: "DriverApplication",
      entityId: application.id,
      details: { note: input.note }
    });

    try {
      const applicationUpdateToken = additionalInfo
        ? await issueEmailVerificationToken({
            email: application.email,
            purpose: EmailVerificationPurpose.DRIVER_APPLICATION_UPDATE,
            payload: { applicationId: application.id },
            ttlMs: DRIVER_APPLICATION_UPDATE_TTL_MS
          })
        : undefined;
      const passwordResetToken = approved
        ? await issuePasswordResetToken(application.userId!, DRIVER_WELCOME_PASSWORD_TTL_MS)
        : undefined;
      const setPasswordUrl = passwordResetToken
        ? new URL(`/reset-password?token=${passwordResetToken}`, env.CLIENT_APP_URL).toString()
        : undefined;
      const applicationUpdateUrl = applicationUpdateToken
        ? new URL(`/driver/application-form?updateToken=${applicationUpdateToken}`, env.CLIENT_APP_URL).toString()
        : undefined;
      const emailMessage = buildDriverApplicationStatusEmail({
        decision: input.decision,
        fullName: application.fullName,
        email: application.email,
        note: input.note,
        setPasswordUrl,
        applicationUpdateUrl
      });

      await sendTransactionalEmail({
        to: application.email,
        subject: emailMessage.subject,
        html: emailMessage.html,
        text: emailMessage.text
      });
    } catch (error) {
      console.error("Unable to send driver application review email", error);
    }

    response.json(result);
  })
);

adminRoutes.post(
  "/admin/applications/:applicationId/driver-abstract-link",
  asyncHandler(async (request, response) => {
    const applicationId = paramValue(request.params.applicationId);
    const application = await prisma.driverApplication.findUnique({
      where: { id: applicationId },
      include: { user: true }
    });

    if (!application?.userId || !application.user) {
      throw new AppError("Driver application is missing its linked account", 400, "INVALID_APPLICATION");
    }

    if (application.status === "APPROVED" || application.status === "REJECTED") {
      throw new AppError("A finalised application cannot receive a driver abstract link.", 409, "APPLICATION_FINALISED");
    }

    const token = await issueEmailVerificationToken({
      email: application.email,
      purpose: EmailVerificationPurpose.DRIVER_ABSTRACT_SUBMISSION,
      payload: { applicationId: application.id },
      ttlMs: DRIVER_ABSTRACT_SUBMISSION_TTL_MS
    });
    const driverAbstractUrl = new URL(`/driver/background-check?token=${encodeURIComponent(token)}`, env.CLIENT_APP_URL).toString();
    const emailMessage = buildDriverAbstractReminderEmail({
      fullName: application.fullName,
      driverAbstractUrl
    });

    await sendTransactionalEmail({
      to: application.email,
      subject: emailMessage.subject,
      html: emailMessage.html,
      text: emailMessage.text
    });

    const sentAt = new Date();
    const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const updatedApplication = await tx.driverApplication.update({
        where: { id: application.id },
        data: {
          status: "AWAITING_DRIVER_ABSTRACT",
          driverAbstractCandidateConfirmedAt: null,
          driverAbstractReminderSentAt: sentAt,
          reviewNote: null,
          reviewedAt: null
        }
      });

      await tx.notification.create({
        data: {
          userId: application.userId!,
          type: "APPLICATION_REVIEWED",
          title: "Driver abstract action required",
          body: "Complete the Triton Driver Abstract check and submit your application for review.",
          channel: "EMAIL",
          status: "SENT",
          meta: { applicationId: application.id, stage: "DRIVER_ABSTRACT_REMINDER" }
        }
      });

      return updatedApplication;
    });

    await createAuditLog({
      actorId: request.auth!.userId,
      action: "DRIVER_ABSTRACT_LINK_SENT",
      entityType: "DriverApplication",
      entityId: application.id,
      details: { sentAt: sentAt.toISOString() }
    });

    response.json(result);
  })
);

adminRoutes.post(
  "/admin/applications/:applicationId/background-check",
  asyncHandler(async (request, response) => {
    const applicationId = paramValue(request.params.applicationId);
    const input = z.object({ comment: z.string().trim().min(2).max(2000) }).parse(request.body);

    const application = await prisma.driverApplication.findUnique({
      where: { id: applicationId },
      include: { user: true }
    });

    if (!application?.userId || !application.user) {
      throw new AppError("Driver application is missing its linked account", 400, "INVALID_APPLICATION");
    }

    if (application.status === "APPROVED" || application.status === "REJECTED") {
      throw new AppError("A finalised application cannot receive a background-check invitation.", 400, "APPLICATION_FINALISED");
    }

    const emailMessage = buildCriminalCheckInvitationEmail({
      fullName: application.fullName,
      note: input.comment
    });
    await sendTransactionalEmail({
      to: application.email,
      subject: emailMessage.subject,
      html: emailMessage.html,
      text: emailMessage.text
    });

    const invitedAt = new Date();
    const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const updatedApplication = await tx.driverApplication.update({
        where: { id: application.id },
        data: {
          status: "UNDER_REVIEW",
          reviewNote: null,
          backgroundCheckComment: input.comment,
          criminalCheckInvitedAt: invitedAt,
          criminalCheckInvitedByUserId: request.auth!.userId,
          reviewedByUserId: request.auth!.userId,
          reviewedAt: invitedAt
        }
      });

      await tx.driverApplicationReviewHistory.create({
        data: {
          applicationId: application.id,
          author: DriverApplicationReviewAuthor.ADMIN,
          event: DriverApplicationReviewEvent.CRIMINAL_CHECK_SENT,
          note: input.comment
        }
      });

      await tx.user.update({
        where: { id: application.userId },
        data: { status: AccountStatus.PENDING_APPROVAL }
      });

      await tx.notification.create({
        data: {
          userId: application.userId,
          type: "APPLICATION_REVIEWED",
          title: "Criminal record verification required",
          body: input.comment,
          channel: "EMAIL",
          status: "SENT",
          meta: { applicationId: application.id, stage: "CRIMINAL_RECORD_INVITATION" }
        }
      });

      return updatedApplication;
    });

    await createAuditLog({
      actorId: request.auth!.userId,
      action: "DRIVER_CRIMINAL_CHECK_INVITED",
      entityType: "DriverApplication",
      entityId: application.id,
      details: { comment: input.comment, invitedAt: invitedAt.toISOString() }
    });

    response.json(result);
  })
);

adminRoutes.get(
  "/admin/documents/:documentId/link",
  asyncHandler(async (request, response) => {
    const documentId = paramValue(request.params.documentId);
    const document = await prisma.document.findUnique({
      where: {
        id: documentId
      }
    });

    if (!document) {
      throw new AppError("Document not found", 404, "DOCUMENT_NOT_FOUND");
    }

    if (isS3DocumentReference(document.fileUrl)) {
      const signedUrl = await createDocumentAccessUrl(document.fileUrl).catch(() => {
        throw new AppError("Stored document file is unavailable", 404, "DOCUMENT_FILE_MISSING");
      });
      if (!signedUrl) {
        throw new AppError("Stored document file is unavailable", 404, "DOCUMENT_FILE_MISSING");
      }

      response.json({
        url: signedUrl,
        fileName: document.fileName,
        mimeType: document.mimeType ?? null
      });
      return;
    }

    response.json({
      url: `${request.protocol}://${request.get("host")}/api/admin/documents/${document.id}`,
      fileName: document.fileName,
      mimeType: document.mimeType ?? null
    });
  })
);

adminRoutes.get(
  "/admin/documents/:documentId",
  asyncHandler(async (request, response) => {
    const documentId = paramValue(request.params.documentId);
    const document = await prisma.document.findUnique({
      where: {
        id: documentId
      }
    });

    if (!document) {
      throw new AppError("Document not found", 404, "DOCUMENT_NOT_FOUND");
    }

    if (isS3DocumentReference(document.fileUrl)) {
      const signedUrl = await createDocumentAccessUrl(document.fileUrl).catch(() => {
        throw new AppError("Stored document file is unavailable", 404, "DOCUMENT_FILE_MISSING");
      });
      if (!signedUrl) {
        throw new AppError("Stored document file is unavailable", 404, "DOCUMENT_FILE_MISSING");
      }
      response.redirect(signedUrl);
      return;
    }

    if (!path.isAbsolute(document.fileUrl)) {
      response.redirect(document.fileUrl);
      return;
    }

    await access(document.fileUrl, fsConstants.R_OK).catch(() => {
      throw new AppError("Stored document file is unavailable", 404, "DOCUMENT_FILE_MISSING");
    });

    response.setHeader("Content-Type", document.mimeType ?? "application/octet-stream");
    response.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(document.fileName)}"`);
    response.sendFile(document.fileUrl);
  })
);

adminRoutes.get(
  "/admin/drivers",
  asyncHandler(async (_request, response) => {
    const drivers = await prisma.driver.findMany({
      include: {
        user: { include: { referralAttribution: { include: { partner: true } } } },
        bookings: {
          where: {
            status: {
              in: ["ACCEPTED", "ACTIVE"]
            }
          }
        }
      }
    });

    response.json(drivers);
  })
);

adminRoutes.get(
  "/admin/users",
  asyncHandler(async (_request, response) => {
    const users = await prisma.user.findMany({
      include: {
        referralAttribution: { include: { partner: true } },
        customerProfile: {
          include: {
            vehicles: true,
            bookings: {
              orderBy: {
                scheduledStartAt: "desc"
              },
              take: 5,
              include: {
                guestBooking: {
                  select: {
                    fullName: true,
                    email: true,
                    phone: true
                  }
                }
              }
            }
          }
        },
        driver: {
          include: {
            application: true,
            bookings: {
              where: {
                status: {
                  in: ["ACCEPTED", "ACTIVE"]
                }
              }
            }
          }
        }
      },
      orderBy: {
        updatedAt: "desc"
      }
    });

    // Guest bookings use an internal, non-login email to preserve the shared
    // Customer/Booking data model. Return the guest's supplied contact details
    // separately so Admin never has to work from that placeholder address.
    response.json(users.map((user) => {
      const guestContact = user.customerProfile?.bookings
        .map((booking) => booking.guestBooking)
        .find((booking): booking is NonNullable<typeof booking> => Boolean(booking));
      return {
        ...user,
        guestContact: guestContact
          ? { fullName: guestContact.fullName, email: guestContact.email, phone: guestContact.phone }
          : null
      };
    }));
  })
);

adminRoutes.post(
  "/admin/users",
  asyncHandler(async (request, response) => {
    const schema = z.object({
      fullName: z.string().trim().min(2).max(120),
      email: z.string().trim().email(),
      phone: z
        .string()
        .trim()
        .max(40)
        .optional()
        .transform((value) => value || undefined),
      password: z.string().min(8).max(120),
      role: z.nativeEnum(UserRole),
      status: z.nativeEnum(AccountStatus).default(AccountStatus.ACTIVE)
    });
    const input = schema.parse(request.body);

    const existingUser = await prisma.user.findUnique({
      where: {
        email: input.email
      },
      select: {
        id: true
      }
    });

    if (existingUser) {
      throw new AppError("A user with this email already exists.", 409, "USER_EMAIL_TAKEN");
    }

    const createdUser = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          fullName: input.fullName,
          email: input.email,
          phone: input.phone ?? null,
          passwordHash: await hashPassword(input.password),
          role: input.role,
          status: input.status,
          customerProfile:
            input.role === UserRole.CUSTOMER
              ? {
                  create: {
                    savedAddresses: []
                  }
                }
              : undefined,
          driver:
            input.role === UserRole.DRIVER
              ? {
                  create: {
                    licenseNumber: "PENDING",
                    yearsOfExperience: 0,
                    emergencyContact: "Pending",
                    serviceAreas: ["Canada"],
                    availabilityStatus: false,
                    availabilitySchedule: null
                  }
                }
              : undefined,
          adminUser:
            input.role === UserRole.ADMIN || input.role === UserRole.MARKETING
              ? {
                  create: {
                    permissions: []
                  }
                }
              : undefined
        }
      });

      return tx.user.findUniqueOrThrow({
        where: { id: user.id },
        include: {
          referralAttribution: { include: { partner: true } },
          customerProfile: {
            include: {
              vehicles: true,
              bookings: {
                orderBy: {
                  scheduledStartAt: "desc"
                },
                take: 5
              }
            }
          },
          driver: {
            include: {
              application: true,
              bookings: {
                where: {
                  status: {
                    in: ["ACCEPTED", "ACTIVE"]
                  }
                }
              }
            }
          }
        }
      });
    });

    await createAuditLog({
      actorId: request.auth!.userId,
      action: "ADMIN_USER_CREATED",
      entityType: "User",
      entityId: createdUser.id,
      details: {
        email: createdUser.email,
        role: createdUser.role,
        status: createdUser.status
      }
    });

    response.status(201).json(createdUser);
  })
);

adminRoutes.patch(
  "/admin/users/:userId",
  asyncHandler(async (request, response) => {
    const userId = paramValue(request.params.userId);
    const schema = z.object({
      fullName: z.string().trim().min(2).max(120),
      email: z.string().email(),
      phone: z
        .string()
        .trim()
        .max(40)
        .optional()
        .transform((value) => value || undefined),
      role: z.nativeEnum(UserRole),
      status: z.nativeEnum(AccountStatus),
      membershipTier: z.nativeEnum(MembershipTier).optional(),
      membershipStatus: z.nativeEnum(MembershipStatus).optional(),
      membershipBillingCycle: z.nativeEnum(MembershipBillingCycle).optional(),
      membershipHourlyRate: z.number().min(0).max(500).nullable().optional(),
      savedAddresses: z.array(z.string().trim().min(3).max(240)).optional(),
      driver: z
        .object({
          licenseNumber: z.string().trim().min(2).max(80),
          yearsOfExperience: z.number().int().min(0).max(60),
          emergencyContact: z.string().trim().min(2).max(120),
          serviceAreas: z.array(z.string().trim().min(2).max(80)).min(1).max(12),
          availabilitySchedule: z
            .string()
            .trim()
            .max(240)
            .optional()
            .transform((value) => value || null),
          availabilityStatus: z.boolean()
        })
        .optional()
    });
    const input = schema.parse(request.body);

    const existingUser = await prisma.user.findUnique({
      where: { id: userId },
      include: {
        customerProfile: true,
        driver: true,
        adminUser: true
      }
    });

    if (!existingUser) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }

    const updatedUser = await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: {
          fullName: input.fullName,
          email: input.email,
          phone: input.phone ?? null,
          role: input.role,
          status: input.status,
          membershipTier: input.membershipTier ?? existingUser.membershipTier,
          membershipStatus: input.membershipStatus ?? existingUser.membershipStatus,
          membershipBillingCycle: input.membershipBillingCycle ?? existingUser.membershipBillingCycle,
          membershipHourlyRate:
            input.membershipHourlyRate === undefined ? existingUser.membershipHourlyRate : input.membershipHourlyRate
        }
      });

      if (input.role === UserRole.CUSTOMER && !existingUser.customerProfile) {
        await tx.customerProfile.create({
          data: {
            userId,
            savedAddresses: input.savedAddresses ?? []
          }
        });
      }

      if (existingUser.customerProfile && input.savedAddresses) {
        await tx.customerProfile.update({
          where: {
            userId
          },
          data: {
            savedAddresses: input.savedAddresses
          }
        });
      }

      if ((input.role === UserRole.ADMIN || input.role === UserRole.MARKETING) && !existingUser.adminUser) {
        await tx.adminUser.create({
          data: {
            userId,
            permissions: []
          }
        });
      }

      if (input.role === UserRole.DRIVER && !existingUser.driver) {
        await tx.driver.create({
          data: {
            userId,
            licenseNumber: input.driver?.licenseNumber ?? "PENDING",
            yearsOfExperience: input.driver?.yearsOfExperience ?? 0,
            emergencyContact: input.driver?.emergencyContact ?? "Pending",
            serviceAreas: input.driver?.serviceAreas?.length ? input.driver.serviceAreas : ["Canada"],
            availabilitySchedule: input.driver?.availabilitySchedule ?? null,
            availabilityStatus: input.driver?.availabilityStatus ?? false
          }
        });
      }

      if (existingUser.driver && input.driver) {
        await tx.driver.update({
          where: {
            userId
          },
          data: {
            licenseNumber: input.driver.licenseNumber,
            yearsOfExperience: input.driver.yearsOfExperience,
            emergencyContact: input.driver.emergencyContact,
            serviceAreas: input.driver.serviceAreas,
            availabilitySchedule: input.driver.availabilitySchedule,
            availabilityStatus: input.driver.availabilityStatus
          }
        });
      }

      return tx.user.findUniqueOrThrow({
        where: { id: userId },
        include: {
          referralAttribution: { include: { partner: true } },
          customerProfile: {
            include: {
              vehicles: true,
              bookings: {
                orderBy: {
                  scheduledStartAt: "desc"
                },
                take: 5
              }
            }
          },
          driver: {
            include: {
              application: true,
              bookings: {
                where: {
                  status: {
                    in: ["ACCEPTED", "ACTIVE"]
                  }
                }
              }
            }
          }
        }
      });
    });

    await createAuditLog({
      actorId: request.auth!.userId,
      action: "ADMIN_USER_UPDATED",
      entityType: "User",
      entityId: userId,
      details: {
        email: updatedUser.email,
        role: updatedUser.role,
        status: updatedUser.status
      }
    });

    response.json(updatedUser);
  })
);

adminRoutes.delete(
  "/admin/users/:userId",
  asyncHandler(async (request, response) => {
    const userId = paramValue(request.params.userId);

    if (request.auth!.userId === userId) {
      throw new AppError("You cannot delete your own admin account.", 400, "SELF_DELETE_BLOCKED");
    }

    const existingUser = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        role: true
      }
    });

    if (!existingUser) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }

    await prisma.user.delete({
      where: {
        id: userId
      }
    });

    await createAuditLog({
      actorId: request.auth!.userId,
      action: "ADMIN_USER_DELETED",
      entityType: "User",
      entityId: existingUser.id,
      details: {
        email: existingUser.email,
        role: existingUser.role
      }
    });

    response.status(204).send();
  })
);

adminRoutes.post(
  "/admin/users/:userId/password",
  asyncHandler(async (request, response) => {
    const userId = paramValue(request.params.userId);
    const schema = z.object({
      newPassword: z.string().min(8).max(120)
    });
    const { newPassword } = schema.parse(request.body);

    const existingUser = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        role: true
      }
    });

    if (!existingUser) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }

    if (existingUser.role !== UserRole.ADMIN && existingUser.role !== UserRole.MARKETING) {
      throw new AppError(
        "Password resets from admin are limited to admin and marketing users.",
        400,
        "PASSWORD_RESET_ROLE_NOT_ALLOWED"
      );
    }

    await prisma.user.update({
      where: {
        id: userId
      },
      data: {
        passwordHash: await hashPassword(newPassword)
      }
    });

    await createAuditLog({
      actorId: request.auth!.userId,
      action: "ADMIN_USER_PASSWORD_RESET",
      entityType: "User",
      entityId: existingUser.id,
      details: {
        email: existingUser.email,
        role: existingUser.role
      }
    });

    response.json({
      success: true
    });
  })
);

adminRoutes.post(
  "/admin/users/:userId/resend-driver-password-link",
  asyncHandler(async (request, response) => {
    const userId = paramValue(request.params.userId);
    const driver = await prisma.driver.findUnique({
      where: { userId },
      include: {
        user: {
          select: {
            id: true,
            fullName: true,
            email: true,
            role: true
          }
        }
      }
    });

    if (!driver || driver.user.role !== UserRole.DRIVER || !driver.approvedAt) {
      throw new AppError(
        "A set-password link can only be sent to an approved driver.",
        400,
        "DRIVER_PASSWORD_LINK_NOT_AVAILABLE"
      );
    }

    const token = await issuePasswordResetToken(driver.user.id, DRIVER_WELCOME_PASSWORD_TTL_MS);
    const setPasswordUrl = new URL(`/reset-password?token=${token}`, env.CLIENT_APP_URL).toString();
    const emailMessage = buildDriverApplicationStatusEmail({
      decision: "approved",
      fullName: driver.user.fullName,
      email: driver.user.email,
      note: "Use the secure link below to set your ChaufX Driver password.",
      setPasswordUrl
    });

    await sendTransactionalEmail({
      to: driver.user.email,
      subject: emailMessage.subject,
      html: emailMessage.html,
      text: emailMessage.text
    });

    await createAuditLog({
      actorId: request.auth!.userId,
      action: "DRIVER_PASSWORD_LINK_RESENT",
      entityType: "User",
      entityId: driver.user.id,
      details: { email: driver.user.email }
    });

    response.json({ success: true });
  })
);

adminRoutes.post(
  "/admin/users/:userId/status",
  asyncHandler(async (request, response) => {
    const userId = paramValue(request.params.userId);
    const schema = z.object({
      status: z.enum(["ACTIVE", "DISABLED", "PENDING_APPROVAL"])
    });
    const { status } = schema.parse(request.body);

    const user = await prisma.user.update({
      where: {
        id: userId
      },
      data: { status }
    });

    response.json(user);
  })
);

const assistedBookingCustomerSchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  email: z.string().trim().email(),
  phone: z.string().trim().min(7).max(40),
  temporaryPassword: z.string().min(8).max(120)
});

export const assistedBookingSchema = z.object({
  customerUserId: z.string().uuid(),
  vehicleId: z.string().uuid().optional(),
  requestType: z.enum(["NOW", "LATER"]),
  pickupLocation: z.string().trim().min(3).max(300),
  pickupLat: z.coerce.number().min(-90).max(90),
  pickupLng: z.coerce.number().min(-180).max(180),
  destinationLocation: z.string().trim().min(3).max(300).optional(),
  destinationLat: z.coerce.number().min(-90).max(90).optional(),
  destinationLng: z.coerce.number().min(-180).max(180).optional(),
  scheduledStartAt: z.coerce.date(),
  overnight: z.boolean().optional(),
  expectedDurationMinutes: z.coerce.number().int().min(120).max(720),
  vehicleDetails: z.string().trim().min(2).max(300),
  specialNotes: z.string().trim().max(1000).optional(),
  zoneCode: z.string().trim().min(2).max(120),
  sendPaymentInstructions: z.boolean().default(true)
});

const guestDomain = "@guest.chaufx.invalid";
const manualCustomerSelect = {
  id: true, fullName: true, email: true, phone: true, membershipTier: true, membershipStatus: true,
  customerProfile: { select: {
    id: true, vehicles: { orderBy: [{ isPrimary: "desc" }, { updatedAt: "desc" }] },
    bookings: {
      where: { guestBooking: { is: { claimedAt: null } } },
      orderBy: { createdAt: "desc" }, take: 1,
      select: { guestBooking: { select: { fullName: true, email: true, phone: true } } }
    }
  } }
} satisfies Prisma.UserSelect;

function manualCustomer(user: Prisma.UserGetPayload<{ select: typeof manualCustomerSelect }>) {
  if (!user.customerProfile) return null;
  const { bookings, ...customerProfile } = user.customerProfile;
  const isGuest = user.email.toLowerCase().endsWith(guestDomain);
  const contact = isGuest ? bookings[0]?.guestBooking : null;
  if (isGuest && !contact) return null;
  return { ...user, ...contact, customerProfile, isGuest };
}

async function requireManualCustomer(id: string) {
  const user = await prisma.user.findFirst({
    where: { id, role: UserRole.CUSTOMER, status: AccountStatus.ACTIVE }, select: manualCustomerSelect
  });
  const customer = user && manualCustomer(user);
  if (!customer) throw new AppError("Customer unavailable. Search again.", 404, "CUSTOMER_NOT_FOUND");
  return customer;
}

async function searchManualCustomers(query: string) {
  const term = { contains: query.replace(/[\\%_]/g, ch => "\\" + ch), mode: "insensitive" as const };
  const fields = [{ fullName: term }, { email: term }, { phone: term }];
  const placeholder = { endsWith: guestDomain, mode: "insensitive" as const };
  const users = await prisma.user.findMany({
    where: {
      role: UserRole.CUSTOMER, status: AccountStatus.ACTIVE, customerProfile: { isNot: null },
      OR: [
        { NOT: { email: placeholder }, OR: fields },
        { email: placeholder, customerProfile: { bookings: { some: {
          guestBooking: { is: { claimedAt: null, OR: fields } }
        } } } }
      ]
    },
    select: manualCustomerSelect, orderBy: [{ fullName: "asc" }, { id: "asc" }], take: 50
  });
  return users.map(manualCustomer).filter(c => c !== null)
    .sort((a, b) => Number(a.isGuest) - Number(b.isGuest));
}

adminRoutes.get(
  "/admin/assisted-bookings/customers",
  asyncHandler(async (request, response) => {
    disableResponseCache(response);
    const query = z.string().trim().max(254).optional().parse(request.query.query);
    response.json(await searchManualCustomers(query ?? ""));
  })
);

// Keep customer contact details out of URL access logs.
adminRoutes.post(
  "/admin/assisted-bookings/customers/search",
  asyncHandler(async (request, response) => {
    disableResponseCache(response);
    const { query } = z.object({ query: z.string().trim().min(1).max(254) }).parse(request.body);
    response.json(await searchManualCustomers(query));
  })
);

adminRoutes.post(
  "/admin/assisted-bookings/customers",
  asyncHandler(async (request, response) => {
    const input = assistedBookingCustomerSchema.parse(request.body);
    const existing = await prisma.user.findUnique({ where: { email: input.email }, select: { id: true } });
    if (existing) throw new AppError("A customer with this email already exists.", 409, "CUSTOMER_EMAIL_TAKEN");

    const customer = await prisma.user.create({
      data: {
        fullName: input.fullName,
        email: input.email,
        phone: input.phone,
        passwordHash: await hashPassword(input.temporaryPassword),
        role: UserRole.CUSTOMER,
        status: AccountStatus.ACTIVE,
        emailVerifiedAt: new Date(),
        customerProfile: { create: { savedAddresses: [] } }
      },
      select: {
        id: true,
        fullName: true,
        email: true,
        phone: true,
        membershipTier: true,
        membershipStatus: true,
        customerProfile: { select: { id: true, vehicles: true } }
      }
    });
    await createAuditLog({
      actorId: request.auth!.userId,
      action: "ADMIN_ASSISTED_CUSTOMER_CREATED",
      entityType: "User",
      entityId: customer.id,
      details: { email: customer.email }
    });
    response.status(201).json(customer);
  })
);

adminRoutes.post(
  "/admin/assisted-bookings/estimate",
  asyncHandler(async (request, response) => {
    const input = assistedBookingSchema.parse({ ...request.body, sendPaymentInstructions: false });
    const customer = await requireManualCustomer(input.customerUserId);
    const pricing = await resolveBookingPricing({
      zoneCode: input.zoneCode,
      expectedDurationMinutes: input.expectedDurationMinutes,
      customerUserId: input.customerUserId,
      guestPromotionEmail: customer.isGuest ? customer.email : undefined,
      pickupLocation: input.pickupLocation,
      destinationLocation: input.destinationLocation,
      pickupLat: input.pickupLat,
      pickupLng: input.pickupLng
    });
    if (!pricing.pricingAvailable) {
      throw new AppError(pricing.pricingUnavailableMessage ?? "Pricing is unavailable for this pickup location.", 409, "PRICING_UNAVAILABLE");
    }
    response.json(pricing);
  })
);

adminRoutes.post(
  "/admin/assisted-bookings",
  asyncHandler(async (request, response) => {
    const input = assistedBookingSchema.parse(request.body);
    if (!isValidAssistedBookingStartTime(input.requestType, input.scheduledStartAt)) {
      throw new AppError(
        input.requestType === "LATER" ? "Scheduled trips must be at least one hour ahead." : "Book Now time must not be in the past.",
        422,
        "INVALID_BOOKING_START_TIME"
      );
    }
    const customer = await requireManualCustomer(input.customerUserId);
    if (input.vehicleId && !customer.customerProfile.vehicles.some((vehicle) => vehicle.id === input.vehicleId)) {
      throw new AppError("The selected vehicle does not belong to this customer.", 422, "INVALID_CUSTOMER_VEHICLE");
    }

    const destinationLocation = input.destinationLocation ?? "Destination to be confirmed";
    const destinationLat = input.destinationLat ?? input.pickupLat;
    const destinationLng = input.destinationLng ?? input.pickupLng;
    const existing = await findMatchingAwaitingPaymentBooking({
      customerId: customer.customerProfile.id,
      vehicleId: input.vehicleId,
      requestType: input.requestType,
      pickupLocation: input.pickupLocation,
      pickupLat: input.pickupLat,
      pickupLng: input.pickupLng,
      destinationLocation,
      destinationLat,
      destinationLng,
      scheduledStartAt: input.scheduledStartAt,
      overnight: input.overnight,
      expectedDurationMinutes: input.expectedDurationMinutes,
      specialNotes: input.specialNotes,
      vehicleDetails: input.vehicleDetails,
      zoneCode: input.zoneCode
    });
    if (existing && !existing.adminAssistedAt) {
      throw new AppError("An existing customer booking is awaiting payment.", 409, "BOOKING_PAYMENT_PENDING");
    }
    const booking = existing ?? await createBookingRecord({
      customerId: customer.customerProfile.id,
      customerUserId: customer.id,
      guestPromotionEmail: customer.isGuest ? customer.email : undefined,
      vehicleId: input.vehicleId,
      requestType: input.requestType,
      pickupLocation: input.pickupLocation,
      pickupLat: input.pickupLat,
      pickupLng: input.pickupLng,
      destinationLocation,
      destinationLat,
      destinationLng,
      scheduledStartAt: input.scheduledStartAt,
      overnight: input.overnight,
      expectedDurationMinutes: input.expectedDurationMinutes,
      specialNotes: input.specialNotes,
      vehicleDetails: input.vehicleDetails,
      zoneCode: input.zoneCode
    });
    const reference = assistedBookingReference(booking.id);
    const payment = await prisma.payment.upsert({
      where: { bookingId: booking.id },
      create: {
        bookingId: booking.id,
        amount: booking.fareEstimate,
        currency: "CAD",
        status: PaymentStatus.PENDING,
        method: BookingPaymentMethod.INTERAC,
        providerReference: reference,
        notes: "Admin-assisted booking awaiting Interac e-Transfer confirmation."
      },
      update: {
        amount: booking.fareEstimate,
        currency: "CAD",
        status: PaymentStatus.PENDING,
        method: BookingPaymentMethod.INTERAC,
        providerReference: reference,
        stripeCheckoutSessionId: null,
        stripePaymentIntentId: null,
        notes: "Admin-assisted booking awaiting Interac e-Transfer confirmation."
      }
    });
    const updatedBooking = await prisma.booking.update({
      where: { id: booking.id },
      data: {
        status: BookingStatus.AWAITING_PAYMENT,
        adminAssistedAt: booking.adminAssistedAt ?? new Date(),
        adminAssistedByUserId: booking.adminAssistedByUserId ?? request.auth!.userId,
        // Preserve guest contact for assignment and cancellation emails without
        // granting access through the link from an earlier booking.
        guestBooking: customer.isGuest ? { upsert: {
          create: {
            fullName: customer.fullName, email: customer.email, phone: customer.phone!,
            accessTokenHash: randomBytes(32).toString("hex"), accessTokenExpiresAt: new Date(0)
          },
          update: {}
        } } : undefined
      }
    });
    await createAuditLog({
      actorId: request.auth!.userId,
      action: existing ? "ADMIN_ASSISTED_BOOKING_REUSED" : "ADMIN_ASSISTED_BOOKING_CREATED",
      entityType: "Booking",
      entityId: booking.id,
      details: { paymentMethod: "INTERAC", reference, amount: payment.amount, requestType: booking.requestType }
    });
    await notifyUser({
      userId: customer.id,
      type: NotificationType.BOOKING_SUBMITTED,
      title: "Booking awaiting payment",
      body: `Your booking ${reference} is awaiting Interac e-Transfer confirmation.`,
      channel: NotificationChannel.IN_APP,
      dedupeKey: `assisted-booking-awaiting-payment:${booking.id}`
    });
    let emailSent = false;
    if (input.sendPaymentInstructions) {
      try {
        await sendTransactionalEmail({
          to: customer.email,
          ...assistedBookingEmail({
            zoneCode: booking.zoneCode,
            fullName: customer.fullName,
            reference,
            amount: payment.amount,
            pickupLocation: booking.pickupLocation,
            destinationLocation: booking.destinationLocation,
            scheduledStartAt: booking.scheduledStartAt,
            hours: booking.expectedDurationMinutes / 60
          })
        });
        emailSent = true;
      } catch (error) {
        await createAuditLog({ actorId: request.auth!.userId, action: "ADMIN_ASSISTED_PAYMENT_EMAIL_FAILED", entityType: "Booking", entityId: booking.id, details: { message: error instanceof Error ? error.message : "Unknown email error" } });
      }
    }
    response.status(existing ? 200 : 201).json({ booking: updatedBooking, payment, reference, recipientEmail: interacRecipientEmail, emailSent });
  })
);

adminRoutes.post(
  "/admin/assisted-bookings/:bookingId/confirm-payment",
  asyncHandler(async (request, response) => {
    const bookingId = paramValue(request.params.bookingId);
    const input = z.object({
      amount: z.coerce.number().positive().optional(),
      paymentReference: z.string().trim().min(3).max(160).optional(),
      receivedAt: z.coerce.date().optional(),
      notes: z.string().trim().max(1000).optional()
    }).parse(request.body);
    const payment = await prisma.payment.findUnique({
      where: { bookingId },
      include: { booking: { include: { customer: { include: { user: true } } } } }
    });
    if (!payment || payment.method !== BookingPaymentMethod.INTERAC || !payment.booking.adminAssistedAt) {
      throw new AppError("This is not an admin-assisted Interac booking.", 404, "ADMIN_ASSISTED_PAYMENT_NOT_FOUND");
    }
    if (payment.status === PaymentStatus.RECORDED) {
      response.json({ payment, alreadyConfirmed: true, dispatch: await dispatchBookingToEligibleDrivers(bookingId) });
      return;
    }
    if (!canConfirmAdminAssistedInteracPayment({
      method: payment.method,
      paymentStatus: payment.status,
      bookingStatus: payment.booking.status,
      adminAssistedAt: payment.booking.adminAssistedAt
    })) {
      throw new AppError("This booking cannot be activated from its current payment state.", 409, "PAYMENT_CONFIRMATION_NOT_ALLOWED");
    }
    assertPaymentWindowOpen(payment.booking);
    const amountReceived = input.amount ?? payment.amount;
    const receivedAt = input.receivedAt ?? new Date();
    const paymentReference = input.paymentReference ?? payment.providerReference ?? assistedBookingReference(bookingId);
    if (Math.abs(payment.amount - amountReceived) > 0.009) {
      await createAuditLog({ actorId: request.auth!.userId, action: "ADMIN_ASSISTED_PAYMENT_DISCREPANCY", entityType: "Payment", entityId: payment.id, details: { expectedAmount: payment.amount, receivedAmount: input.amount, paymentReference: input.paymentReference } });
      throw new AppError(`Payment amount does not match the booking amount of $${payment.amount.toFixed(2)} CAD.`, 409, "PAYMENT_AMOUNT_MISMATCH");
    }
    const admin = await prisma.user.findUniqueOrThrow({ where: { id: request.auth!.userId }, select: { fullName: true } });
    const changed = await prisma.payment.updateMany({
      where: { id: payment.id, booking: { cancellation: null }, method: BookingPaymentMethod.INTERAC, status: PaymentStatus.PENDING },
      data: {
        status: PaymentStatus.RECORDED,
        providerReference: paymentReference,
        interacTransferConfirmedAt: receivedAt,
        recordedAt: new Date(),
        confirmedByUserId: request.auth!.userId,
        confirmedByAdminName: admin.fullName,
        notes: input.notes ?? "Interac e-Transfer confirmed by admin."
      }
    });
    if (!changed.count) throw new AppError("Payment confirmation is already being processed.", 409, "PAYMENT_CONFIRMATION_IN_PROGRESS");
    const confirmedPayment = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    await createAuditLog({ actorId: request.auth!.userId, action: "ADMIN_ASSISTED_PAYMENT_CONFIRMED", entityType: "Payment", entityId: payment.id, details: { bookingId, amount: amountReceived, paymentReference, receivedAt: receivedAt.toISOString() } });
    const dispatch = await dispatchBookingToEligibleDrivers(bookingId);
    await notifyUser({ userId: payment.booking.customer.userId, type: NotificationType.BOOKING_SUBMITTED, title: "Payment confirmed", body: "Your payment has been confirmed. We are finding your driver.", channel: NotificationChannel.IN_APP, dedupeKey: `assisted-booking-payment-confirmed:${bookingId}` });
    await sendTransactionalEmail({
      to: payment.booking.customer.user.email,
      subject: "ChaufX payment confirmed — finding your driver",
      text: `Hello ${firstNameFromFullName(payment.booking.customer.user.fullName)},\n\nYour Interac e-Transfer payment for booking ${payment.booking.pickupLocation} has been confirmed. We are now finding your driver.\n\nChaufX Team`,
      html: `<div style="font-family:Arial,sans-serif;color:#0f172a;line-height:1.6"><p>Hello ${escapeHtml(firstNameFromFullName(payment.booking.customer.user.fullName))},</p><p>Your Interac e-Transfer payment has been confirmed. We are now finding your driver.</p><p>ChaufX Team</p></div>`
    }).catch(async (error) => {
      await createAuditLog({ actorId: request.auth!.userId, action: "ADMIN_ASSISTED_PAYMENT_CONFIRMATION_EMAIL_FAILED", entityType: "Payment", entityId: payment.id, details: { message: error instanceof Error ? error.message : "Unknown email error" } });
    });
    response.json({ payment: confirmedPayment, dispatch });
  })
);

adminRoutes.post(
  "/admin/assisted-bookings/:bookingId/cancel",
  asyncHandler(async (request, response) => {
    const bookingId = paramValue(request.params.bookingId);
    const candidate = await prisma.booking.findFirst({
      where: { id: bookingId, status: "AWAITING_PAYMENT", assignedDriverId: null },
      select: { payment: true }
    });
    const booking = candidate && await cancelUnpaidBooking(bookingId, "Cancelled by an admin before payment was completed.", candidate, false);
    if (!booking) {
      throw new AppError("Only unpaid admin-assisted bookings can be cancelled.", 409, "ASSISTED_BOOKING_CANCELLATION_NOT_ALLOWED");
    }
    await notifyPendingPaymentBookingCancellation(booking, "ADMIN_CANCELLED", request.auth!.userId);
    response.json({ cancelled: true, bookingId });
  })
);

adminRoutes.post(
  "/admin/bookings/:bookingId/transfer-refund",
  asyncHandler(async (request, response) => {
    response.json(await recordTransferRefund(paramValue(request.params.bookingId), request.auth!.userId, request.body));
  })
);

adminRoutes.get(
  "/admin/bookings",
  asyncHandler(async (request, response) => {
    response.set("Cache-Control", "no-store");
    if (request.query.view === "summary") {
      response.json(await prisma.booking.findMany({
        select: {
          status: true, assignedDriverId: true, automaticResolution: true,
          payment: { select: {
            method: true, status: true, amount: true, capturedAmount: true,
            authorizedAmount: true, currency: true, interacTransferConfirmedAt: true
          } },
          cancellation: { select: {
            state: true, feeCents: true, refundCents: true, attempts: true, refundId: true
          } }
        }
      }));
      return;
    }
    const contact = { select: { fullName: true, email: true, phone: true } };
    const driverName = { select: { user: { select: { fullName: true } } } };
    const bookings = await prisma.booking.findMany({
      include: {
        customer: { select: { user: contact } },
        assignedDriver: driverName,
        dispatches: {
          include: { driver: driverName },
          orderBy: {
            distanceKm: "asc"
          }
        },
        trip: true,
        payment: true,
        cancellation: true,
        guestBooking: contact
      },
      orderBy: {
        scheduledStartAt: "desc"
      }
    });

    response.json(bookings);
  })
);

adminRoutes.post(
  "/admin/bookings/:bookingId/status",
  asyncHandler(async (request, response) => {
    const bookingId = paramValue(request.params.bookingId);
    const schema = z.object({
      status: z.nativeEnum(BookingStatus)
    });
    const { status } = schema.parse(request.body);
    if (status === "CANCELLED") {
      response.json(await requestCancellation(bookingId, "OPERATOR", request.auth!.userId));
      return;
    }

    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        trip: true,
        payment: true
      }
    });

    if (!booking) {
      throw new AppError("Booking not found", 404, "BOOKING_NOT_FOUND");
    }

    const now = new Date();
    const operationalStatuses: BookingStatus[] = [
      BookingStatus.ACCEPTED,
      BookingStatus.ENROUTE,
      BookingStatus.ACTIVE,
      BookingStatus.COMPLETED
    ];
    const requiresAssignedDriver = operationalStatuses.includes(status);
    const isCompleted = status === BookingStatus.COMPLETED;
    const isOperational = status === BookingStatus.ACTIVE || status === BookingStatus.ENROUTE;
    const isScheduledTrip =
      status === BookingStatus.AWAITING_PAYMENT || status === BookingStatus.PENDING || status === BookingStatus.ACCEPTED;
    const nextTripStatus = isCompleted
        ? TripStatus.COMPLETED
        : isOperational
          ? TripStatus.ACTIVE
          : TripStatus.SCHEDULED;

    if (requiresAssignedDriver && !booking.assignedDriverId) {
      throw new AppError("Assign a driver before moving this booking into an operational trip state", 409, "DRIVER_REQUIRED");
    }

    const updatedBooking = await prisma.booking.update({
      where: { id: booking.id, cancellation: null, status: booking.status },
      data: {
        status,
        acceptedAt: status === BookingStatus.ACCEPTED && !booking.acceptedAt ? now : booking.acceptedAt,
        cancelledAt: null,
        completedAt: isCompleted ? now : null,
        trip: booking.assignedDriverId
          ? {
              upsert: {
                create: {
                  driverId: booking.assignedDriverId,
                  status: nextTripStatus,
                  startedAt: isOperational ? booking.trip?.startedAt ?? now : null,
                  endedAt: isCompleted ? now : null,
                  navigationEnabled: isOperational,
                  liveTrackingEnabled: isOperational
                },
                update: {
                  driverId: booking.assignedDriverId,
                  status: nextTripStatus,
                  startedAt: isOperational ? booking.trip?.startedAt ?? now : isScheduledTrip ? null : booking.trip?.startedAt ?? null,
                  endedAt: isCompleted ? now : null,
                  navigationEnabled: isOperational,
                  liveTrackingEnabled: isOperational
                }
              }
            }
          : undefined,
        payment:
          status === BookingStatus.COMPLETED
            ? {
                upsert: {
                  create: {
                    amount: booking.fareEstimate,
                    currency: "CAD",
                    status: PaymentStatus.PENDING,
                    notes: "Recorded as pending settlement placeholder from admin lifecycle update."
                  },
                  update: {
                    amount: booking.fareEstimate,
                    currency: "CAD",
                    status: booking.payment?.status ?? PaymentStatus.PENDING
                  }
                }
              }
            : undefined
      },
      include: {
        customer: {
          include: {
            user: true
          }
        },
        assignedDriver: {
          include: {
            user: true
          }
        },
        trip: true,
        payment: true
      }
    });

    await createAuditLog({
      actorId: request.auth!.userId,
      action: "BOOKING_STATUS_UPDATED",
      entityType: "Booking",
      entityId: booking.id,
      details: { status }
    });

    response.json(updatedBooking);
  })
);

adminRoutes.get(
  "/admin/reports",
  asyncHandler(async (_request, response) => {
    const [approvedDrivers, pendingApplications, activeCustomers, payments, completedTrips, scheduledTrips, ratings] = await Promise.all([
      prisma.driver.findMany({
        include: {
          user: true
        },
        orderBy: {
          approvedAt: "desc"
        }
      }),
      prisma.driverApplication.findMany({
        where: {
          status: {
            in: ["SUBMITTED", "UNDER_REVIEW"]
          }
        },
        include: {
          user: true
        },
        orderBy: {
          createdAt: "desc"
        }
      }),
      prisma.customerProfile.findMany({
        include: {
          user: true,
          bookings: {
            orderBy: {
              createdAt: "desc"
            }
          }
        },
        orderBy: {
          createdAt: "desc"
        }
      }),
      prisma.payment.findMany({
        include: {
          booking: {
            include: {
              customer: {
                include: {
                  user: true
                }
              },
              assignedDriver: {
                include: {
                  user: true
                }
              }
            }
          }
        },
        orderBy: [{ recordedAt: "desc" }, { createdAt: "desc" }]
      }),
      prisma.booking.findMany({
        where: { status: "COMPLETED" },
        include: {
          customer: {
            include: {
              user: true
            }
          },
          assignedDriver: {
            include: {
              user: true
            }
          },
          payment: true
        },
        orderBy: {
          completedAt: "desc"
        }
      }),
      prisma.booking.findMany({
        where: {
          status: {
            in: ["AWAITING_PAYMENT", "PENDING", "ACCEPTED", "ENROUTE", "ACTIVE"]
          }
        },
        include: {
          customer: {
            include: {
              user: true
            }
          },
          assignedDriver: {
            include: {
              user: true
            }
          },
          payment: true
        },
        orderBy: {
          scheduledStartAt: "desc"
        }
      }),
      prisma.rating.findMany({
        include: {
          booking: true,
          reviewer: true,
          reviewed: true
        },
        orderBy: { createdAt: "desc" }
      })
    ]);

    response.json({
      approvedDrivers,
      pendingApplications,
      activeCustomers,
      completedTrips,
      scheduledTrips,
      payments,
      ratings
    });
  })
);

adminRoutes.get(
  "/admin/settlements",
  asyncHandler(async (_request, response) => {
    const [pricing, completedBookings, payoutRecords] = await Promise.all([
      prisma.pricingSetting.findMany(),
      prisma.booking.findMany({
        where: {
          status: BookingStatus.COMPLETED,
          assignedDriverId: {
            not: null
          },
          payment: {
            is: {
              status: { in: [PaymentStatus.CAPTURED, PaymentStatus.RECORDED] }
            }
          }
        },
        include: {
          assignedDriver: {
            include: {
              user: true
            }
          },
          customer: {
            include: {
              user: true
            }
          },
          payment: true,
          tripExtensions: true
        },
        orderBy: {
          completedAt: "desc"
        }
      }),
      prisma.driverSettlement.findMany({
        include: {
          driver: {
            include: {
              user: true
            }
          }
        },
        orderBy: [{ weekStart: "desc" }, { createdAt: "desc" }]
      })
    ]);

    const settlementConfig = parseSettlementConfig(pricing);
    const grouped = new Map<
      string,
      {
        id: string;
        weekStart: string;
        weekEnd: string;
        driverId: string;
        driverName: string;
        driverEmail: string;
        payoutEmail: string | null;
        tripCount: number;
        grossAmount: number;
        platformSharePercent: number;
        platformShareAmount: number;
        driverShareAmount: number;
        status: "PENDING" | "PAID";
        paidAt: string | null;
        payoutReference: string | null;
        notes: string | null;
        latestCompletedAt: string | null;
        trips: Array<{
          bookingId: string;
          completedAt: string | null;
          amount: number;
          baseAmount: number;
          extensionAmount: number;
          extensionCount: number;
          customerName: string;
          pickupLocation: string;
          destinationLocation: string;
        }>;
      }
    >();

    for (const booking of completedBookings) {
      if (!booking.assignedDriver || !booking.payment) {
        continue;
      }

      const settlementDate = booking.completedAt ?? booking.payment.recordedAt ?? booking.updatedAt;
      const weekStart = getSettlementWeekStart(settlementDate);
      const weekEnd = getSettlementWeekEnd(weekStart);
      const weekStartKey = weekStart.toISOString().slice(0, 10);
      const weekEndKey = weekEnd.toISOString().slice(0, 10);
      const groupKey = `${booking.assignedDriverId}::${weekStartKey}`;
      const {
        baseAmount,
        extensionAmount,
        extensionCount,
        grossAmount,
        platformShareAmount,
        driverShareAmount
      } = calculateBookingSettlement(booking, settlementConfig.platformSharePercent);

      const current: {
        id: string;
        weekStart: string;
        weekEnd: string;
        driverId: string;
        driverName: string;
        driverEmail: string;
        payoutEmail: string | null;
        tripCount: number;
        grossAmount: number;
        platformSharePercent: number;
        platformShareAmount: number;
        driverShareAmount: number;
        status: "PENDING" | "PAID";
        paidAt: string | null;
        payoutReference: string | null;
        notes: string | null;
        latestCompletedAt: string | null;
        trips: Array<{
          bookingId: string;
          completedAt: string | null;
          amount: number;
          baseAmount: number;
          extensionAmount: number;
          extensionCount: number;
          customerName: string;
          pickupLocation: string;
          destinationLocation: string;
        }>;
      } = grouped.get(groupKey) ?? {
        id: groupKey,
        weekStart: weekStartKey,
        weekEnd: weekEndKey,
        driverId: booking.assignedDriver.id,
        driverName: booking.assignedDriver.user?.fullName ?? "Assigned driver",
        driverEmail: booking.assignedDriver.user?.email ?? "",
        payoutEmail: booking.assignedDriver.payoutEmail ?? null,
        tripCount: 0,
        grossAmount: 0,
        platformSharePercent: settlementConfig.platformSharePercent,
        platformShareAmount: 0,
        driverShareAmount: 0,
        status: "PENDING",
        paidAt: null,
        payoutReference: null,
        notes: null,
        latestCompletedAt: null,
        trips: []
      };

      current.tripCount += 1;
      current.grossAmount = Number((current.grossAmount + grossAmount).toFixed(2));
      current.platformShareAmount = Number((current.platformShareAmount + platformShareAmount).toFixed(2));
      current.driverShareAmount = Number((current.driverShareAmount + driverShareAmount).toFixed(2));
      current.latestCompletedAt =
        !current.latestCompletedAt || new Date(settlementDate) > new Date(current.latestCompletedAt)
          ? settlementDate.toISOString()
          : current.latestCompletedAt;
      current.trips.push({
        bookingId: booking.id,
        completedAt: booking.completedAt?.toISOString() ?? null,
        amount: grossAmount,
        baseAmount,
        extensionAmount,
        extensionCount,
        customerName: booking.customer?.user?.fullName ?? "Customer",
        pickupLocation: booking.pickupLocation,
        destinationLocation: booking.destinationLocation
      });

      grouped.set(groupKey, current);
    }

    for (const record of payoutRecords) {
      const weekStartKey = record.weekStart.toISOString().slice(0, 10);
      const weekEndKey = record.weekEnd.toISOString().slice(0, 10);
      const groupKey = `${record.driverId}::${weekStartKey}`;
      const current = grouped.get(groupKey);

      if (current) {
        current.platformSharePercent = settlementConfig.platformSharePercent;
        current.status = record.status;
        current.paidAt = record.paidAt?.toISOString() ?? null;
        current.payoutReference = record.payoutReference ?? null;
        current.notes = record.notes ?? null;
        grouped.set(groupKey, current);
        continue;
      }

      grouped.set(groupKey, {
        id: groupKey,
        weekStart: weekStartKey,
        weekEnd: weekEndKey,
        driverId: record.driverId,
        driverName: record.driver.user?.fullName ?? "Assigned driver",
        driverEmail: record.driver.user?.email ?? "",
        payoutEmail: record.driver.payoutEmail ?? null,
        tripCount: record.tripCount,
        grossAmount: record.grossAmount,
        platformSharePercent: record.platformSharePercent,
        platformShareAmount: record.platformShareAmount,
        driverShareAmount: record.driverShareAmount,
        status: record.status,
        paidAt: record.paidAt?.toISOString() ?? null,
        payoutReference: record.payoutReference ?? null,
        notes: record.notes ?? null,
        latestCompletedAt: null,
        trips: []
      });
    }

    const settlements = Array.from(grouped.values()).sort((left, right) => {
      if (left.weekStart === right.weekStart) {
        return left.driverName.localeCompare(right.driverName);
      }

      return right.weekStart.localeCompare(left.weekStart);
    });

    const summary = settlements.reduce(
      (totals, settlement) => {
        totals.grossAmount = Number((totals.grossAmount + settlement.grossAmount).toFixed(2));
        totals.platformShareAmount = Number((totals.platformShareAmount + settlement.platformShareAmount).toFixed(2));
        totals.driverShareAmount = Number((totals.driverShareAmount + settlement.driverShareAmount).toFixed(2));
        totals.tripCount += settlement.tripCount;
        totals.pendingRows += settlement.status === "PAID" ? 0 : 1;
        totals.paidRows += settlement.status === "PAID" ? 1 : 0;
        totals.pendingDriverShareAmount = Number(
          (totals.pendingDriverShareAmount + (settlement.status === "PAID" ? 0 : settlement.driverShareAmount)).toFixed(2)
        );
        totals.paidDriverShareAmount = Number(
          (totals.paidDriverShareAmount + (settlement.status === "PAID" ? settlement.driverShareAmount : 0)).toFixed(2)
        );
        return totals;
      },
      {
        grossAmount: 0,
        platformShareAmount: 0,
        driverShareAmount: 0,
        tripCount: 0,
        pendingRows: 0,
        paidRows: 0,
        pendingDriverShareAmount: 0,
        paidDriverShareAmount: 0
      }
    );

    response.json({
      settlementConfig,
      summary: {
        ...summary,
        weeklyRows: settlements.length
      },
      settlements
    });
  })
);

adminRoutes.post(
  "/admin/settlements/:driverId/:weekStart/status",
  asyncHandler(async (request, response) => {
    const schema = z.object({
      status: z.enum(["PENDING", "PAID"]),
      payoutReference: z.string().trim().max(120).optional().nullable(),
      notes: z.string().trim().max(500).optional().nullable()
    });

    const input = schema.parse(request.body);
    const driverId = paramValue(request.params.driverId);
    const weekStartParam = paramValue(request.params.weekStart);
    const weekStart = new Date(`${weekStartParam}T00:00:00.000Z`);

    if (Number.isNaN(weekStart.getTime())) {
      throw new AppError("A valid settlement week is required.", 400, "INVALID_SETTLEMENT_PERIOD");
    }

    const weekEnd = getSettlementWeekEnd(weekStart);
    const nextWeekStart = new Date(weekStart);
    nextWeekStart.setUTCDate(nextWeekStart.getUTCDate() + 7);

    const [driver, pricing, bookings] = await Promise.all([
      prisma.driver.findUnique({
        where: { id: driverId },
        include: {
          user: true
        }
      }),
      prisma.pricingSetting.findMany(),
      prisma.booking.findMany({
        where: {
          assignedDriverId: driverId,
          status: BookingStatus.COMPLETED,
          payment: {
            is: {
              status: { in: [PaymentStatus.CAPTURED, PaymentStatus.RECORDED] }
            }
          },
          OR: [
            {
              completedAt: {
                gte: weekStart,
                lt: nextWeekStart
              }
            },
            {
              completedAt: null,
              payment: {
                is: {
                  recordedAt: {
                    gte: weekStart,
                    lt: nextWeekStart
                  }
                }
              }
            }
          ]
        },
        include: {
          payment: true
        }
      })
    ]);

    if (!driver) {
      throw new AppError("Driver account not found.", 404, "DRIVER_NOT_FOUND");
    }

    if (!bookings.length) {
      throw new AppError("No completed paid trips were found for that payout week.", 404, "SETTLEMENT_NOT_FOUND");
    }

    const settlementConfig = parseSettlementConfig(pricing);
    const bookingAmounts = bookings.map((booking) =>
      calculateBookingSettlement(booking, settlementConfig.platformSharePercent)
    );
    const grossAmount = Number(
      bookingAmounts.reduce((sum, amounts) => sum + amounts.grossAmount, 0).toFixed(2)
    );
    const platformShareAmount = Number(
      bookingAmounts.reduce((sum, amounts) => sum + amounts.platformShareAmount, 0).toFixed(2)
    );
    const driverShareAmount = Number(
      bookingAmounts.reduce((sum, amounts) => sum + amounts.driverShareAmount, 0).toFixed(2)
    );

    const settlement = await prisma.driverSettlement.upsert({
      where: {
        driverId_weekStart: {
          driverId,
          weekStart
        }
      },
      create: {
        driverId,
        weekStart,
        weekEnd,
        status: input.status,
        grossAmount,
        platformSharePercent: settlementConfig.platformSharePercent,
        platformShareAmount,
        driverShareAmount,
        tripCount: bookings.length,
        paidAt: input.status === "PAID" ? new Date() : null,
        payoutReference: input.payoutReference || null,
        notes: input.notes || null
      },
      update: {
        weekEnd,
        status: input.status,
        grossAmount,
        platformSharePercent: settlementConfig.platformSharePercent,
        platformShareAmount,
        driverShareAmount,
        tripCount: bookings.length,
        paidAt: input.status === "PAID" ? new Date() : null,
        payoutReference: input.payoutReference || null,
        notes: input.notes || null
      }
    });

    await createAuditLog({
      actorId: request.auth?.userId,
      action: input.status === "PAID" ? "admin.settlement.mark_paid" : "admin.settlement.reopen",
      entityType: "DriverSettlement",
      entityId: settlement.id,
      details: {
        driverId,
        driverEmail: driver.user?.email ?? null,
        weekStart: weekStart.toISOString(),
        grossAmount,
        driverShareAmount,
        platformShareAmount,
        payoutReference: input.payoutReference || null
      }
    });

    response.json({
      settlement: {
        id: settlement.id,
        driverId,
        driverName: driver.user?.fullName ?? "Assigned driver",
        status: settlement.status,
        weekStart: settlement.weekStart.toISOString(),
        weekEnd: settlement.weekEnd.toISOString(),
        tripCount: settlement.tripCount,
        grossAmount: settlement.grossAmount,
        platformShareAmount: settlement.platformShareAmount,
        driverShareAmount: settlement.driverShareAmount,
        paidAt: settlement.paidAt?.toISOString() ?? null,
        payoutReference: settlement.payoutReference,
        notes: settlement.notes
      }
    });
  })
);

adminRoutes.get(
  "/admin/settings",
  asyncHandler(async (_request, response) => {
    disableResponseCache(response);

    const [zones, pricing] = await Promise.all([
      prisma.serviceZone.findMany({
        where: { isActive: true }
      }),
      prisma.pricingSetting.findMany()
    ]);

    response.json({
      zones,
      pricing,
      provincePricing: parseProvincePricing(pricing),
      cityPricing: parseCityPricing(pricing),
      fallbackPricing: parseFallbackPricing(pricing),
      settlementConfig: parseSettlementConfig(pricing)
    });
  })
);

adminRoutes.post(
  "/admin/settings/pricing",
  asyncHandler(async (request, response) => {
    const schema = z.object({
      provincePricing: z
        .array(
          z.object({
            province: z.string().min(2),
            flatFee: z.coerce.number().min(0),
            minHours: z.coerce.number().min(1)
          })
        )
        .optional(),
      cityPricing: z
        .array(
          z.object({
            province: z.string().min(2),
            city: z.string().min(2),
            flatFee: z.coerce.number().min(0),
            minHours: z.coerce.number().min(1)
          })
        )
        .optional(),
      fallbackPricing: z
        .object({
          flatFee: z.coerce.number().min(0),
          minHours: z.coerce.number().min(1)
        })
        .optional(),
      settlementConfig: z
        .object({
          platformSharePercent: z.coerce.number().min(0).max(100)
        })
        .optional()
    }).refine(
      (value) =>
        value.provincePricing !== undefined ||
        value.cityPricing !== undefined ||
        value.fallbackPricing !== undefined ||
        value.settlementConfig !== undefined,
      { message: "At least one pricing setting must be provided." }
    );

    const input = schema.parse(request.body);

    await prisma.$transaction(async (tx) => {
      const deleteFilters: Prisma.PricingSettingWhereInput[] = [];

      if (input.provincePricing !== undefined) {
        deleteFilters.push({ code: { startsWith: provincePricingPrefix } });
      }

      if (input.cityPricing !== undefined) {
        deleteFilters.push({ code: { startsWith: cityPricingPrefix } });
      }

      if (input.settlementConfig !== undefined) {
        deleteFilters.push({ code: { startsWith: settlementConfigPrefix } });
      }

      if (deleteFilters.length) {
        await tx.pricingSetting.deleteMany({
          where: {
            OR: deleteFilters
          }
        });
      }

      const provinceRows =
        input.provincePricing?.flatMap((item) => [
          {
            code: buildProvincePricingCode(item.province, "FLAT_FEE"),
            name: `${item.province} flat fee`,
            value: item.flatFee,
            description: `Flat hourly fee for ${item.province}`
          },
          {
            code: buildProvincePricingCode(item.province, "MIN_HOURS"),
            name: `${item.province} minimum booking hours`,
            value: item.minHours,
            description: `Minimum booking hours for ${item.province}`
          }
        ]) ?? [];

      const cityRows =
        input.cityPricing?.flatMap((item) => [
          {
            code: buildCityPricingCode(item.province, item.city, "FLAT_FEE"),
            name: `${item.city}, ${item.province} flat fee`,
            value: item.flatFee,
            description: `City override flat fee for ${item.city}, ${item.province}`
          },
          {
            code: buildCityPricingCode(item.province, item.city, "MIN_HOURS"),
            name: `${item.city}, ${item.province} minimum booking hours`,
            value: item.minHours,
            description: `City override minimum booking hours for ${item.city}, ${item.province}`
          }
        ]) ?? [];

      const settlementRows = input.settlementConfig
        ? [
            {
              code: platformSharePercentCode,
              name: "Platform share percent",
              value: input.settlementConfig.platformSharePercent,
              description: "Platform revenue share percentage applied to completed paid trips."
            }
          ]
        : [];

      const rows = [...provinceRows, ...cityRows, ...settlementRows];

      if (rows.length) {
        await tx.pricingSetting.createMany({
          data: rows
        });
      }

      if (input.fallbackPricing !== undefined) {
        await tx.pricingSetting.upsert({
          where: { code: fallbackFlatFeeCode },
          create: {
            code: fallbackFlatFeeCode,
            name: "Fallback flat fee",
            value: input.fallbackPricing.flatFee,
            description: "Flat hourly fee when pickup pricing is outside configured Canada regions."
          },
          update: {
            value: input.fallbackPricing.flatFee
          }
        });

        await tx.pricingSetting.upsert({
          where: { code: fallbackMinHoursCode },
          create: {
            code: fallbackMinHoursCode,
            name: "Fallback minimum booking hours",
            value: input.fallbackPricing.minHours,
            description: "Minimum booking hours when pickup pricing is outside configured Canada regions."
          },
          update: {
            value: input.fallbackPricing.minHours
          }
        });
      }
    });

    const [zones, pricing] = await Promise.all([
      prisma.serviceZone.findMany({
        where: { isActive: true }
      }),
      prisma.pricingSetting.findMany()
    ]);

    disableResponseCache(response);

    response.json({
      zones,
      pricing,
      provincePricing: parseProvincePricing(pricing),
      cityPricing: parseCityPricing(pricing),
      fallbackPricing: parseFallbackPricing(pricing),
      settlementConfig: parseSettlementConfig(pricing)
    });
  })
);

adminRoutes.get(
  "/admin/promotions/first-ride",
  asyncHandler(async (_request, response) => {
    const config = await prisma.firstRidePromotionConfig.findUnique({ where: { id: firstRidePromotionConfigId } });
    response.json({
      config: config ?? {
        id: firstRidePromotionConfigId,
        enabled: false,
        discountType: PromotionDiscountType.FIXED_AMOUNT,
        discountValue: 0,
        maxDiscountAmount: null,
        minimumBookingAmount: 0,
        startsAt: null,
        endsAt: null,
        usageLimit: null,
        usageCount: 0,
        eligibleMembershipTiers: [],
        combineWithMembershipRates: true
      }
    });
  })
);

adminRoutes.put(
  "/admin/promotions/first-ride",
  asyncHandler(async (request, response) => {
    const input = z.object({
      enabled: z.boolean(),
      discountType: z.nativeEnum(PromotionDiscountType),
      discountValue: z.coerce.number().min(0).max(10000),
      maxDiscountAmount: z.coerce.number().positive().max(10000).nullable().optional(),
      minimumBookingAmount: z.coerce.number().min(0).max(100000),
      startsAt: z.coerce.date().nullable().optional(),
      endsAt: z.coerce.date().nullable().optional(),
      usageLimit: z.coerce.number().int().positive().max(1000000).nullable().optional(),
      eligibleMembershipTiers: z.array(z.nativeEnum(MembershipTier)).default([]),
      combineWithMembershipRates: z.boolean()
    }).superRefine((value, ctx) => {
      if (value.discountType === PromotionDiscountType.PERCENTAGE && value.discountValue > 100) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Percentage discounts cannot exceed 100%." });
      }
      if (value.startsAt && value.endsAt && value.endsAt <= value.startsAt) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "End date must be after the start date." });
      }
    }).parse(request.body);
    const config = await prisma.firstRidePromotionConfig.upsert({
      where: { id: firstRidePromotionConfigId },
      create: { id: firstRidePromotionConfigId, ...input },
      update: input
    });
    await createAuditLog({ actorId: request.auth!.userId, action: "admin.first_ride_promotion.updated", entityType: "FirstRidePromotionConfig", entityId: config.id, details: { enabled: config.enabled, discountType: config.discountType, discountValue: config.discountValue } });
    response.json({ config });
  })
);
