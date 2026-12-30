import { describe, expect, it } from "vitest";
import { pickupProvince, servesPickup } from "../src/modules/bookings/offer-region.js";

describe("pickup province routing", () => {
  const pickup = { pickupLocation: "10 Ontario Street, Winnipeg, MB R3C 0A1, Canada", zoneCode: "Ontario" };
  it("uses the pickup province even when the street or pricing zone names a different province", () => {
    expect(pickupProvince(pickup)).toBe("Manitoba");
    expect(servesPickup(["Ontario"], pickup)).toBe(false);
    expect(servesPickup(["MB"], pickup)).toBe(true);
    expect(servesPickup(["Ontario", "Manitoba"], pickup)).toBe(true);
    expect(servesPickup(["Winnipeg, MB"], pickup)).toBe(true);
    expect(servesPickup(["Manitoba:Winnipeg"], pickup)).toBe(true);
  });
  it("does not broadcast nationally for missing or generic profiles or unknown pickups", () => {
    expect(servesPickup([], pickup)).toBe(false);
    expect(servesPickup(["Canada", "All", "Nationwide"], pickup)).toBe(false);
    expect(servesPickup(["Manitoba"], { pickupLocation: "Unknown", zoneCode: "CANADA" })).toBe(false);
  });
  it("supports legacy Winnipeg zones and Québec accents", () => {
    expect(pickupProvince({ pickupLocation: "Winnipeg", zoneCode: "WPG-CENTRAL" })).toBe("Manitoba");
    expect(servesPickup([" QC "], { pickupLocation: "Montreal, Québec, Canada", zoneCode: "ON" })).toBe(true);
  });
});
