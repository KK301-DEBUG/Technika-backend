import { FastifyPluginAsync } from "fastify";
import { eventrr } from "../lib/eventrr";
import { reconcilePendingAlumni } from "../lib/alumni";
import { getEventFees, reconcilePendingEvents } from "../lib/events";
import { reconcilePendingDelegates } from "../lib/delegate";
import { reconcilePendingAccommodation } from "../lib/accommodation";
import { reconcilePendingMerch } from "../lib/merch";

/**
 * Every 2 minutes, re-checks pending Eventrr bookings so payments are
 * confirmed even when no webhook arrives. Off when Eventrr isn't configured.
 */
const INTERVAL_MS = 2 * 60 * 1000;

const reconcile: FastifyPluginAsync = async (fastify): Promise<void> => {
  if (!process.env.EVENTRR_API_KEY) return;

  let timer: NodeJS.Timeout | undefined;
  let running = false;

  const tick = async () => {
    if (running) return;
    running = true;
    for (const [kind, reconcileKind] of [
      ["alumni", reconcilePendingAlumni],
      ["event", reconcilePendingEvents],
      ["delegate", reconcilePendingDelegates],
      ["accommodation", reconcilePendingAccommodation],
      ["merch", reconcilePendingMerch],
    ] as const) {
      try {
        const { changed, failed } = await reconcileKind(eventrr.syncBooking);
        if (changed) fastify.log.info({ changed }, `Eventrr reconcile: ${kind} payments updated`);
        for (const { bookingId, error } of failed) {
          fastify.log.warn({ err: error, booking: bookingId }, `Eventrr reconcile: ${kind} booking check failed`);
        }
      } catch (error) {
        fastify.log.warn({ err: error }, `Eventrr reconcile (${kind}) failed`);
      }
    }
    running = false;
  };

  fastify.addHook("onReady", async () => {
    timer = setInterval(() => void tick(), INTERVAL_MS);
    timer.unref();
    void tick();
    void getEventFees(); // so the first visitor doesn't wait for them
  });
  fastify.addHook("onClose", async () => clearInterval(timer));
};

export default reconcile;
