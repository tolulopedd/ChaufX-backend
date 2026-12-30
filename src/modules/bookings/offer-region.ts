import { addressParts, provinceOf } from "../../lib/canadian-address.js";

type Pickup = { pickupLocation: string; zoneCode: string };

// Use the pickup address, never the destination, customer's home or driver GPS.
// A province name in a street (e.g. Manitoba Street, Toronto) is not a province.
export function pickupProvince(booking: Pickup) {
  const region = addressParts(booking.pickupLocation);
  if (region.province) return region.province;
  if (/\bwinnipeg\b/i.test(region.city) || /^WPG-/i.test(booking.zoneCode)) return "Manitoba";
  return provinceOf(booking.zoneCode);
}

export function servesPickup(areas: string[], booking: Pickup) {
  const province = pickupProvince(booking);
  if (!province) return false;
  // "Canada" is also the default for some legacy profiles. Require an
  // explicit province rather than treating an unset profile as nationwide.
  return areas.some(area => addressParts(area.split(":")[0]).province === province);
}
