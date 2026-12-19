import { supabase } from "./supabase";
import { Booking, eventrr } from "./eventrr";
import { toPaymentStatus } from "./alumni";
import { reconcilePending } from "./reconcile";
import { PaymentStatus } from "../constants";

/**
 * Which festival events are open, from EVENTRR_EVENT_IDS (JSON):
 *   { "<frontend event id>": "<Eventrr event id>" | "free" }
 * Ids are `id` in the frontend's src/lib/events-data.ts. The price of a paid
 * event is its Eventrr `ticket_price`. Unlisted events are closed.
 */
export type EventConfig = { eventrrId: string } | { free: true };

function parseConfig(raw: string | undefined): Map<number, EventConfig> {
  const map = new Map<number, EventConfig>();
  if (!raw) return map;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error("EVENTRR_EVENT_IDS is not valid JSON; event registrations are closed.");
    return map;
  }
  for (const [key, value] of Object.entries(parsed ?? {})) {
    const id = Number(key);
    if (!Number.isInteger(id) || id <= 0 || typeof value !== "string" || !value) continue;
    map.set(id, value === "free" ? { free: true } : { eventrrId: value });
  }
  return map;
}

const CONFIG = parseConfig(process.env.EVENTRR_EVENT_IDS);

export const eventConfig = (eventId: number): EventConfig | undefined => CONFIG.get(eventId);

/* ── Open events + prices (cached; Eventrr is only asked every 5 min) ── */

/** price in rupees; 0 = free; null = unknown right now (shown at checkout). */
export type OpenEvents = Record<string, { price: number | null }>;

const PRICE_TTL_MS = 5 * 60 * 1000;
let cache: { at: number; value: OpenEvents } | null = null;

export async function getOpenEvents(): Promise<OpenEvents> {
  if (cache && Date.now() - cache.at < PRICE_TTL_MS) return cache.value;

  const entries = await Promise.all(
    [...CONFIG].map(async ([id, cfg]): Promise<[string, { price: number | null }] | null> => {
      if ("free" in cfg) return [String(id), { price: 0 }];
      try {
        const ev = await eventrr.getEvent(cfg.eventrrId);
        if (ev.status === "paused") return null; // paused on Eventrr = closed
        return [String(id), { price: ev.ticket_price / 100 }];
      } catch {
        // Eventrr hiccup: keep the event open with the last known price.
        return [String(id), cache?.value[String(id)] ?? { price: null }];
      }
    }),
  );
  const value = Object.fromEntries(entries.filter((e) => e !== null));
  cache = { at: Date.now(), value };
  return value;
}

/* ── Registrations ─────────────────────────────────────────────── */

export interface EventRow {
  id: string;
  user_id: string;
  event_id: number;
  name: string;
  email: string;
  phone: string;
  college: string;
  team_name: string | null;
  members: string[];
  status: PaymentStatus;
  amount_paise: number;
  eventrr_booking_id: string | null;
}

/** Stores an Eventrr booking's state on its event registration. Idempotent. */
export async function applyEventBooking(booking: Booking): Promise<PaymentStatus> {
  const status = toPaymentStatus(booking.status);
  if (status === PaymentStatus.PendingPayment) return status; // nothing changed
  const { error } = await supabase
    .from("event_registrations")
    .update({ status, updated_at: new Date().toISOString() })
    .eq("eventrr_booking_id", booking.id)
    .neq("status", PaymentStatus.Confirmed); // never downgrade a paid registration
  if (error) throw new Error(`Failed to update event payment: ${error.message}`);
  return status;
}

/** No-op while no event is open (migration 008 may not even be applied yet). */
export const reconcilePendingEvents = async (sync: (id: string) => Promise<Booking>) =>
  CONFIG.size === 0
    ? { changed: 0, failed: [] }
    : reconcilePending("event_registrations", "status", applyEventBooking, sync);

/** The user's event registrations as `{ [eventId]: status }`. */
export async function getRegisteredEvents(userId: string): Promise<Record<string, string>> {
  const { data, error } = await supabase
    .from("event_registrations")
    .select("event_id, status")
    .eq("user_id", userId);

  if (error || !data) return {};
  return Object.fromEntries(data.map((row) => [String(row.event_id), String(row.status)]));
}
