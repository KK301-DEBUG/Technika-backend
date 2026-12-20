import { FastifyPluginAsync } from "fastify";
import * as z from "zod";
import { AuthUser, validateAuthToken } from "../lib/auth";
import { supabase } from "../lib/supabase";
import { activePaymentUrl, eventrr } from "../lib/eventrr";
import {
  applyEventBooking,
  EVENT_SLUGS,
  EventRow,
  eventrrEventId,
  feesFor,
  freeAccess,
  getEventRow,
  getRegisteredEvents,
} from "../lib/events";
import { FRONT_END_BASE_URL, PaymentStatus } from "../constants";
import { HttpError } from "../lib/utils";

/**
 * Event registration (rules in lib/events.ts): free for BIT Patna students,
 * free solo events for paid alumni/delegate passes, otherwise the event's fee
 * through Eventrr. Contract: frontend src/lib/event-registration.ts.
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

  /**
   * `{ access, fees, events }`: access = "all" (BIT) | "solo" (paid pass) | null;
   * fees = `{ [slug]: rupees }` for this user, 0 = free, unlisted = closed;
   * events = `{ [slug]: status }`. `eligible` is kept for older frontends.
   */
  fastify.get("/event/registration-status", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async function (request) {
    const user = request.getDecorator<AuthUser>("user");
    const access = await freeAccess(user);
    const [fees, events] = await Promise.all([feesFor(access), getRegisteredEvents(user.id)]);
    return { success: true, eligible: access !== null, access, fees, events };
  });

  /**
   * Register for one event. Body (paid events only): { name, phone }; a
   * pending registration may resend it empty to get its payment link again.
   * Returns { status: "confirmed" } or { status: "pending_payment", paymentUrl }.
   */
  fastify.post<{ Params: { slug: string } }>(
    "/event/:slug/register",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async function (request, reply) {
      const user = request.getDecorator<AuthUser>("user");
      const { slug } = request.params;
      if (!EVENT_SLUGS.has(slug)) throw new HttpError(404, "Event not found.");

      let row = await getEventRow(user.id, slug);
      if (row?.status === PaymentStatus.Confirmed) return { success: true, status: PaymentStatus.Confirmed };

      const fee = (await feesFor(await freeAccess(user)))[slug];
      if (fee === undefined) throw new HttpError(403, "Registration for this event is not open for your account yet.");

      // A booking from before (e.g. when the user had no pass yet): keep it if paid.
      if (row?.eventrr_booking_id) {
        const booking = await eventrr.syncBooking(row.eventrr_booking_id);
        const status = await applyEventBooking(booking);
        if (status === PaymentStatus.Confirmed) return { success: true, status };
        if (status === PaymentStatus.PendingPayment && fee > 0) {
          const paymentUrl = await activePaymentUrl(booking).catch((err) => {
            request.log.warn({ err, booking: booking.id }, "Eventrr: event payment link refresh failed");
            return "";
          });
          if (!paymentUrl) throw new HttpError(502, "Payment link unavailable, try again.");
          return { success: true, status, paymentUrl };
        }
        if (status === PaymentStatus.PendingPayment) await eventrr.cancelBooking(booking.id).catch(() => undefined);
        // Free now, or cancelled on Eventrr: start over with a fresh row (new idempotency key).
        const { error } = await supabase.from("event_registrations").delete().eq("id", row.id);
        if (error) throw new Error(`Failed to reset registration: ${error.message}`);
        row = null;
      }

      if (fee === 0) {
        const { error } = await supabase
          .from("event_registrations")
          .upsert(
            { user_id: user.id, event_slug: slug, status: PaymentStatus.Confirmed, amount_paise: 0, updated_at: new Date().toISOString() },
            { onConflict: "user_id,event_slug" },
          );
        if (error) throw new Error(`Failed to save event registration: ${error.message}`);
        return { success: true, status: PaymentStatus.Confirmed };
      }

      const parsed = PaidBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        reply.status(400);
        return { error: true, message: "Please enter your name and a valid phone number.", details: z.flattenError(parsed.error) };
      }
      const { name, phone } = parsed.data;
      const email = user.email?.trim().toLowerCase();
      if (!email) throw new HttpError(400, "Your account has no email address. Please sign in with email.");

      // Save the row first: its id is the idempotency key, so a retried
      // request returns the same Eventrr booking, never a second one.
      const details = { name, phone, status: PaymentStatus.PendingPayment, updated_at: new Date().toISOString() };
      const saved = row
        ? await supabase.from("event_registrations").update(details).eq("id", row.id).select("*").single()
        : await supabase.from("event_registrations").insert({ user_id: user.id, event_slug: slug, ...details }).select("*").single();
      if (saved.error) throw new Error(`Failed to save event registration: ${saved.error.message}`);
      row = saved.data as EventRow;

      let booking = await eventrr.createBooking(
        eventrrEventId(slug)!,
        {
          quantity: 1,
          purchaser: { name, email, phone: `+${phone}` },
          reference_id: `event:${row.id}`,
          metadata: { kind: "event", user_id: user.id, event_slug: slug },
          ...(FRONT_END_BASE_URL.startsWith("https://") && { callback_url: `${FRONT_END_BASE_URL}/events?registered=${slug}` }),
          link_expires_in_minutes: 120,
        },
        `event-${row.id}`,
      );

      const { error: linkError } = await supabase
        .from("event_registrations")
        .update({ eventrr_booking_id: booking.id, amount_paise: booking.amount })
        .eq("id", row.id);
      if (linkError) throw new Error(`Failed to link booking: ${linkError.message}`);

      if (booking.status === "paid") {
        await applyEventBooking(booking);
        return { success: true, status: PaymentStatus.Confirmed };
      }
      if (!booking.payment_link?.url) booking = await eventrr.checkout(booking.id);
      if (!booking.payment_link?.url) {
        request.log.warn({ booking: booking.id, linkError: booking.payment_link_error }, "Eventrr: no payment link");
        throw new HttpError(502, "Could not create a payment link. Please try again.");
      }
      return { success: true, status: PaymentStatus.PendingPayment, paymentUrl: booking.payment_link.url };
    },
  );
};

const PaidBodySchema = z.object({
  name: z.string().trim().min(2).max(120),
  // Digits with country code (91 added to 10-digit numbers) for Eventrr's ^\+?[0-9]{8,15}$.
  phone: z
    .string()
    .transform((v) => v.replace(/\D/g, ""))
    .transform((v) => (v.length === 10 ? `91${v}` : v))
    .refine((v) => /^\d{8,15}$/.test(v), "Invalid phone number"),
});

export default event;
