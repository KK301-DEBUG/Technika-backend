import { randomUUID } from "node:crypto";
import { FastifyPluginAsync } from "fastify";
import * as z from "zod";
import { validateAuthToken, AuthUser } from "../lib/auth";
import { supabase } from "../lib/supabase";
import { FRONT_END_BASE_URL, PaymentStatus } from "../constants";
import { activePaymentUrl, eventrr } from "../lib/eventrr";
import { toPhoneDigits } from "../lib/events";
import {
  applyMerchBooking, MAX_PIECES, MERCH_SIZES, MERCH_TYPES, mergeItems, MerchOrderRow, sameItems, sizeSummary,
} from "../lib/merch";
import { HttpError } from "../lib/utils";

/**
 * Merchandise orders, paid through Eventrr. The price per piece is the
 * `ticket_price` of the Eventrr event EVENTRR_MERCH_EVENT_ID; prices sent by
 * the browser are never used. Shaped for the frontend's merch-experience.tsx.
 */
const MERCH_EVENT_ID = process.env.EVENTRR_MERCH_EVENT_ID || "";

/** The merch page's own status names. */
const STATUS_LABEL: Record<PaymentStatus, string> = {
  [PaymentStatus.Confirmed]: "PAID",
  [PaymentStatus.PendingPayment]: "PENDING",
  [PaymentStatus.Failed]: "FAILED",
};

/** Unpaid orders re-checked per "My orders" view; older ones have "Check status". */
const LIST_SYNC_LIMIT = 5;

const merch: FastifyPluginAsync = async (fastify): Promise<void> => {
  fastify.decorateRequest("user", null);

  fastify.addHook("onRequest", async (request, reply) => {
    // Responses hold payment links.
    reply.header("Cache-Control", "no-store");
    const user = await validateAuthToken(request).catch(() => null);
    if (!user) {
      return reply.code(401).send({ error: true, message: "Unauthorized" });
    }
    request.setDecorator("user", user);
  });

  /**
   * Place an order and get a payment link.
   * Body: { name, phone, college, item } or { ..., items } for several sizes.
   * Repeating an unpaid order resumes it instead of creating a second one.
   */
  fastify.post("/merch/order", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async function (request, reply) {
    const user = request.getDecorator<AuthUser>("user");
    if (!MERCH_EVENT_ID) throw new HttpError(503, "Merchandise checkout isn't open yet.");
    const parsed = BodySchema.safeParse(request.body);
    if (!parsed.success) {
      reply.status(400);
      // The page shows only `message`, so it has to say what is wrong.
      return { error: true, message: parsed.error.issues[0].message, details: z.flattenError(parsed.error) };
    }
    const email = user.email?.trim().toLowerCase();
    if (!email) throw new HttpError(400, "Your account has no email address. Please sign in with email.");

    const { name, phone, college } = parsed.data;
    const items = mergeItems(parsed.data.items ?? [parsed.data.item!]);
    const quantity = items.reduce((n, i) => n + i.quantity, 0);
    const contact = { full_name: name, email, phone, college };

    // A double click or a retry: continue the same unpaid order.
    const { data: pending, error: pendingError } = await supabase
      .from("merch_orders")
      .select("*")
      .eq("user_id", user.id)
      .eq("payment_status", PaymentStatus.PendingPayment)
      .order("registered_at", { ascending: false });
    if (pendingError) throw new Error(`Failed to read merch orders: ${pendingError.message}`);
    const same = (pending as MerchOrderRow[]).find((o) => sameItems(mergeItems(o.items), items));
    if (same) {
      const booking = await eventrr.syncBooking(same.eventrr_booking_id);
      // Paid or cancelled meanwhile: that order is settled, so this is a new one.
      if ((await applyMerchBooking(booking)) === PaymentStatus.PendingPayment) {
        const paymentUrl = await activePaymentUrl(booking);
        if (!paymentUrl) throw new HttpError(502, "Payment link unavailable, try again.");
        const { error } = await supabase
          .from("merch_orders")
          .update({ ...contact, updated_at: new Date().toISOString() })
          .eq("id", same.id);
        if (error) throw new Error(`Failed to update merch order: ${error.message}`);
        return { success: true, orderId: same.id, status: "PENDING", paymentUrl };
      }
    }

    // Booked first, saved second: if saving fails, the user never gets the
    // payment link, so nobody can pay for an order we don't know about.
    const id = randomUUID();
    const booking = await eventrr.createBooking(
      MERCH_EVENT_ID,
      {
        quantity,
        purchaser: { name, email, phone: `+${phone}` },
        reference_id: `merch:${id}`,
        metadata: {
          kind: "merch",
          user_id: user.id,
          college,
          items: items.map((i) => `${i.type} ${i.size} x${i.quantity}`).join(", "),
        },
        // Eventrr rejects non-https callbacks (e.g. http://localhost in dev).
        ...(FRONT_END_BASE_URL.startsWith("https://") && { callback_url: `${FRONT_END_BASE_URL}/merchandise` }),
        link_expires_in_minutes: 120,
      },
      `merch-${id}`,
    );
    const { error } = await supabase.from("merch_orders").insert({
      id,
      user_id: user.id,
      ...contact,
      items,
      quantity,
      amount_paise: booking.amount,
      payment_status: PaymentStatus.PendingPayment,
      eventrr_booking_id: booking.id,
    });
    if (error) throw new Error(`Failed to save merch order: ${error.message}`);

    const paymentUrl = await activePaymentUrl(booking);
    if (!paymentUrl) {
      request.log.warn({ booking: booking.id, linkError: booking.payment_link_error }, "Eventrr: no payment link");
      throw new HttpError(502, "Could not create a payment link. Please try again.");
    }
    return { success: true, orderId: id, status: "PENDING", paymentUrl };
  });

  /** The user's orders, newest first. */
  fastify.get("/merch/orders", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async function (request) {
    const user = request.getDecorator<AuthUser>("user");
    const { data, error } = await supabase
      .from("merch_orders")
      .select("*")
      .eq("user_id", user.id)
      .order("registered_at", { ascending: false });
    if (error) throw new Error(`Failed to read merch orders: ${error.message}`);

    const rows = data as MerchOrderRow[];
    const toCheck = new Set(
      rows.filter((o) => o.payment_status === PaymentStatus.PendingPayment).slice(0, LIST_SYNC_LIMIT),
    );
    const orders = await Promise.all(
      rows.map(async (row) => {
        if (!toCheck.has(row)) return view(row, row.payment_status);
        // One failing payment check must not hide the other orders.
        return checkOrder(row).catch((err) => {
          request.log.warn({ err, order: row.id }, "Merch order check failed");
          return view(row, row.payment_status);
        });
      }),
    );
    return { success: true, orders };
  });

  /** One order, re-checked with Eventrr while unpaid. */
  fastify.get("/merch/order/:id", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async function (request) {
    const user = request.getDecorator<AuthUser>("user");
    const id = z.guid().safeParse((request.params as { id: string }).id);
    if (!id.success) throw new HttpError(404, "Order not found.");
    const { data, error } = await supabase
      .from("merch_orders")
      .select("*")
      .eq("id", id.data)
      .eq("user_id", user.id) // someone else's order looks like no order
      .maybeSingle();
    if (error) throw new Error(`Failed to read merch order: ${error.message}`);
    if (!data) throw new HttpError(404, "Order not found.");

    const order = await checkOrder(data as MerchOrderRow);
    return { success: true, orderId: order.id, status: order.paymentStatus, ...order };
  });
};

