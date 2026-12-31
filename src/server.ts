import { reconcileBookingOffers } from "./modules/bookings/booking-dispatch.js";
import { createServer } from "node:http";
import { Server } from "socket.io";
import { createApp } from "./app.js";
import { env } from "./config/env.js";
import { prisma } from "./lib/prisma.js";
import { expireTimedOutDispatches } from "./modules/bookings/booking.service.js";
import { resolveOutstandingBookings } from "./modules/payments/booking-cancellation.js";
import { completeExpiredPaidTrips, sendTripExtensionReminders } from "./modules/trips/trip-lifecycle.service.js";
import { retryPendingPushNotifications, sendBookingReminders } from "./lib/notifications.js";
import { cancelExpiredUnpaidAssistedBookings } from "./modules/admin/admin.routes.js";

const app = createApp();
const server = createServer(app);

const io = new Server(server, {
  cors: {
    origin: "*"
  }
});

const paidBookingDispatchIntervalMs = env.BOOKING_DISPATCH_SWEEP_INTERVAL_SECONDS * 1000;
const tripLifecycleIntervalMs = 60_000;
let dispatchRetryInFlight = false;
let tripLifecycleInFlight = false;

async function retryOutstandingPaidBookings() {
  if (dispatchRetryInFlight) {
    return;
  }

  dispatchRetryInFlight = true;
  try {
    await expireTimedOutDispatches();
    await resolveOutstandingBookings();
  } catch (error) {
    // A retry failure must not take the API offline; the next interval will retry it.
    console.error("Unable to retry outstanding paid bookings", error);
  } finally {
    dispatchRetryInFlight = false;
  }
}

let offerSweepRunning = false;
async function processBookingOffers() {
  if (offerSweepRunning) return;
  offerSweepRunning = true;
  try {
    await reconcileBookingOffers();
  } catch (error) {
    console.error("Booking dispatch failed", error);
  }
  try {
    await retryPendingPushNotifications();
  } catch (error) {
    console.error("Push delivery failed", error);
  } finally {
    offerSweepRunning = false;
  }
}

async function processTripLifecycle() {
  if (tripLifecycleInFlight) {
    return;
  }

  tripLifecycleInFlight = true;
  try {
    await sendTripExtensionReminders();
    await completeExpiredPaidTrips();
  } catch (error) {
    console.error("Unable to process paid trip lifecycle", error);
  } finally {
    tripLifecycleInFlight = false;
  }
}

function expireUnpaidBookings() {
  void cancelExpiredUnpaidAssistedBookings().catch((error) => console.error("Unable to expire unpaid bookings", error));
}

const paidBookingDispatchTimer = setInterval(() => {
  void processBookingOffers();
  expireUnpaidBookings();
  void retryOutstandingPaidBookings();
}, paidBookingDispatchIntervalMs);
paidBookingDispatchTimer.unref();

// The normal matching sweep runs too slowly for five-second reminders.
let reminding = false;
const reminderTimer = setInterval(async () => {
  if (reminding) return;
  reminding = true;
  try {
    await sendBookingReminders();
  } catch (error) {
    console.error("Booking reminder delivery failed", error);
  } finally {
    reminding = false;
  }
}, 500);
reminderTimer.unref();

const tripLifecycleTimer = setInterval(() => {
  void processTripLifecycle();
}, tripLifecycleIntervalMs);
tripLifecycleTimer.unref();

io.on("connection", (socket) => {
  socket.on("trip:subscribe", (bookingId: string) => {
    socket.join(`trip:${bookingId}`);
  });
});

async function boot() {
  await prisma.$connect();

  void processBookingOffers();
  expireUnpaidBookings();
  await retryOutstandingPaidBookings();
  await processTripLifecycle();

  server.listen(env.PORT, env.HOST, () => {
    console.log(`ChaufX API running on http://${env.HOST}:${env.PORT}`);
  });
}

boot().catch((error) => {
  console.error("Failed to boot API", error);
  process.exit(1);
});

process.on("SIGINT", async () => {
  clearInterval(paidBookingDispatchTimer);
  clearInterval(tripLifecycleTimer);
  clearInterval(reminderTimer);
  await prisma.$disconnect();
  process.exit(0);
});

process.on("SIGTERM", async () => {
  clearInterval(paidBookingDispatchTimer);
  clearInterval(tripLifecycleTimer);
  clearInterval(reminderTimer);
  await prisma.$disconnect();
  process.exit(0);
});
