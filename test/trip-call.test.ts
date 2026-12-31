import express, { type ErrorRequestHandler } from "express";
import request from "supertest";
import { beforeEach, expect, it, vi } from "vitest";
import { tripMessagesRoutes } from "../src/modules/trip-messages/trip-messages.routes.js";
import { dialableNumber } from "../src/modules/trip-messages/trip-call.js";

const lookup = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/prisma.js", () => ({ prisma: { booking: { findUnique: lookup } } }));
vi.mock("../src/middleware/auth.js", () => ({
  requireAuth: ((req, res, next) => {
    const userId = req.get("test-user");
    if (!userId) return res.sendStatus(401);
    req.auth = { userId, role: req.get("test-role") as "customer" | "driver" };
    next();
  }) as express.RequestHandler
}));

const app = express();
app.use(express.json(), tripMessagesRoutes);
app.use(((err, _req, res, _next) => res.status(err.statusCode ?? 400).json({ code: err.code })) as ErrorRequestHandler);

const booking = {
  status: "ACCEPTED", assignedDriverId: "driver-profile",
  customer: { userId: "rider", user: { phone: "204-555-0150" } },
  assignedDriver: { userId: "chauffeur", approvedAt: new Date(), user: { phone: "+1 (204) 555-0140", status: "ACTIVE" } }
};
beforeEach(() => { lookup.mockReset().mockResolvedValue(booking); });

function call(role = "customer", user = "rider", driverId = "driver-profile") {
  return request(app).post("/bookings/trip/call").set("test-role", role).set("test-user", user).send({ assignedDriverId: driverId });
}

it.each(["ACCEPTED", "ENROUTE", "ACTIVE"])("returns only the counterpart number during %s", async status => {
  lookup.mockResolvedValue({ ...booking, status });
  await call().expect(200, { phone: "+12045550140" }).expect("Cache-Control", "private, no-store");
  await call("driver", "chauffeur").expect(200, { phone: "+12045550150" });
});

it("uses the trip's guest contact and never the account placeholder", async () => {
  lookup.mockResolvedValue({ ...booking, guestBooking: { phone: "204 555 0151" } });
  await call("driver", "chauffeur").expect(200, { phone: "+12045550151" });
});

it.each(["PENDING", "AWAITING_PAYMENT", "COMPLETED", "CANCELLED"])("blocks %s", async status => {
  lookup.mockResolvedValue({ ...booking, status });
  await call().expect(404);
  await call("driver", "chauffeur").expect(404);
});

it("blocks inactive assignments, cancellations in progress and missing numbers", async () => {
  for (const changes of [{ assignedDriver: null }, { cancellation: {} }, { cancelledAt: new Date() }, { completedAt: new Date() }]) {
    lookup.mockResolvedValue({ ...booking, ...changes });
    await call().expect(404);
  }
  lookup.mockResolvedValue({ ...booking, assignedDriver: { ...booking.assignedDriver, user: { status: "ACTIVE", phone: null } } });
  await call().expect(409, { code: "PHONE_UNAVAILABLE" });
});

it("rejects unrelated accounts, stale assignments, admins and unauthenticated users", async () => {
  await call("customer", "other").expect(404);
  await call("driver", "old-driver").expect(404);
  await call("customer", "rider", "old-profile").expect(404);
  await call("admin").expect(403);
  await call("customer", "").expect(401);
});

it.each(["*67+12045550140", "+12045550140,123", "tel:2045550140", "+12045550140#", "911", ""])("rejects unsafe dial string %j", raw => {
  expect(dialableNumber(raw)).toBeNull();
});
