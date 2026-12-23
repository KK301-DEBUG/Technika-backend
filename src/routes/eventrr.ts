import { FastifyPluginAsync } from "fastify";
import { webhookRejection, WebhookEvent } from "../lib/eventrr";
import { applyAlumniBooking } from "../lib/alumni";
import { applyEventBooking } from "../lib/events";
import { applyDelegateBooking } from "../lib/delegate";
import { applyAccommodationBooking } from "../lib/accommodation";
import { applyMerchBooking } from "../lib/merch";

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
    const raw: Buffer = (request as any).rawBody ?? Buffer.alloc(0);
    const h = request.headers;
    const rejection = webhookRejection(raw, h["x-webhook-timestamp"], h["x-webhook-signature"]);

    // Logged for every delivery (no secrets) so failures can be diagnosed.
    request.log[rejection ? "warn" : "info"](
      {
        webhookId: h["x-webhook-id"],
        contentType: h["content-type"],
        bytes: raw.length,
        webhookHeaders: Object.keys(h).filter((k) => k.startsWith("x-webhook")),
        result: rejection ?? "valid",
      },
      "Eventrr webhook received",
    );

    if (rejection) {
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
        case "event":
          await applyEventBooking(booking);
          break;
        case "delegate":
          if (!(await applyDelegateBooking(booking)) && booking.status === "paid") {
            request.log.warn({ booking: booking.id }, "Eventrr: paid delegate booking matches no pass (replaced?)");
          }
          break;
        case "accommodation":
          await applyAccommodationBooking(booking);
          break;
        case "merch":
          await applyMerchBooking(booking);
          break;
      }
    }

    return { received: true };
  });
};

export default eventrrWebhook;
