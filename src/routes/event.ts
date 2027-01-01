import { FastifyPluginAsync } from "fastify";
import * as z from "zod";
import { AuthUser, validateAuthToken } from "../lib/auth";
import { assertAllowed, eventStayBlock } from "../lib/eligibility";
import { supabase } from "../lib/supabase";
import { cancelPending } from "../lib/delegate";
import { activePaymentUrl, eventrr } from "../lib/eventrr";
import {
  applyEventBooking,
  BIT_ONLY_SLUGS,
  Entry,
  EVENT_SLUGS,
  EventRow,
  eventrrEventId,
  feesFor,
  freeAccess,
  getEventFees,
  getEventRow,
  getRegisteredEvents,
  savedContact,
  TEAM_SIZES,
  toPhoneDigits,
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
   * `{ access, fees, teamFees, stayFees, teams, events }`: access = "all" (BIT) | "solo" (paid pass) | null;
   * fees = `{ [slug]: rupees }` for this user, 0 = free, unlisted = closed;
   * teamFees = the same for events with a separate team fee;
   * stayFees = solo entry with accommodation, only for users who may book it;
   * teams = `{ [slug]: { min, max, solo? } }`, unlisted = solo only;
   * events = `{ [slug]: status }`. `eligible` is kept for older frontends.
   */
  fastify.get("/event/registration-status", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async function (request) {
    const user = request.getDecorator<AuthUser>("user");
    const [access, events, stayBlocked] = await Promise.all([
      freeAccess(user),
      getRegisteredEvents(user.id),
      eventStayBlock(user),
      getEventFees(),
    ]);
    const { fees, teamFees, stayFees } = await feesFor(access, !stayBlocked);
    return { success: true, eligible: access !== null, access, fees, teamFees, stayFees, teams: TEAM_SIZES, events };
  });

  /**
   * Register for one event. Body: { entry?, name?, phone?, college?, members? }.
   * entry = "solo" | "team" | "stay" (solo with accommodation); members (teams only, without the leader) =
   * [{ name, email, phone, college }]. The leader's details default to their
   * profile. A pending registration may send an empty body to get its payment
   * link again.
   * Returns { status: "confirmed" } or { status: "pending_payment", paymentUrl }.
   */
  fastify.post<{ Params: { slug: string } }>(
    "/event/:slug/register",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async function (request) {
      const user = request.getDecorator<AuthUser>("user");
      const { slug } = request.params;
      if (!EVENT_SLUGS.has(slug)) throw new HttpError(404, "Event not found.");

      let row = await getEventRow(user.id, slug);
      if (row?.status === PaymentStatus.Confirmed) return { success: true, status: PaymentStatus.Confirmed };

      const body = request.body as { entry?: unknown; members?: unknown } | null | undefined;
      const requested = body?.entry;
      const size = TEAM_SIZES[slug];
      // A started ticket with accommodation is resumed as such.
      const stay = requested === "stay" || (requested === undefined && row?.entry === "stay");
      const type: Entry = stay ? "stay" : requested === "team" || (requested === undefined && size && !size.solo) ? "team" : "solo";
      if (type === "team" && !size) throw new HttpError(400, "This is a solo event.");
      if (slug === "competitive-programming" && Array.isArray(body?.members) && body.members.length > 0) {
        throw new HttpError(400, "This is a solo event.");
      }
      if (type === "solo" && size && !size.solo) throw new HttpError(400, "This is a team event. Please refresh the page and add your team.");
      if (stay) {
        if (!eventrrEventId(slug, "stay")) throw new HttpError(400, "This event has no ticket with accommodation.");
        await assertAllowed(eventStayBlock, user);
      }
      const access = await freeAccess(user);
      if (access !== "all" && BIT_ONLY_SLUGS.has(slug)) throw new HttpError(403, "This event is only for BIT Patna students.");
      const { fees, teamFees, stayFees } = await feesFor(access, stay);
      // Which fee applies: most team events have one fee, some a separate team fee.
      // BIT students are free either way.
      const entry: Entry = stay ? "stay" : type === "team" && access !== "all" && eventrrEventId(slug, "team") ? "team" : "solo";
      const fee = { solo: fees, team: teamFees, stay: stayFees }[entry][slug];
      const retiredTeamBooking = !size && row?.entry === "team" && Boolean(row.eventrr_booking_id);
      const registrationClosed = () => new HttpError(403, "Registration for this event is not open for your account yet.");
      if (fee === undefined && !retiredTeamBooking) throw registrationClosed();
      const requiresPayment = fee !== undefined && fee > 0;

      // Checked before an older booking is touched. Not needed to resume one.
      const readDetails = async () => {
        const parsed = DetailsSchema.safeParse(request.body ?? {});
        if (!parsed.success) {
          const [field, index] = parsed.error.issues[0].path;
          throw new HttpError(
            400,
            field === "members" && typeof index === "number"
              ? `Member ${index + 2}: please enter a name, email, phone number and college.`
              : "Please enter your name, a valid phone number and your college.",
          );
        }
        const { entry: _entry, members = [], ...given } = parsed.data;
        const leader = { ...(await savedContact(user)), ...given };
        if ((requiresPayment || type === "team") && !(leader.name && leader.phone)) {
          throw new HttpError(400, "Please enter your name and a valid phone number.");
        }
        if (type === "team" && (members.length + 1 < size.min || members.length + 1 > size.max)) {
          const range = size.min === size.max ? `${size.min}` : `${size.min} to ${size.max}`;
          throw new HttpError(400, `A team needs ${range} members, including you. Please refresh the page and add your team.`);
        }
        return { ...leader, email: user.email?.trim().toLowerCase(), entry: type, members: type === "team" ? members : [] };
      };
      let details = !retiredTeamBooking && (requested !== undefined || !row?.eventrr_booking_id) ? await readDetails() : null;

      // A booking from before (e.g. when the user had no pass yet): keep it if paid.
      if (row?.eventrr_booking_id) {
        const booking = await eventrr.syncBooking(row.eventrr_booking_id);
        const status = await applyEventBooking(booking);
        if (status === PaymentStatus.Confirmed) return { success: true, status };
        // Without an explicit choice, resume whichever entry was started.
        const switched = requested !== undefined && booking.event_id !== eventrrEventId(slug, entry);
        const resume = retiredTeamBooking || (requested === undefined
          ? requiresPayment || (access !== "all" && booking.event_id === eventrrEventId(slug, "team"))
          : requiresPayment && !switched);
        if (status === PaymentStatus.PendingPayment && resume) {
          const paymentUrl = await activePaymentUrl(booking).catch((err) => {
            request.log.warn({ err, booking: booking.id }, "Eventrr: event payment link refresh failed");
            return "";
          });
          if (!paymentUrl) throw new HttpError(502, "Payment link unavailable, try again.");
          if (details) {
            // Same booking, corrected details.
            const { error } = await supabase.from("event_registrations").update(details).eq("id", row.id);
            if (error) throw new Error(`Failed to update registration: ${error.message}`);
          }
          return { success: true, status, paymentUrl };
        }
        if (fee === undefined) throw registrationClosed();
        details ??= await readDetails();
        // Must really be cancelled: while its link works, the user could still pay it,
        // and that payment would belong to no registration.
        if (status === PaymentStatus.PendingPayment) await cancelPending(booking.id, applyEventBooking);
        // Free now, switched between solo and team, or cancelled on Eventrr: start over with a fresh row (new idempotency key).
        const { error } = await supabase.from("event_registrations").delete().eq("id", row.id);
        if (error) throw new Error(`Failed to reset registration: ${error.message}`);
        row = null;
      }

      details ??= await readDetails();

      if (fee === 0) {
        const { error } = await supabase
          .from("event_registrations")
          .upsert(
            { user_id: user.id, event_slug: slug, ...details, status: PaymentStatus.Confirmed, amount_paise: 0, updated_at: new Date().toISOString() },
            { onConflict: "user_id,event_slug" },
          );
        if (error) throw new Error(`Failed to save event registration: ${error.message}`);
        return { success: true, status: PaymentStatus.Confirmed };
      }

      const { name, phone, email } = details;
      if (!name || !phone) throw new HttpError(400, "Please enter your name and a valid phone number.");
      if (!email) throw new HttpError(400, "Your account has no email address. Please sign in with email.");

      // Save the row first: its id is the idempotency key, so a retried
      // request returns the same Eventrr booking, never a second one.
      const pending = { ...details, status: PaymentStatus.PendingPayment, updated_at: new Date().toISOString() };
      const saved = row
        ? await supabase.from("event_registrations").update(pending).eq("id", row.id).select("*").single()
        : await supabase.from("event_registrations").insert({ user_id: user.id, event_slug: slug, ...pending }).select("*").single();
      if (saved.error) throw new Error(`Failed to save event registration: ${saved.error.message}`);
      row = saved.data as EventRow;

      let booking = await eventrr.createBooking(
        eventrrEventId(slug, entry)!,
        {
          quantity: 1,
          purchaser: { name, email, phone: `+${phone}` },
          reference_id: `event:${row.id}`,
          metadata: { kind: "event", user_id: user.id, event_slug: slug, ...(entry !== "solo" && { entry }) },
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

const Name = z.string().trim().min(2).max(120);
const College = z.string().trim().min(2).max(160);
// For Eventrr's ^\+?[0-9]{8,15}$.
const Phone = z
  .string()
  .transform(toPhoneDigits)
  .refine((v) => /^\d{8,15}$/.test(v), "Invalid phone number");

const DetailsSchema = z.object({
  entry: z.enum(["solo", "team", "stay"]).optional(),
  name: Name.optional(),
  phone: Phone.optional(),
  college: College.optional(),
  members: z
    .array(z.object({ name: Name, email: z.string().trim().toLowerCase().max(254).pipe(z.email()), phone: Phone, college: College }))
    .max(50)
    .optional(),
});

export default event;
