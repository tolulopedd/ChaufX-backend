import type { Booking, Driver, Payment } from "@prisma/client";

type Pickup = Pick<Booking, "pickupLat" | "pickupLng">;
type Location = Pick<Driver, "currentLatitude" | "currentLongitude" | "locationUpdatedAt">;

export function matchingStartedAt(payment: Pick<Payment, "authorizedAt" | "capturedAt" | "recordedAt" | "createdAt">) {
  return payment.authorizedAt ?? payment.capturedAt ?? payment.recordedAt ?? payment.createdAt;
}

// A null radius allows the whole pickup province. The matching clock starts
// when payment is ready, independently of the unpaid checkout deadline.
export function offerRadiusKm(type: Booking["requestType"], started: Date, now: Date) {
  const elapsed = now.getTime() - started.getTime();
  if (type === "LATER" || elapsed >= 10 * 60_000) return null;
  return elapsed >= 5 * 60_000 ? 50 : 25;
}

function rawDistanceKm(startLat: number, startLng: number, endLat: number, endLng: number) {
  const toRadians = (value: number) => (value * Math.PI) / 180;
  const earthRadiusKm = 6371;
  const deltaLat = toRadians(endLat - startLat);
  const deltaLng = toRadians(endLng - startLng);
  const a =
    Math.sin(deltaLat / 2) * Math.sin(deltaLat / 2) +
    Math.cos(toRadians(startLat)) * Math.cos(toRadians(endLat)) * Math.sin(deltaLng / 2) * Math.sin(deltaLng / 2);

  return earthRadiusKm * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

export function haversineDistanceKm(startLat: number, startLng: number, endLat: number, endLng: number) {
  return Number(rawDistanceKm(startLat, startLng, endLat, endLng).toFixed(2));
}

export function pickupDistanceKm(pickup: Pickup, driver: Location, now: Date, freshnessMinutes: number) {
  const { currentLatitude: lat, currentLongitude: lng, locationUpdatedAt: at } = driver;
  if (lat == null || lng == null || !at || at > now || +now - +at > freshnessMinutes * 60_000 ||
      !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  const km = rawDistanceKm(pickup.pickupLat, pickup.pickupLng, lat, lng);
  return Number.isFinite(km) ? km : null;
}