/** Syncs an unpaid order with Eventrr and adds a working payment link. */
async function checkOrder(row: MerchOrderRow) {
  if (row.payment_status !== PaymentStatus.PendingPayment) return view(row, row.payment_status);
  const booking = await eventrr.syncBooking(row.eventrr_booking_id);
  const status = await applyMerchBooking(booking);
  return view(row, status, await activePaymentUrl(booking).catch(() => ""));
}

/** `item` sums up the whole order (the page shows one line per order); `items` has each size. */
const view = (row: MerchOrderRow, status: PaymentStatus, paymentUrl = "") => ({
  id: row.id,
  paymentStatus: STATUS_LABEL[status],
  paymentUrl,
  amount: row.amount_paise / 100,
  item: { type: row.items[0].type, size: sizeSummary(row.items), quantity: row.quantity },
  items: row.items,
});

const ItemSchema = z.object({
  type: z.enum(MERCH_TYPES, "This item is not on sale."),
  size: z.enum(MERCH_SIZES, "Please choose a valid size."),
  quantity: z.number("Invalid quantity.").int("Invalid quantity.").min(1, "Invalid quantity.").max(MAX_PIECES, `You can order up to ${MAX_PIECES} pieces at a time.`),
});

const BodySchema = z
  .object({
    name: z.string("Please add your name to your profile.").trim().min(1, "Please add your name to your profile.").max(120, "Your name is too long."),
    // The page sends 0000000000 when the profile has no phone number.
    phone: z
      .string("Please add your phone number to your profile.")
      .transform(toPhoneDigits)
      .refine((v) => /^\d{8,15}$/.test(v) && !/^(91)?0+$/.test(v), "Please add a valid phone number to your profile."),
    college: z.string("Please add your college to your profile.").trim().min(1, "Please add your college to your profile.").max(160, "Your college name is too long."),
    item: ItemSchema.optional(),
    items: z.array(ItemSchema).min(1, "Your cart is empty.").max(MERCH_SIZES.length * 2, "Too many items.").optional(),
  })
  .refine((b) => b.items || b.item, "Your cart is empty.")
  .refine(
    (b) => (b.items ?? []).reduce((n, i) => n + i.quantity, 0) <= MAX_PIECES,
    `You can order up to ${MAX_PIECES} pieces at a time.`,
  );

export default merch;
