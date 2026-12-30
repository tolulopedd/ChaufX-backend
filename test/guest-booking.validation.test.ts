import { describe, expect, it } from "vitest";
import { guestBookingEstimateSchema, guestBookingSchema } from "../src/modules/guest-bookings/guest-bookings.routes.js";

const pickup = {
  pickupLocation: "Winnipeg, Manitoba", pickupLat: 49.89, pickupLng: -97.13,
  scheduledStartAt: "2027-01-01T18:00:00Z", expectedDurationMinutes: 120, zoneCode: "Manitoba"
};
const contact = { fullName: "Guest Test", email: "guest@example.com", phone: "2045550100" };

describe.each(["NOW", "LATER"])("guest %s", requestType => {
  const trip = { ...pickup, requestType };
  it("quotes before contact details and books with a blank or omitted destination", () => {
    for (const fields of [{}, { destinationLocation: "", destinationLat: 0, destinationLng: 0 },
      { destinationLocation: "  ", destinationLat: 49, destinationLng: -99 }]) {
      const expected = { destinationLocation: "Destination to be confirmed", destinationLat: pickup.pickupLat, destinationLng: pickup.pickupLng };
      expect(guestBookingEstimateSchema.parse({ ...trip, ...fields })).toMatchObject(expected);
      expect(guestBookingSchema.parse({ ...trip, ...fields, ...contact })).toMatchObject(expected);
    }
  });
  it("requires a selected pickup and keeps a selected destination", () => {
    const destination = { destinationLocation: "The Forks", destinationLat: 49.887, destinationLng: -97.13 };
    for (const schema of [guestBookingEstimateSchema, guestBookingSchema]) {
      const input = { ...trip, ...contact, ...destination };
      expect(schema.parse(input)).toMatchObject(destination);
      expect(schema.safeParse({ ...input, pickupLocation: "" }).success).toBe(false);
      expect(schema.safeParse({ ...input, destinationLat: 0, destinationLng: 0 }).success).toBe(false);
      expect(schema.safeParse({ ...input, destinationLng: undefined }).success).toBe(false);
    }
  });
});
