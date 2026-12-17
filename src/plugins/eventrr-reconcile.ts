import { FastifyPluginAsync } from "fastify";
import { eventrr } from "../lib/eventrr";
import { reconcilePendingAlumni } from "../lib/alumni";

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
    try {
      const changed = await reconcilePendingAlumni(eventrr.syncBooking);
      if (changed) fastify.log.info({ changed }, "Eventrr reconcile: alumni payments updated");
    } catch (error) {
      fastify.log.warn({ err: error }, "Eventrr reconcile failed");
    } finally {
      running = false;
    }
  };

  fastify.addHook("onReady", async () => {
    timer = setInterval(() => void tick(), INTERVAL_MS);
    timer.unref();
    void tick();
  });
  fastify.addHook("onClose", async () => clearInterval(timer));
};

export default reconcile;
