import { FastifyPluginAsync } from "fastify";
import { isBitEmail } from "../lib/utils";
import { validateAuthToken } from "../lib/auth";

const root: FastifyPluginAsync = async (fastify, opts): Promise<void> => {
  fastify.get("/", async function (request, reply) {
    return { message: "Welcome to Technika API" };
  });

  fastify.get("/health", async function (request, reply) {
    return { status: "ok", timestamp: new Date().toISOString() };
  });

  // Signed-in users can only check their own email, so this can't be used to
  // probe which addresses are BIT roll numbers.
  fastify.get<{
    Params: { email: string };
  }>("/isBitEmail/:email", async function (request, reply) {
    const user = await validateAuthToken(request).catch(() => null);
    if (!user) {
      reply.code(401);
      return { error: true, message: "Unauthorized" };
    }
    const email = (request.params.email ?? "").trim().toLowerCase();
    if (email !== (user.email ?? "").trim().toLowerCase()) {
      reply.code(403);
      return { error: true, message: "You can only check your own email" };
    }
    return { success: true, isBitEmail: isBitEmail(email) };
  });
};

export default root;
