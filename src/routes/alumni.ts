import { FastifyPluginAsync } from "fastify";
import * as z from "zod";
import { validateAuthToken, AuthUser } from "../lib/auth";
import { alumniBlock, assertAllowed } from "../lib/eligibility";
import { supabase } from "../lib/supabase";
import { FRONT_END_BASE_URL, PaymentStatus } from "../constants";
import { activePaymentUrl, eventrr } from "../lib/eventrr";
import { AlumniRow, applyAlumniBooking } from "../lib/alumni";
import { HttpError } from "../lib/utils";

/**
 * Alumni registration, paid through Eventrr.
 * The price is the `ticket_price` of the Eventrr event EVENTRR_ALUMNI_EVENT_ID.
 * Payment updates arrive via POST /eventrr/webhook and are also re-checked
 * on every status read.
 */
const ALUMNI_EVENT_ID = process.env.EVENTRR_ALUMNI_EVENT_ID || "";

const alumni: FastifyPluginAsync = async (fastify): Promise<void> => {
  fastify.decorateRequest("user", null);

  fastify.addHook("onRequest", async (request, reply) => {
    // Responses hold personal details, payment links and ticket QR codes.
    reply.header("Cache-Control", "no-store");
    const user = await validateAuthToken(request).catch(() => null);
    if (!user) {
      return reply.code(401).send({ error: true, message: "Unauthorized" });
    }
    request.setDecorator("user", user);
  });

  /**
   * Register as alumni and get a payment link.
   * Body: { name, phone, yearOfPassing, size }. The email is always the
   * signed-in account's (Eventrr mails the ticket there); a body `email` is ignored.
   * Returns { status: "pending_payment", bookingId, paymentUrl } or { status: "confirmed" }.
   */
  fastify.post("/alumni/register", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async function (request, reply) {
    const user = request.getDecorator<AuthUser>("user");
    const parsed = AlumniBodySchema.safeParse(request.body);
    if (!parsed.success) {
      reply.status(400);
      return { error: true, message: "Invalid request body", details: z.flattenError(parsed.error) };
    }
    if (!ALUMNI_EVENT_ID) throw new HttpError(503, "Alumni payments are not configured yet.");
    await assertAllowed(alumniBlock, user);

    const { name, phone, yearOfPassing, size } = parsed.data;
    const email = user.email?.trim().toLowerCase();
    if (!email) throw new HttpError(400, "Your account has no email address. Please sign in with email.");
    const details = {
      full_name: name,
      email,
      phone,
      year_of_passing: yearOfPassing,
      merchandise_size: size || null,
      updated_at: new Date().toISOString(),
    };

    let row = await getRegistration(user.id);
    if (row?.payment_status === PaymentStatus.Confirmed) {
      return { status: PaymentStatus.Confirmed, message: "Already registered successfully" };
    }

    // Registered before: paid → done; unpaid → always the same booking.
    if (row?.eventrr_booking_id) {
      const booking = await eventrr.syncBooking(row.eventrr_booking_id);
      const status = await applyAlumniBooking(booking);
      if (status === PaymentStatus.Confirmed) {
        return { status, message: "Already registered successfully" };
      }
      if (status === PaymentStatus.PendingPayment) {
        // A payable booking is never replaced, so a payment on it can't be
        // orphaned. If its link can't be refreshed, the user simply retries.
        const paymentUrl = await activePaymentUrl(booking).catch((err) => {
          request.log.warn({ err, booking: booking.id }, "Eventrr: payment link refresh failed");
          return "";
        });
        if (!paymentUrl) throw new HttpError(502, "Payment link unavailable, try again.");
        await supabase.from("alumni_registrations").update(details).eq("id", row.id);
        return { status, bookingId: booking.id, paymentUrl };
      }
      // Cancelled on Eventrr: it can never be paid, so start over with a fresh
      // row (Eventrr keeps reference_id unique per event, even after a cancel).
      const { error } = await supabase.from("alumni_registrations").delete().eq("id", row.id);
      if (error) throw new Error(`Failed to reset registration: ${error.message}`);
      row = null;
    }

    // The row is saved first so its id gives a stable idempotency key:
    // a retried request returns the same Eventrr booking, never a second one.
    if (row) {
      const { error } = await supabase
        .from("alumni_registrations")
        .update({ ...details, payment_status: PaymentStatus.PendingPayment })
        .eq("id", row.id);
      if (error) throw new Error(`Failed to save registration: ${error.message}`);
    } else {
      const { data, error } = await supabase
        .from("alumni_registrations")
        .insert({ user_id: user.id, ...details, payment_status: PaymentStatus.PendingPayment })
        .select("*")
        .single();
      if (error) throw new Error(`Failed to save registration: ${error.message}`);
      row = data as AlumniRow;
    }

    let booking = await eventrr.createBooking(
      ALUMNI_EVENT_ID,
      {
        quantity: 1,
        purchaser: { name, email, phone: `+${phone}` },
        // Eventrr keeps reference_id unique per event even after a cancel, so
        // use the registration row (new row = new booking); user_id is in metadata.
        reference_id: `alumni:${row.id}`,
        metadata: { kind: "alumni", user_id: user.id, year_of_passing: yearOfPassing, size: size || "" },
        // Eventrr rejects non-https callbacks (e.g. http://localhost in dev).
        ...(FRONT_END_BASE_URL.startsWith("https://") && { callback_url: `${FRONT_END_BASE_URL}/alumni` }),
        link_expires_in_minutes: 120,
      },
      `alumni-${row.id}`,
    );

    // Must be saved, or the webhook/reconcile can't find this booking. On
    // failure a retry gets the same booking back (same idempotency key).
    const { error: linkError } = await supabase
      .from("alumni_registrations")
      .update({ eventrr_booking_id: booking.id })
      .eq("id", row.id);
    if (linkError) throw new Error(`Failed to link booking: ${linkError.message}`);

    if (booking.status === "paid") {
      await applyAlumniBooking(booking);
      return { status: PaymentStatus.Confirmed, message: "Already registered successfully" };
    }
    if (!booking.payment_link?.url) booking = await eventrr.checkout(booking.id);
    if (!booking.payment_link?.url) {
      request.log.warn({ booking: booking.id, linkError: booking.payment_link_error }, "Eventrr: no payment link");
      throw new HttpError(502, "Could not create a payment link. Please try again.");
    }

    return { status: PaymentStatus.PendingPayment, bookingId: booking.id, paymentUrl: booking.payment_link.url };
  });

  /**
   * Manual refresh of an existing booking: syncs the payment with Eventrr
   * (a paid booking is saved as confirmed) and, if still unpaid, issues a
   * fresh payment link. Returns { status, paymentUrl? }.
   */
  fastify.post("/alumni/refresh", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async function (request, reply) {
    const user = request.getDecorator<AuthUser>("user");
    const row = await getRegistration(user.id);
    if (!row?.eventrr_booking_id) {
      reply.status(404);
      return { error: true, message: "No booking yet. Please create a booking." };
    }
    if (row.payment_status === PaymentStatus.Confirmed) return { status: PaymentStatus.Confirmed };

    const booking = await eventrr.syncBooking(row.eventrr_booking_id);
    const status = await applyAlumniBooking(booking);
    if (status !== PaymentStatus.PendingPayment) return { status };

    const refreshed = await eventrr.checkout(booking.id);
    const paymentUrl = refreshed.payment_link?.url;
    if (!paymentUrl) {
      request.log.warn({ booking: booking.id, linkError: refreshed.payment_link_error }, "Eventrr: no payment link");
      throw new HttpError(502, "Payment link unavailable, try again.");
    }
    return { status, bookingId: booking.id, paymentUrl };
  });

  /** Registration status; pending payments are re-checked with Eventrr. */
  fastify.get("/alumni/status", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async function (request, reply) {
    const user = request.getDecorator<AuthUser>("user");
    const row = await getRegistration(user.id);

    if (!row) {
      reply.status(404);
      // `blocked`: why this user can't register (shown instead of the form).
      const blocked = await alumniBlock(user);
      return { status: "unregistered", ...(blocked && { blocked }) };
    }

    let status = row.payment_status;
    let paymentUrl = "";
    if (status !== PaymentStatus.Confirmed && row.eventrr_booking_id) {
      const booking = await eventrr.syncBooking(row.eventrr_booking_id);
      status = await applyAlumniBooking(booking);
      if (status === PaymentStatus.PendingPayment) paymentUrl = await activePaymentUrl(booking).catch(() => "");
    }

    return {
      status,
      details: {
        name: row.full_name,
        email: row.email,
        phone: row.phone,
        yearOfPassing: row.year_of_passing,
        size: row.merchandise_size,
      },
      ...(row.eventrr_booking_id && { bookingId: row.eventrr_booking_id }),
      ...(paymentUrl && { paymentUrl }),
    };
  });

  /** QR value of the paid alumni ticket, for entry scanning. */
  fastify.get("/alumni/qr", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async function (request, reply) {
    const user = request.getDecorator<AuthUser>("user");
    const row = await getRegistration(user.id);

    if (!row) {
      reply.status(404);
      return { error: true, message: "Registration not found" };
    }
    if (row.payment_status !== PaymentStatus.Confirmed || !row.eventrr_booking_id) {
      reply.status(403);
      return { error: true, message: "Payment not confirmed", status: row.payment_status };
    }

    const booking = await eventrr.getBooking(row.eventrr_booking_id);
    const qr = booking.tickets?.[0]?.qr;
    if (!qr) throw new HttpError(502, "Ticket not issued yet. Please try again shortly.");

    return { success: true, qrData: qr, ticketId: booking.tickets![0].id, name: row.full_name };
  });
};

async function getRegistration(userId: string): Promise<AlumniRow | null> {
  const { data, error } = await supabase
    .from("alumni_registrations")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(`Failed to read registration: ${error.message}`);
  return data;
}

// Phone is normalised to digits with country code (91 added to 10-digit numbers)
// to satisfy Eventrr's ^\+?[0-9]{8,15}$.
const AlumniBodySchema = z.object({
  name: z.string().trim().min(2, "Name must be at least 2 characters").max(120),
  email: z.unknown().optional(), // ignored: the account email is used
  phone: z
    .string()
    .transform((v) => v.replace(/\D/g, ""))
    .transform((v) => (v.length === 10 ? `91${v}` : v))
    .refine((v) => /^\d{8,15}$/.test(v), "Invalid phone number"),
  yearOfPassing: z.coerce
    .string()
    .regex(/^\d{4}$/, "Must be a 4-digit year")
    .refine((v) => Number(v) >= 1955 && Number(v) <= new Date().getFullYear(), "Enter a valid year of passing"),
  size: z.string().max(10).optional().nullable(),
});

export default alumni;
