import { createHash } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { AppError } from "../../common/AppError.js";
import { env } from "../../config/env.js";
import { asyncHandler } from "../../lib/http.js";
import { prisma } from "../../lib/prisma.js";
import { sendEmailBatch } from "../../lib/email.js";

const audience = z.enum(["DRIVER", "CUSTOMER"]);
const message = z.object({
  audience, province: z.string().max(80), city: z.string().max(120),
  recipientId: z.string().trim().min(1).max(128).optional(),
  snapshot: z.string().length(64), requestId: z.string().uuid(),
  subject: z.string().trim().min(1).max(150).regex(/^[^\r\n\x00]+$/),
  body: z.string().trim().min(1).max(5000)
}).strict();
const regions: Record<string, string> = {
  AB: "Alberta", BC: "British Columbia", MB: "Manitoba", NB: "New Brunswick",
  NL: "Newfoundland and Labrador", NS: "Nova Scotia", NT: "Northwest Territories",
  NU: "Nunavut", ON: "Ontario", PE: "Prince Edward Island", QC: "Quebec",
  SK: "Saskatchewan", YT: "Yukon"
};
const normalize = (s: string) => s.trim().replace(/\s+/g, " ").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
function provinceOf(value: string) {
  const key = normalize(value);
  return Object.entries(regions).find(([code, name]) => key === code.toLowerCase() || key === name.toLowerCase())?.[1];
}
function cleanCity(value: string) {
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

type Audience = z.infer<typeof audience>;
function eligibleUsers(role: Audience) {
  return {
    role, status: "ACTIVE" as const,
    ...(role === "DRIVER" ? { driver: { is: { approvedAt: { not: null } } } } : {}),
    NOT: { email: { endsWith: ".invalid", mode: "insensitive" as const } }
  };
}

function accountEmail(value: string) {
  const email = value.trim().toLowerCase();
  return z.string().email().safeParse(email).success && !email.endsWith(".invalid") ? email : null;
}

const personFields = { id: true, fullName: true, email: true } as const;
function recipient(role: Audience, user: { id: string; fullName: string; email: string }) {
  const email = accountEmail(user.email);
  if (!email) return null;
  const snapshot = createHash("sha256").update(JSON.stringify(["individual", role, user.id, user.fullName, email])).digest("hex");
  return { id: user.id, fullName: user.fullName, email, snapshot };
}

async function individualFor(role: Audience, id: string) {
  const user = await prisma.user.findFirst({ where: { ...eligibleUsers(role), id }, select: personFields });
  const person = user && recipient(role, user);
  if (!person) return null;
  return { recipients: [person.email], count: 1, snapshot: person.snapshot,
    person: { fullName: person.fullName, email: person.email } };
}

type Group = { province: string; city: string; emails: Set<string> };
async function groupsFor(role: z.infer<typeof audience>) {
  const users = await prisma.user.findMany({
    where: eligibleUsers(role),
    select: { email: true,
      driver: { select: { serviceAreas: true, application: { select: { address: true, availabilitySchedule: true } } } },
      customerProfile: { select: { primaryAddress: true, savedAddresses: true } }
    }
  });
  const groups = new Map<string, Group>();
  for (const user of users) {
    const email = accountEmail(user.email);
    if (!email) continue;
    const add = (province = "", city = "") => {
      const key = JSON.stringify([province, normalize(city)]);
      if (!groups.has(key)) groups.set(key, { province, city, emails: new Set() });
      groups.get(key)!.emails.add(email);
    };
    add();
    if (role === "DRIVER") {
      const application = user.driver?.application;
      const location = addressParts(application?.address ?? "");
      const city = cleanCity(application?.availabilitySchedule?.match(/City \/ postal code:\s*([^/\n]+)/i)?.[1] ?? "") || location.city;
      const areas = user.driver?.serviceAreas ?? [];
      for (const area of areas) {
        const [region, town] = area.split(":");
        const service = addressParts(region);
        const province = service.province;
        if (!province) continue;
        add(province);
        const local = cleanCity(town ?? "") || service.city ||
          (location.province === province || (!location.province && areas.length === 1) ? city : "");
        if (local) add(province, local);
      }
    } else {
      const profile = user.customerProfile;
      const location = addressParts(profile?.primaryAddress?.trim() || profile?.savedAddresses[0] || "");
      if (location.province) {
        add(location.province);
        if (location.city) add(location.province, location.city);
      }
    }
  }
  return [...groups.values()].map(({ province, city, emails }) => {
    const recipients = [...emails].sort();
    const snapshot = createHash("sha256").update(JSON.stringify([role, province, city, recipients])).digest("hex");
    return { province, city, recipients, snapshot, count: recipients.length };
  });
}

export const audienceEmail = Router();
const entityType = "AudienceEmail";
// Keep name and email lookups out of request URLs and access logs.
audienceEmail.post("/recipients", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "no-store");
  const { audience: role, query } = z.object({ audience, query: z.string().trim().min(1).max(254) }).strict().parse(req.body);
  const term = { contains: query.replace(/[\\%_]/g, ch => "\\" + ch), mode: "insensitive" as const };
  const users = await prisma.user.findMany({
    where: { ...eligibleUsers(role), OR: [{ fullName: term }, { email: term }] },
    select: personFields, orderBy: [{ fullName: "asc" }, { id: "asc" }], take: 21
  });
  res.json({ matches: users.slice(0, 20).map(user => recipient(role, user)).filter(Boolean), more: users.length > 20 });
}));

