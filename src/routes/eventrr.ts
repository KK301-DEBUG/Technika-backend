import { FastifyPluginAsync } from "fastify";
import { verifyWebhook, WebhookEvent } from "../lib/eventrr";
import { applyAlumniBooking } from "../lib/alumni";

/**
 * Eventrr webhook: set the workspace `webhook_url` to `${BASE_URL}/eventrr/webhook`.
 *
 * Signed with HMAC-SHA256 over the raw body, so this plugin keeps the raw
 * bytes. Deliveries can repeat; every handler is idempotent, so a repeat is
 * harmless. Each booking's `metadata.kind` picks the feature it belongs to.
 */
const eventrrWebhook: FastifyPluginAsync = async (fastify): Promise<void> => {
  // Scoped to this plugin: keep the raw body for signature verification.
  fastify.removeContentTypeParser("application/json");
  fastify.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    (request as any).rawBody = body;
    try {
      done(null, JSON.parse((body as Buffer).toString("utf8")));
    } catch {
      done(null, null);
    }
  });

  fastify.post("/eventrr/webhook", async function (request, reply) {
    const raw: Buffer | undefined = (request as any).rawBody;
    const valid =
      raw &&
      verifyWebhook(raw, request.headers["x-webhook-timestamp"], request.headers["x-webhook-signature"]);

    if (!valid) {
      reply.code(401);
      return { error: true, message: "Invalid signature" };
    }

    const event = request.body as WebhookEvent | null;
    const booking = event?.data?.booking;
    request.log.info({ webhookId: request.headers["x-webhook-id"], type: event?.type, booking: booking?.id }, "Eventrr webhook");

    if (event?.type === "payment.refund_required") {
      request.log.warn({ booking: booking?.id }, "Eventrr: payment needs a manual refund");
    }

    if (booking) {
      switch (booking.metadata?.kind) {
        case "alumni":
          await applyAlumniBooking(booking);
          break;
      }
    }

    return { received: true };
  });
};

export default eventrrWebhook;
