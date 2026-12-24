import { describe, expect, it } from "vitest";
import { createBookingSchema, validateBookingStartTime } from "../src/modules/bookings/bookings.routes.js";

describe("booking validation", () => {
  const pickupOnly = {
    requestType: "NOW", pickupLocation: "Downtown Winnipeg", pickupLat: 49.89, pickupLng: -97.13,
    scheduledStartAt: "2027-01-01T18:00:00Z", expectedDurationMinutes: 120, zoneCode: "WPG-CENTRAL"
  };

  it.each(["NOW", "LATER"])("accepts a pickup-only %s trip", (requestType) => {
    expect(createBookingSchema.parse({ ...pickupOnly, requestType })).toMatchObject({
      destinationLocation: "Destination to be confirmed",
      destinationLat: pickupOnly.pickupLat,
      destinationLng: pickupOnly.pickupLng
    });
  });

  it("discards stale coordinates when the destination is cleared", () => {
    const result = createBookingSchema.parse({ ...pickupOnly, destinationLocation: "  ", destinationLat: 10, destinationLng: 11 });
    expect(result.destinationLat).toBe(pickupOnly.pickupLat);
    expect(result.destinationLng).toBe(pickupOnly.pickupLng);
  });

  it("requires and preserves coordinates for a supplied destination", () => {
    const trip = { ...pickupOnly, destinationLocation: "The Forks", destinationLat: 49.887 };
    expect(createBookingSchema.safeParse({ ...trip, destinationLng: "" }).success).toBe(false);
    const result = createBookingSchema.parse({ ...trip, destinationLng: -97.13 });
    expect(result).toMatchObject({ destinationLocation: "The Forks", destinationLat: 49.887, destinationLng: -97.13 });
  });

  it("rejects too-short pickup labels", () => {
    const result = createBookingSchema.safeParse({
      requestType: "NOW",
      pickupLocation: "A",
      pickupLat: 49.89,
      pickupLng: -97.13,
      destinationLocation: "Downtown Winnipeg",
      destinationLat: 49.88,
      destinationLng: -97.11,
      scheduledStartAt: new Date().toISOString(),
      expectedDurationMinutes: 60,
      zoneCode: "WPG-CENTRAL"
    });

    expect(result.success).toBe(false);
  });

  it("requires scheduled requests to start at least one hour ahead", () => {
    const now = new Date("2026-10-03T12:00:00.000Z");

    expect(validateBookingStartTime("LATER", new Date("2026-10-03T12:59:59.999Z"), now)).toBe(false);
    expect(validateBookingStartTime("LATER", new Date("2026-10-03T13:00:00.000Z"), now)).toBe(true);
  });

  it("rejects Book Now requests whose start time has already passed", () => {
    const now = new Date("2026-10-03T12:00:00.000Z");

    expect(validateBookingStartTime("NOW", new Date("2026-10-03T11:59:59.999Z"), now)).toBe(false);
    expect(validateBookingStartTime("NOW", new Date("2026-10-03T12:00:00.000Z"), now)).toBe(true);
  });
});
