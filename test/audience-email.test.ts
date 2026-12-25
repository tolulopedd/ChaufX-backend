import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { env } from "../src/config/env.js";
import { signAccessToken } from "../src/lib/auth.js";
import { prisma } from "../src/lib/prisma.js";
import { addressParts } from "../src/modules/admin/audience-email.js";

it("uses Canadian address fields without inferring a default province", () => {
  expect(addressParts("15 Main St, Montréal, QC H2X 1A1, Canada")).toEqual({ province: "Quebec", city: "Montréal" });
  expect(addressParts("Winnipeg MB R3X 0R3")).toEqual({ province: "Manitoba", city: "Winnipeg" });
  expect(addressParts("11 Main St, Winnipeg, R3X 0R3")).toEqual({ province: undefined, city: "Winnipeg" });
  expect(addressParts("")).toEqual({ province: undefined, city: "" });
});

const url = new URL(process.env.DATABASE_URL || "postgresql://localhost/default");
const isolated = process.env.RUN_EMAIL_DB_TEST === "1" && url.hostname === "127.0.0.1" && url.pathname === "/chaufx_email_test";
describe.skipIf(!isolated)("admin email in a disposable database", () => {
  const key = env.RESEND_API_KEY;
  afterAll(async () => { env.RESEND_API_KEY = key; vi.unstubAllGlobals(); await prisma.$disconnect(); });

  it("separates audiences, rechecks membership and sends one private email per recipient", async () => {
    env.RESEND_API_KEY = "mock";
    const batches: any[][] = [];
    const provider = vi.fn(async (endpoint, options) => {
      expect(endpoint).toBe("https://api.resend.com/emails/batch");
      const batch = JSON.parse(options.body);
      batches.push(batch);
      return Response.json({ data: batch.map(() => ({ id: randomUUID() })) });
    });
    vi.stubGlobal("fetch", provider);
    const app = createApp();
    const path = "/api/admin/audience-email";
    const user = (name: string) => ({ fullName: name, email: name + "@example.com", passwordHash: "-" });
    const admin = await prisma.user.create({ data: { ...user("admin"), role: "ADMIN" } });
    const token = "Bearer " + signAccessToken({ userId: admin.id, role: "admin" });
    for (const name of ["approved", "pending", "disabled", "other"]) {
      const account = await prisma.user.create({ data: { ...user(name), role: "DRIVER", status: name === "disabled" ? "DISABLED" : "ACTIVE" } });
      const info = { licenseNumber: name, yearsOfExperience: 3, emergencyContact: "-", userId: account.id };
      const application = await prisma.driverApplication.create({ data: { ...info, fullName: name, phone: name, email: account.email,
        address: "12 Main St, Winnipeg, R3X 0R3", preferredServiceAreas: ["Manitoba"] } });
      await prisma.driver.create({ data: { ...info, applicationId: application.id, serviceAreas: [name === "other" ? "ON" : "Manitoba"],
        availabilityStatus: false, approvedAt: name === "pending" ? null : new Date() } });
    }
    const customer = await prisma.user.create({ data: { ...user("customer"), role: "CUSTOMER",
      customerProfile: { create: { primaryAddress: "123 Road, Winnipeg, MB R3X 0R3", savedAddresses: [] } } } });
    await prisma.user.create({ data: { ...user("second"), role: "CUSTOMER",
      customerProfile: { create: { savedAddresses: ["1 Main, Toronto, Ontario, Canada"] } } } });
    await prisma.user.create({ data: { ...user("guest"), role: "CUSTOMER", email: "guest@guest.chaufx.invalid" } });
    const get = (audience: string) => request(app).get(path).query({ audience }).set("Authorization", token).expect(200);
    const send = (payload: object) => request(app).post(path).set("Authorization", token).send(payload);
    await request(app).get(path).expect(401);
    await request(app).post(path).set("Authorization", "Bearer " + signAccessToken({ userId: customer.id, role: "customer" })).expect(403);
    const templates = path + "/templates";
    const list = () => request(app).get(templates).set("Authorization", token).expect(200);
    const create = (data: object) => request(app).post(templates).set("Authorization", token).send(data);
    const sample = { audience: "CUSTOMER", name: "Service update", subject: "An update", body: "Customer news" };
    await request(app).get(templates).expect(401);
    await request(app).post(templates).set("Authorization", "Bearer " + signAccessToken({ userId: customer.id, role: "customer" })).send(sample).expect(403);
    await create({ ...sample, audience: "ADMIN" }).expect(400);
    await create({ ...sample, body: " " }).expect(400);
    const saved = (await create(sample).expect(201)).body;
    await create(sample).expect(409);
    const templatePath = templates + "/" + saved.id;
    const update = () => request(app).put(templatePath).set("Authorization", token)
      .send({ ...sample, updatedAt: saved.updatedAt, body: "Updated text" });
    const edited = (await update().expect(200)).body;
    await update().expect(409);
    expect((await list()).body).toContainEqual(expect.objectContaining({ ...sample, body: "Updated text" }));
    await request(app).delete(templatePath).query({ updatedAt: edited.updatedAt }).set("Authorization", token).expect(200);
    expect((await list()).body.some((t: {id: string}) => t.id === saved.id)).toBe(false);
    expect(provider).not.toHaveBeenCalled();
    const drivers = (await get("DRIVER")).body.groups;
    expect(drivers.find((g:any) => !g.province).count).toBe(2);
    const match = drivers.find((g:any) => g.city === "Winnipeg" && g.province === "Manitoba");
    expect(match.count).toBe(1);
    const draft = { audience: "DRIVER", province: match.province, city: match.city, snapshot: match.snapshot,
      requestId: randomUUID(), subject: "Booking available", body: "Sign in\nto review." };
    await send({ ...draft, subject: "a\nb" }).expect(400);
    await send({ ...draft, audience: "CUSTOMER" }).expect(409);
    await send(draft).expect(200);
    await send(draft).expect(200);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toEqual([expect.objectContaining({ to: ["approved@example.com"], text: draft.body })]);
    const customers = (await get("CUSTOMER")).body.groups;
    expect(customers.find((g:any) => g.city === "Toronto").count).toBe(1);
    const all = customers.find((g:any) => !g.province);
    expect(all.count).toBe(2);
    const customerDraft = { ...draft, requestId: randomUUID(), audience: "CUSTOMER", province: "", city: "", snapshot: all.snapshot, body: "Customer update" };
    await send(customerDraft).expect(200);
    expect(batches[1].map(m => m.to)).toEqual([["customer@example.com"], ["second@example.com"]]);
    const search = (audience: string, query: string) => request(app).post(path + "/recipients")
      .set("Authorization", token).send({ audience, query }).expect(200);
    await request(app).post(path + "/recipients").set("Authorization", "Bearer " + signAccessToken({ userId: customer.id, role: "customer" }))
      .send({ audience: "DRIVER", query: "approved" }).expect(403);
    expect((await search("DRIVER", "example")).body.matches.map((p:any) => p.fullName)).toEqual(["approved", "other"]);
    expect((await search("CUSTOMER", "guest")).body.matches).toHaveLength(0);
    expect((await search("DRIVER", "customer")).body.matches).toHaveLength(0);
    expect((await search("CUSTOMER", "%")).body.matches).toHaveLength(0);
    const driver = (await search("DRIVER", "APPROV")).body.matches[0];
    const rider = (await search("CUSTOMER", "CUSTOMER@EXAMPLE.COM")).body.matches[0];
    const singleDriver = { ...draft, city: "", province: "", requestId: randomUUID(), recipientId: driver.id, snapshot: driver.snapshot };
    const singleCustomer = { ...customerDraft, requestId: randomUUID(), recipientId: rider.id, snapshot: rider.snapshot };
    await send({ ...singleDriver, province: "Ontario" }).expect(400);
    await send({ ...singleDriver, recipientId: "" }).expect(400);
    await send({ ...singleDriver, recipientId: undefined }).expect(409);
    await send({ ...singleDriver, recipientId: rider.id }).expect(409);
    await send({ ...singleCustomer, recipientId: driver.id }).expect(409);
    await send(singleDriver).expect(200);
    await send(singleDriver).expect(200);
    await send(singleCustomer).expect(200);
    expect(batches.slice(2).map(batch => batch.map(message => message.to))).toEqual([[["approved@example.com"]], [["customer@example.com"]]]);
    const history = (await get("CUSTOMER")).body.history;
    expect(history[0].details.person).toEqual({ fullName: "customer", email: "customer@example.com" });
    await prisma.user.update({ where: { id: driver.id }, data: { email: "changed@example.com" } });
    await send({ ...singleDriver, requestId: randomUUID() }).expect(409);
    await prisma.driver.update({ where: { userId: driver.id }, data: { approvedAt: null } });
    expect((await search("DRIVER", "changed")).body.matches).toHaveLength(0);
    provider.mockResolvedValueOnce(new Response("", { status: 500 }));
    await send({ ...customerDraft, requestId: randomUUID() }).expect(502);
    await prisma.user.update({ where: { id: customer.id }, data: { status: "DISABLED" } });
    await send({ ...customerDraft, requestId: randomUUID() }).expect(409);
    await send({ ...singleCustomer, requestId: randomUUID() }).expect(409);
    expect(provider).toHaveBeenCalledTimes(5);
    expect((await get("DRIVER")).body.history.map((h:any) => h.details.accepted)).toEqual([0, 1, 1, 2, 1]);
  });
});
