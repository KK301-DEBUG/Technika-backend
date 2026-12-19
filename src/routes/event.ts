import { FastifyPluginAsync } from "fastify";
import { AuthUser, validateAuthToken } from "../lib/auth";
import { registrationEventIds } from "../lib/event-catalog";
import { getRegisteredEvents, getRegistrationStatus, registerForEvent } from "../lib/events";
import { HttpError } from "../lib/utils";

const event: FastifyPluginAsync = async (fastify): Promise<void> => {
  fastify.decorateRequest("user", null);

  fastify.addHook("onRequest", async (request, reply) => {
    const user = await validateAuthToken(request).catch(() => null);
    if (!user) {
      return reply.code(401).send({ error: true, message: "Unauthorized" });
    }
    request.setDecorator("user", user);
    reply.header("Cache-Control", "no-store");
  });

  /** `{ events: { [eventId]: status } }` — the delegate portal uses it for the discount. */
  fastify.get("/event/registered", async function (request) {
    const user = request.getDecorator<AuthUser>("user");
    return { success: true, events: await getRegisteredEvents(user.id) };
  });

  fastify.get("/event/registration-status", async function (request) {
    const user = request.getDecorator<AuthUser>("user");
    return getRegistrationStatus(user);
  });

  fastify.post<{ Params: { eventId: string } }>(
    "/event/:eventId/register",
    { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async function (request) {
      const user = request.getDecorator<AuthUser>("user");
      const { eventId } = request.params;
      if (!registrationEventIds.has(eventId)) throw new HttpError(404, "Event not found.");
      if (!(await registerForEvent(user, eventId))) {
        throw new HttpError(403, "Free registration requires a verified BIT Patna student account or a confirmed alumni or delegate pass.");
      }
      return { status: "confirmed" };
    },
  );
};

export default event;
