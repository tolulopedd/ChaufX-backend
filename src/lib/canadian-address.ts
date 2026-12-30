const regions: Record<string, string> = {
  AB: "Alberta", BC: "British Columbia", MB: "Manitoba", NB: "New Brunswick",
  NL: "Newfoundland and Labrador", NS: "Nova Scotia", NT: "Northwest Territories",
  NU: "Nunavut", ON: "Ontario", PE: "Prince Edward Island", QC: "Quebec",
  SK: "Saskatchewan", YT: "Yukon"
};
export const normalize = (s: string) => s.trim().replace(/\s+/g, " ").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
export function provinceOf(value: string) {
  const key = normalize(value);
  return Object.entries(regions).find(([code, name]) => key === code.toLowerCase() || key === name.toLowerCase())?.[1];
}
export function cleanCity(value: string) {
  const city = value.trim().replace(/\s+/g, " ");
  return /^[\p{L}][\p{L} .’'-]{1,119}$/u.test(city) && !/^(not provided|canada|unknown)$/i.test(city) ? city : "";
}

// The application stores street, city, postal code. Customer profiles normally
// include the province too. Never fall back to the booking pricing region.
export function addressParts(address: string) {
  const parts = address.replace(/,?\s*Canada\s*$/i, "").replace(/,?\s*[A-Z]\d[A-Z]\s?\d[A-Z]\d\s*$/i, "")
    .split(",").map(s => s.trim()).filter(Boolean);
  const last = parts.at(-1) ?? "";
  const province = provinceOf(last);
  if (province) return { province, city: cleanCity(parts.at(-2) ?? "") };
  const combined = last.match(/^(.+)\s+([a-z]{2})$/i);
  if (combined && provinceOf(combined[2])) return { province: provinceOf(combined[2]), city: cleanCity(combined[1]) };
  return { province: undefined, city: parts.length >= 2 ? cleanCity(last) : "" };
}
