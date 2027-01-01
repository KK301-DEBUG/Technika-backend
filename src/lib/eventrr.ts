import { createHmac, timingSafeEqual } from "node:crypto";
import { HttpError } from "./utils";

/**
 * Eventrr API client (ticketing + PhonePe payment links).
 * Docs: https://eventrr-api-staging.onrender.com/docs/api/
 *
 * Amounts are in paise. Auth is a workspace API key; the key's mode (test /
 * live) decides whether bookings are real.
 */

const API_URL = (process.env.EVENTRR_API_URL || "https://eventrr-api-staging.onrender.com").replace(/\/+$/, "");
const API_KEY = process.env.EVENTRR_API_KEY || "";
const WEBHOOK_SECRET = process.env.EVENTRR_WEBHOOK_SECRET || "";

/** "failed" = the payment link expired unpaid (see isClosed). */
export type BookingStatus = "pending" | "paid" | "cancelled" | "failed";

export interface Booking {
  id: string;
  event_id: string;
  livemode: boolean;
  status: BookingStatus;
  amount: number;
  quantity: number;
  reference_id: string | null;
  metadata: Record<string, string>;
  payment_link: { url: string; status: "created" | "paid" | "expired" | "cancelled"; expires_at: string } | null;
  paid_at: string | null;
  tickets?: { id: string; qr: string }[];
  payment_link_error?: { code: string; message: string };
}

export interface EventrrEvent {
  id: string;
  name: string;
  /** Paise. */
  ticket_price: number;
  status: "active" | "paused";
}

export interface CreateBookingInput {
  /** "complimentary" bookings issue their ticket at once, without a payment. */
  booking_type?: "online" | "complimentary";
  /** Total in paise, when it isn't ticket_price × quantity. */
  amount?: number;
  /** Mail the ticket to the purchaser. */
  send_email?: boolean;
  quantity?: number;
  purchaser: { name: string; email: string; phone: string };
  reference_id?: string;
  metadata?: Record<string, string>;
  callback_url?: string;
  link_expires_in_minutes?: number;
}

export interface WebhookEvent {
  id: string;
  type: "booking.paid" | "payment.failed" | "payment_link.expired" | "payment.refund_required" | string;
  livemode: boolean;
  created_at: string;
  workspace_id: string;
  data: { event?: { id: string; name: string }; booking?: Booking; payment?: unknown };
}

async function call<T>(method: string, path: string, body?: unknown, idempotencyKey?: string): Promise<T> {
  if (!API_KEY) throw new HttpError(503, "Payments are not configured yet.");

  let resp: Response;
  try {
    resp = await fetch(`${API_URL}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        Accept: "application/json",
        ...(body !== undefined && { "Content-Type": "application/json" }),
        ...(idempotencyKey && { "Idempotency-Key": idempotencyKey }),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new HttpError(502, "The payment service is unreachable. Please try again.");
  }

  const data: any = await resp.json().catch(() => null);
  if (!resp.ok) {
    const err = data?.error ?? {};
    // 4xx from Eventrr on our own request is still our upstream failing → 502.
    // Eventrr's own message is kept for logs only, never sent to the user.
    const status = resp.status === 404 ? 404 : 502;
    throw Object.assign(
      new HttpError(status, status === 404 ? "Booking not found." : "The payment service failed. Please try again.", {
        code: err.code,
        request_id: err.request_id,
      }),
      { upstreamStatus: resp.status, upstreamMessage: err.message },
    );
  }
  return data as T;
}

export const eventrr = {
  getEvent: (id: string) => call<EventrrEvent>("GET", `/v1/events/${encodeURIComponent(id)}`),

  /** `idempotencyKey` must be stable per logical booking (8–255 chars). */
  createBooking: (eventId: string, input: CreateBookingInput, idempotencyKey: string) =>
    call<Booking>("POST", `/v1/events/${encodeURIComponent(eventId)}/bookings`, input, idempotencyKey),

  getBooking: (id: string) => call<Booking>("GET", `/v1/bookings/${encodeURIComponent(id)}`),

  /** Re-checks the payment with PhonePe and returns the updated booking. */
  syncBooking: (id: string) => call<Booking>("POST", `/v1/bookings/${encodeURIComponent(id)}/sync`),

  /** Creates or refreshes the payment link of a pending booking. */
  checkout: (id: string) => call<Booking>("POST", `/v1/bookings/${encodeURIComponent(id)}/checkout`),

  cancelBooking: (id: string) => call<Booking>("POST", `/v1/bookings/${encodeURIComponent(id)}/cancel`),
};

const liveLink = ({ payment_link: link }: Booking): string =>
  link?.status === "created" && new Date(link.expires_at).getTime() > Date.now() + 60_000 ? link.url : "";

/**
 * Can't be paid any more: the user needs a new booking. A failed booking whose
 * link still works stays open, so it is never replaced while payable.
 */
export const isClosed = (booking: Booking): boolean =>
  booking.status === "cancelled" || (booking.status === "failed" && !liveLink(booking));

/** A usable payment link for an unpaid booking, refreshing it if expired. */
export async function activePaymentUrl(booking: Booking): Promise<string> {
  if (booking.status === "paid" || isClosed(booking)) return "";
  const url = liveLink(booking);
  if (url) return url;
  const refreshed = await eventrr.checkout(booking.id);
  return refreshed.payment_link?.url ?? "";
}

/**
 * Verifies an Eventrr webhook: HMAC-SHA256 over `${timestamp}.${rawBody}`
 * with the workspace secret, `x-webhook-signature: v1=<hex>`, 5 min skew.
 * Returns null when valid, otherwise why it was rejected (safe to log).
 */
export function webhookRejection(rawBody: Buffer, timestampHeader: unknown, signatureHeader: unknown): string | null {
  if (!WEBHOOK_SECRET) return "EVENTRR_WEBHOOK_SECRET is not set";
  const timestamp = typeof timestampHeader === "string" ? timestampHeader : "";
  const header = typeof signatureHeader === "string" ? signatureHeader : "";
  if (!timestamp) return "missing x-webhook-timestamp header";
  if (!header) return "missing x-webhook-signature header";
  if (!/^\d+$/.test(timestamp)) return `bad timestamp format (${timestamp.slice(0, 20)})`;
  const signature = /^v1=([0-9a-f]{64})$/.exec(header)?.[1];
  if (!signature) return `bad signature format (starts with "${header.slice(0, 4)}", length ${header.length})`;

  const skew = Math.round(Date.now() / 1000 - Number(timestamp));
  if (!Number.isSafeInteger(skew) || Math.abs(skew) > 300) return `timestamp too old/new (${skew}s off)`;

  const expected = createHmac("sha256", WEBHOOK_SECRET).update(`${timestamp}.`).update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(signature, "hex")) ? null : "signature mismatch (wrong secret?)";
}
