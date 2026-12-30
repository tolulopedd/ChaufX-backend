import { expect, it } from "vitest";
import { matchingStartedAt, offerRadiusKm, pickupDistanceKm } from "../src/modules/bookings/offer-distance.js";

const now = new Date("2027-01-02T05:00:00Z");
const ago = (ms: number) => new Date(+now - ms);

it("starts the search when funds become available, not at checkout creation", () => {
  const payment = { createdAt: ago(720000), authorizedAt: now, capturedAt: null, recordedAt: null };
  expect(matchingStartedAt(payment)).toBe(now);
  expect(matchingStartedAt({ ...payment, authorizedAt: null, capturedAt: now })).toBe(now);
  expect(matchingStartedAt({ ...payment, authorizedAt: null, recordedAt: now })).toBe(now);
});

it("expands at exactly five and ten minutes, and never delays scheduled requests", () => {
  expect(offerRadiusKm("NOW", ago(299999), now)).toBe(25);
  expect(offerRadiusKm("NOW", ago(300000), now)).toBe(50);
  expect(offerRadiusKm("NOW", ago(599999), now)).toBe(50);
  expect(offerRadiusKm("NOW", ago(600000), now)).toBeNull();
  expect(offerRadiusKm("LATER", now, now)).toBeNull();
});

it("only uses fresh coordinates and measures straight-line distance to pickup", () => {
  const pickup = { pickupLat: 49.9, pickupLng: -97.1 };
  const driver = { currentLatitude: 50.2, currentLongitude: -97.1, locationUpdatedAt: now };
  expect(pickupDistanceKm(pickup, driver, now, 15)).toBeCloseTo(33.36, 2);
  expect(pickupDistanceKm(pickup, { ...driver, currentLongitude: null }, now, 15)).toBeNull();
  expect(pickupDistanceKm(pickup, { ...driver, locationUpdatedAt: ago(900001) }, now, 15)).toBeNull();
  expect(pickupDistanceKm(pickup, { ...driver, locationUpdatedAt: null }, now, 15)).toBeNull();
});