audienceEmail.get("/", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "no-store");
  const groups = await groupsFor(audience.parse(req.query.audience));
  const history = await prisma.auditLog.findMany({
    where: { entityType }, orderBy: { createdAt: "desc" }, take: 10,
    select: { id: true, createdAt: true, details: true, actor: { select: { fullName: true } } }
  });
  res.json({ groups: groups.map(({ recipients, ...summary }) => summary), history });
}));

audienceEmail.post("/", asyncHandler(async (req, res) => {
  const input = message.parse(req.body);
  const { requestId, snapshot, ...draft } = input;
  if (input.recipientId && (input.province || input.city)) {
    throw new AppError("Choose one recipient or a geographic group.", 400);
  }
  const group = input.recipientId
    ? await individualFor(input.audience, input.recipientId)
    : (await groupsFor(input.audience)).find(g => g.province === input.province && g.city === input.city);
  if (!group || group.snapshot !== snapshot) {
    throw new AppError("Recipients changed. Refresh the audience and review again.", 409, "AUDIENCE_CHANGED");
  }
  if (!env.RESEND_API_KEY) throw new AppError("Email delivery is not configured.", 503, "EMAIL_UNAVAILABLE");
  const id = "email-" + requestId;
  const actorId = req.auth!.userId;
  const fingerprint = createHash("sha256").update(JSON.stringify([actorId, draft, snapshot])).digest("hex");
  const details = { ...draft, ...("person" in group ? { person: group.person } : {}), count: group.count, accepted: 0 };
  const created = await prisma.auditLog.createMany({ data: [{
    id, actorId, entityType, entityId: fingerprint, action: "EMAIL_STARTED", details
  }], skipDuplicates: true });
  if (!created.count) {
    const existing = await prisma.auditLog.findUniqueOrThrow({ where: { id } });
    if (existing.entityId !== fingerprint || existing.action !== "EMAIL_ACCEPTED") {
      throw new AppError("This send was already attempted. Check recent emails before sending again.", 409, "EMAIL_ALREADY_ATTEMPTED");
    }
    res.json(existing.details);
    return;
  }
  for (let i = 0; i < group.count; i += 100) {
    const batch = group.recipients.slice(i, i + 100);
    try {
      await sendEmailBatch(batch, input.subject, input.body, id + "-" + i);
    } catch {
      await prisma.auditLog.update({ where: { id }, data: { action: "EMAIL_UNCONFIRMED", details } });
      throw new AppError(`Provider confirmed ${details.accepted} of ${group.count} emails. Check delivery records before resending.`, 502, "EMAIL_UNCONFIRMED");
    }
    details.accepted += batch.length;
    await prisma.auditLog.update({ where: { id }, data: {
      action: details.accepted === group.count ? "EMAIL_ACCEPTED" : "EMAIL_STARTED", details
    } });
  }
  res.json(details);
}));

const template = message.pick({ audience: true, subject: true, body: true }).extend({
  name: z.string().trim().min(1).max(80).regex(/^[^\r\n\x00]+$/)
});
function templateError(reason: unknown): never {
  if (reason && typeof reason === "object" && "code" in reason) {
    if (reason.code === "P2002") throw new AppError("This audience already has a template with that name.", 409);
    if (reason.code === "P2025") throw new AppError("This template has changed. Reload before editing again.", 409);
  }
  throw reason;
}

audienceEmail.get("/templates", asyncHandler(async (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(await prisma.adminEmailTemplate.findMany({ orderBy: { name: "asc" } }));
}));

audienceEmail.post("/templates", asyncHandler(async (req, res) => {
  const data = template.parse(req.body);
  res.status(201).json(await prisma.adminEmailTemplate.create({ data }).catch(templateError));
}));

audienceEmail.put("/templates/:id", asyncHandler(async (req, res) => {
  const { updatedAt, ...data } = template.extend({ updatedAt: z.string().datetime() }).parse(req.body);
  const where = { id: String(req.params.id), updatedAt: new Date(updatedAt) };
  res.json(await prisma.adminEmailTemplate.update({ where, data }).catch(templateError));
}));

audienceEmail.delete("/templates/:id", asyncHandler(async (req, res) => {
  const updatedAt = z.string().datetime().parse(req.query.updatedAt);
  const where = { id: String(req.params.id), updatedAt: new Date(updatedAt) };
  await prisma.adminEmailTemplate.delete({ where }).catch(templateError);
  res.json({ deleted: true });
}));
