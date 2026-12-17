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

export type BookingStatus = "pending" | "paid" | "cancelled";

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

export interface CreateBookingInput {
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
    throw new HttpError(resp.status === 404 ? 404 : 502, err.message || `Payment service error (${resp.status})`, {
      code: err.code,
      request_id: err.request_id,
    });
  }
  return data as T;
}

export const eventrr = {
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

/** A usable payment link for a pending booking, refreshing it if expired. */
export async function activePaymentUrl(booking: Booking): Promise<string> {
  if (booking.status !== "pending") return "";
  if (booking.payment_link?.status === "created" && new Date(booking.payment_link.expires_at).getTime() > Date.now() + 60_000) {
    return booking.payment_link.url;
  }
  const refreshed = await eventrr.checkout(booking.id);
  return refreshed.payment_link?.url ?? "";
}

/**
 * Verifies an Eventrr webhook: HMAC-SHA256 over `${timestamp}.${rawBody}`
 * with the workspace secret, `x-webhook-signature: v1=<hex>`, 5 min skew.
 */
export function verifyWebhook(rawBody: Buffer, timestampHeader: unknown, signatureHeader: unknown): boolean {
  if (!WEBHOOK_SECRET) return false;
  const timestamp = typeof timestampHeader === "string" ? timestampHeader : "";
  const signature = /^v1=([0-9a-f]{64})$/.exec(typeof signatureHeader === "string" ? signatureHeader : "")?.[1];
  if (!/^\d+$/.test(timestamp) || !signature) return false;

  const seconds = Number(timestamp);
  if (!Number.isSafeInteger(seconds) || Math.abs(Date.now() / 1000 - seconds) > 300) return false;

  const expected = createHmac("sha256", WEBHOOK_SECRET).update(`${timestamp}.`).update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(signature, "hex"));
}
