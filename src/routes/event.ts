import { FastifyPluginAsync } from "fastify";
import { AuthUser, validateAuthToken } from "../lib/auth";
import { EVENT_SLUGS, getRegisteredEvents, isEventEligible, registerFreeEvent } from "../lib/events";
import { HttpError } from "../lib/utils";

/**
 * Event registration: free for BIT Patna students and holders of a paid
 * alumni or delegate pass (lib/events.ts). Contract: frontend
 * src/lib/event-registration.ts.
 */
const event: FastifyPluginAsync = async (fastify): Promise<void> => {
  fastify.decorateRequest("user", null);

  fastify.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const user = await validateAuthToken(request).catch(() => null);
    if (!user) {
      return reply.code(401).send({ error: true, message: "Unauthorized" });
    }
    request.setDecorator("user", user);
  });

  /** `{ events: { [eventSlug]: status } }` — dashboard and common room. */
  fastify.get("/event/registered", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async function (request) {
    const user = request.getDecorator<AuthUser>("user");
    return { success: true, events: await getRegisteredEvents(user.id) };
  });

  /** `{ eligible, events }`: may this user register, and where they already are. */
  fastify.get("/event/registration-status", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async function (request) {
    const user = request.getDecorator<AuthUser>("user");
    const [eligible, events] = await Promise.all([isEventEligible(user), getRegisteredEvents(user.id)]);
    return { success: true, eligible, events };
  });

  /** Free registration for one event. Returns `{ status: "confirmed" }`. */
  fastify.post<{ Params: { slug: string } }>(
    "/event/:slug/register",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async function (request) {
      const user = request.getDecorator<AuthUser>("user");
      const { slug } = request.params;
      if (!EVENT_SLUGS.has(slug)) throw new HttpError(404, "Event not found.");
      if (!(await isEventEligible(user))) {
        throw new HttpError(
          403,
          "Free registration requires a verified BIT Patna student account or a confirmed alumni or delegate pass.",
        );
      }
      await registerFreeEvent(user.id, slug);
      return { success: true, status: "confirmed" };
    },
  );
};

export default event;
