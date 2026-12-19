import { FastifyPluginAsync } from "fastify";
import * as z from "zod";
import { AuthUser, isBitUser, validateAuthToken } from "../lib/auth";
import { supabase } from "../lib/supabase";
import { activePaymentUrl, eventrr } from "../lib/eventrr";
import { applyEventBooking, eventConfig, EventRow, getOpenEvents, getRegisteredEvents } from "../lib/events";
import { FRONT_END_BASE_URL, PaymentStatus } from "../constants";
import { HttpError } from "../lib/utils";

/**
 * Event registration. Open events and their Eventrr events come from
 * EVENTRR_EVENT_IDS (see lib/events.ts). Free events and BIT Patna students
 * are confirmed at once; everyone else pays through Eventrr, like alumni.
 */
const event: FastifyPluginAsync = async (fastify): Promise<void> => {
  /** Public: `{ events: { [eventId]: { price } } }` — unlisted = closed. */
  fastify.get("/event/open", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async function (_request, reply) {
    reply.header("Cache-Control", "public, max-age=60");
    return { success: true, events: await getOpenEvents() };
  });

  fastify.register(async (authed) => {
    authed.decorateRequest("user", null);
    authed.addHook("onRequest", async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const user = await validateAuthToken(request).catch(() => null);
      if (!user) {
        return reply.code(401).send({ error: true, message: "Unauthorized" });
      }
      request.setDecorator("user", user);
    });

    /** `{ events: { [eventId]: status } }` — also used by the delegate portal. */
    authed.get("/event/registered", async function (request) {
      const user = request.getDecorator<AuthUser>("user");
      return { success: true, events: await getRegisteredEvents(user.id) };
    });

    /**
     * Register for an event. Body: { eventId, name, phone, college, teamName?, members? }.
     * Returns { status: "confirmed" } or { status: "pending_payment", bookingId, paymentUrl }.
     * Calling it again resumes the same booking (fresh link if expired).
     */
    authed.post("/event/register", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async function (request, reply) {
      const user = request.getDecorator<AuthUser>("user");
      const parsed = RegisterSchema.safeParse(request.body);
      if (!parsed.success) {
        reply.status(400);
        return { error: true, message: "Invalid request body", details: z.flattenError(parsed.error) };
      }
      const { eventId, name, phone, college, teamName, members } = parsed.data;
      const cfg = eventConfig(eventId);
      if (!cfg) throw new HttpError(404, "Registrations for this event are not open.");

      const email = user.email?.trim().toLowerCase();
      if (!email) throw new HttpError(400, "Your account has no email address. Please sign in with email.");

      const details = {
        name,
        email,
        phone,
        college,
        team_name: teamName || null,
        members,
        updated_at: new Date().toISOString(),
      };

      let row = await getRow(user.id, eventId);
      if (row?.status === PaymentStatus.Confirmed) {
        return { status: PaymentStatus.Confirmed, message: "Already registered" };
      }

      // Free event or BIT Patna student: confirmed without payment.
      if ("free" in cfg || (await isBitUser(user))) {
        if (row?.eventrr_booking_id) {
          // A payment may have landed meanwhile: keep it if so.
          const booking = await eventrr.syncBooking(row.eventrr_booking_id);
          if ((await applyEventBooking(booking)) === PaymentStatus.Confirmed) {
            return { status: PaymentStatus.Confirmed, message: "Already registered" };
          }
          if (booking.status === "pending") await eventrr.cancelBooking(booking.id).catch(() => undefined);
        }
        const confirmed = { ...details, status: PaymentStatus.Confirmed, amount_paise: 0, eventrr_booking_id: null };
        const { error } = row
          ? await supabase.from("event_registrations").update(confirmed).eq("id", row.id)
          : await supabase.from("event_registrations").insert({ user_id: user.id, event_id: eventId, ...confirmed });
        if (error) throw new Error(`Failed to save registration: ${error.message}`);
        return { status: PaymentStatus.Confirmed, message: "Registered successfully" };
      }

      // Registered before: paid → done; unpaid → always the same booking.
      if (row?.eventrr_booking_id) {
        const booking = await eventrr.syncBooking(row.eventrr_booking_id);
        const status = await applyEventBooking(booking);
        if (status === PaymentStatus.Confirmed) return { status, message: "Already registered" };
        if (status === PaymentStatus.PendingPayment) {
          const paymentUrl = await activePaymentUrl(booking).catch((err) => {
            request.log.warn({ err, booking: booking.id }, "Eventrr: payment link refresh failed");
            return "";
          });
          if (!paymentUrl) throw new HttpError(502, "Payment link unavailable, try again.");
          await supabase.from("event_registrations").update(details).eq("id", row.id);
          return { status, bookingId: booking.id, paymentUrl };
        }
        // Cancelled on Eventrr: start over with a fresh row (reference_id stays unique).
        const { error } = await supabase.from("event_registrations").delete().eq("id", row.id);
        if (error) throw new Error(`Failed to reset registration: ${error.message}`);
        row = null;
      }

      // Save the row first: its id is the idempotency key, so a retried
      // request returns the same Eventrr booking, never a second one.
      if (row) {
        const { error } = await supabase
          .from("event_registrations")
          .update({ ...details, status: PaymentStatus.PendingPayment })
          .eq("id", row.id);
        if (error) throw new Error(`Failed to save registration: ${error.message}`);
      } else {
        const { data, error } = await supabase
          .from("event_registrations")
          .insert({ user_id: user.id, event_id: eventId, ...details, status: PaymentStatus.PendingPayment })
          .select("*")
          .single();
        if (error) throw new Error(`Failed to save registration: ${error.message}`);
        row = data as EventRow;
      }

      let booking = await eventrr.createBooking(
        cfg.eventrrId,
        {
          quantity: 1,
          purchaser: { name, email, phone: `+${phone}` },
          reference_id: `event:${row.id}`,
          metadata: {
            kind: "event",
            user_id: user.id,
            event_id: String(eventId),
            college: college.slice(0, 500),
            team_name: (teamName || "").slice(0, 500),
            members: members.join(", ").slice(0, 500),
          },
          ...(FRONT_END_BASE_URL.startsWith("https://") && { callback_url: `${FRONT_END_BASE_URL}/events?registered=${eventId}` }),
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
        return { status: PaymentStatus.Confirmed, message: "Already registered" };
      }
      if (!booking.payment_link?.url) booking = await eventrr.checkout(booking.id);
      if (!booking.payment_link?.url) {
        request.log.warn({ booking: booking.id, linkError: booking.payment_link_error }, "Eventrr: no payment link");
        throw new HttpError(502, "Could not create a payment link. Please try again.");
      }
      return { status: PaymentStatus.PendingPayment, bookingId: booking.id, paymentUrl: booking.payment_link.url };
    });

    /** One registration; pending payments are re-checked with Eventrr. 404 = unregistered. */
    authed.get<{ Params: { eventId: string } }>(
      "/event/status/:eventId",
      { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
      async function (request, reply) {
        const user = request.getDecorator<AuthUser>("user");
        const eventId = Number(request.params.eventId);
        if (!Number.isInteger(eventId) || eventId <= 0) {
          reply.status(400);
          return { error: true, message: "Invalid event id" };
        }
        const row = await getRow(user.id, eventId);
        if (!row) {
          reply.status(404);
          return { status: "unregistered" };
        }

        let status = row.status;
        let paymentUrl = "";
        if (status !== PaymentStatus.Confirmed && row.eventrr_booking_id) {
          const booking = await eventrr.syncBooking(row.eventrr_booking_id);
          status = await applyEventBooking(booking);
          if (status === PaymentStatus.PendingPayment) paymentUrl = await activePaymentUrl(booking).catch(() => "");
        }

        return {
          status,
          details: { name: row.name, phone: row.phone, college: row.college, teamName: row.team_name, members: row.members },
          ...(paymentUrl && { paymentUrl }),
        };
      },
    );
  });
};

async function getRow(userId: string, eventId: number): Promise<EventRow | null> {
  const { data, error } = await supabase
    .from("event_registrations")
    .select("*")
    .eq("user_id", userId)
    .eq("event_id", eventId)
    .maybeSingle();
  if (error) throw new Error(`Failed to read registration: ${error.message}`);
  return data;
}

const text = (min: number, max: number) => z.string().trim().min(min).max(max);

const RegisterSchema = z.object({
  eventId: z.coerce.number().int().positive(),
  name: text(2, 120),
  // Digits with country code (91 added to 10-digit numbers) for Eventrr's ^\+?[0-9]{8,15}$.
  phone: z
    .string()
    .transform((v) => v.replace(/\D/g, ""))
    .transform((v) => (v.length === 10 ? `91${v}` : v))
    .refine((v) => /^\d{8,15}$/.test(v), "Invalid phone number"),
  college: text(2, 120),
  teamName: text(0, 80).optional().nullable(),
  members: z.array(text(2, 120)).max(15).default([]),
});

export default event;
