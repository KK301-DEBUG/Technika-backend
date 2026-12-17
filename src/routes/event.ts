import { FastifyPluginAsync } from "fastify";
import { AuthUser, validateAuthToken } from "../lib/auth";
import { getRegisteredEvents } from "../lib/events";

const event: FastifyPluginAsync = async (fastify): Promise<void> => {
  fastify.decorateRequest("user", null);

  fastify.addHook("onRequest", async (request, reply) => {
    const user = await validateAuthToken(request).catch(() => null);
    if (!user) {
      return reply.code(401).send({ error: true, message: "Unauthorized" });
    }
    request.setDecorator("user", user);
  });

  /** `{ events: { [eventId]: status } }` — the delegate portal uses it for the discount. */
  fastify.get("/event/registered", async function (request) {
    const user = request.getDecorator<AuthUser>("user");
    return { success: true, events: await getRegisteredEvents(user.id) };
  });
};

export default event;
