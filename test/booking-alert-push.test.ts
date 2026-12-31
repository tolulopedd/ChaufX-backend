import { afterEach, expect, it, vi } from "vitest";
import { notifyUser } from "../src/lib/notifications.js";

const db = vi.hoisted(() => ({
  notification: { create: vi.fn(), findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
  bookingDispatch: { findFirst: vi.fn() },
  pushDevice: { findMany: vi.fn() }
}));
vi.mock("../src/lib/prisma.js", () => ({ prisma: db }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function send(meta: Record<string, string>, live = true) {
  const push = vi.fn(async (_url: string, _options: RequestInit) =>
    Response.json({ data: [{ status: "ok" }] }));
  vi.stubGlobal("fetch", push);
  const notification = {
    id: "message", userId: "user", type: "BOOKING_SUBMITTED", channel: "PUSH",
    title: "Booking", body: "Review trip", meta
  } as const;
  db.notification.create.mockResolvedValue(notification);
  db.notification.findUnique.mockResolvedValue(notification);
  db.pushDevice.findMany.mockResolvedValue([{ expoPushToken: "test-device" }]);
  db.bookingDispatch.findFirst.mockResolvedValue(live ? {
    driver: { serviceAreas: ["Manitoba"] },
    booking: { zoneCode: "WPG-1", pickupLocation: "Winnipeg, Manitoba" }
  } : null);
  await notifyUser(notification);
  return push.mock.calls.flatMap(([, options]) => JSON.parse(String(options.body)));
}

it.each(["NOW", "LATER"])("uses the driver alert for a live %s offer", async requestType => {
  const messages = await send({ bookingId: "trip", dispatchId: "offer", requestType });
  expect(messages).toEqual([expect.objectContaining({
    sound: "chaufx_request.wav", priority: "high", channelId: "booking-requests-v2", categoryId: "BOOKING_REQUEST"
  })]);
  expect(db.pushDevice.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ appVariant: "driver" })
  }));
});

it("retains the standard sound for booking notifications without a driver offer", async () => {
  expect(await send({ bookingId: "trip" })).toEqual([expect.objectContaining({
    sound: "default", channelId: "default"
  })]);
});

it("does not push a closed offer", async () => {
  expect(await send({ bookingId: "trip", dispatchId: "closed" }, false)).toEqual([]);
});
