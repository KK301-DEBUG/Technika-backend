import { supabase } from "./supabase";
import { AuthUser, isBitUser } from "./auth";
import { hasPaidAlumniPass, hasPaidDelegatePass } from "./eligibility";
import { Booking, eventrr } from "./eventrr";
import { toPaymentStatus } from "./alumni";
import { reconcilePending } from "./reconcile";
import { PaymentStatus } from "../constants";

/**
 * Event registration (Technika '27), as in 2K25:
 *   - BIT Patna students (verified BIT email or `profiles.is_bit`): every event free.
 *   - Paid alumni or delegate pass: solo events free, the rest paid.
 *   - Everyone else: pays the event's fee through Eventrr.
 * Events are identified by their slug. Keep EVENT_SLUGS and SOLO_SLUGS in
 * sync with `slug` / `entryMode: "Solo"` in the frontend's src/lib/events-data.ts.
 */
export const EVENT_SLUGS: ReadonlySet<string> = new Set([
  // Technical
  "hackathon", "competitive-programming", "ampere-assemble", "robo-war", "robo-soccer",
  "robo-race-dirt-race", "tall-tower", "bridge-the-gap", "startup-sphere", "multisim-maverick",
  "cad-modelling", "brain-brawl", "utility-bot", "prompt-race", "campus-quest", "speed-typing",
  // Cultural
  "solo-saga", "exuberance", "synced-showdown", "raag-unreleased", "fusion-fiesta",
  "musical-marvel", "ekanki", "matargasthi", "hulchul", "poetry", "kavi-sammelan",
  "youth-parliament", "fashion-insta", "storytelling",
  // Fun & Arena
  "speed-cubing", "paint-ball", "e-gaming", "bgmi-blitz", "legacy-of-valor",
  "battle-for-booyah", "escape-room", "creator-war",
]);

/** `entryMode: "Solo"` events: free for paid alumni and delegate passes. */
export const SOLO_SLUGS: ReadonlySet<string> = new Set([
  "multisim-maverick", "cad-modelling", "speed-typing", "solo-saga", "raag-unreleased",
  "musical-marvel", "ekanki", "poetry", "kavi-sammelan", "youth-parliament", "storytelling",
  "speed-cubing",
]);

/**
 * Paid events, from EVENTRR_EVENT_IDS (JSON): { "<slug>": "<Eventrr event id>" }.
 * The fee is the Eventrr event's `ticket_price`; pausing it on Eventrr closes
 * paid registration. Unlisted events have no paid registration.
 */
function parseConfig(raw: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!raw) return map;
  try {
    for (const [slug, id] of Object.entries(JSON.parse(raw) ?? {})) {
      if (EVENT_SLUGS.has(slug) && typeof id === "string" && id) map.set(slug, id);
    }
  } catch {
    console.error("EVENTRR_EVENT_IDS is not valid JSON; paid event registration is closed.");
  }
  return map;
}

const PAID = parseConfig(process.env.EVENTRR_EVENT_IDS);

export const eventrrEventId = (slug: string): string | undefined => PAID.get(slug);

/* ── Fees (cached; Eventrr is only asked every 5 min) ──────────── */

const PRICE_TTL_MS = 5 * 60 * 1000;
let cache: { at: number; value: Record<string, number> } | null = null;

/** `{ [slug]: fee in rupees }` for paid events that are open. */
export async function getEventFees(): Promise<Record<string, number>> {
  if (cache && Date.now() - cache.at < PRICE_TTL_MS) return cache.value;
  const entries = await Promise.all(
    [...PAID].map(async ([slug, id]): Promise<[string, number] | null> => {
      try {
        const ev = await eventrr.getEvent(id);
        return ev.status === "paused" ? null : [slug, ev.ticket_price / 100];
      } catch {
        // Eventrr hiccup: keep the last known fee.
        const last = cache?.value[slug];
        return last === undefined ? null : [slug, last];
      }
    }),
  );
  const value = Object.fromEntries(entries.filter((e) => e !== null));
  cache = { at: Date.now(), value };
  return value;
}

export type FreeAccess = "all" | "solo" | null;

/** BIT Patna students: all events free; paid alumni/delegate pass: solo events. */
export async function freeAccess(user: AuthUser): Promise<FreeAccess> {
  if (await isBitUser(user)) return "all";
  const [alumni, delegate] = await Promise.all([hasPaidAlumniPass(user.id), hasPaidDelegatePass(user.id)]);
  return alumni || delegate ? "solo" : null;
}

/** What each event costs this user: 0 = free, n = rupees. Unlisted = can't register. */
export async function feesFor(access: FreeAccess): Promise<Record<string, number>> {
  const fees: Record<string, number> = { ...(await getEventFees()) };
  for (const slug of EVENT_SLUGS) {
    if (access === "all" || (access === "solo" && SOLO_SLUGS.has(slug))) fees[slug] = 0;
  }
  return fees;
}

/* ── Registrations ─────────────────────────────────────────────── */

export interface EventRow {
  id: string;
  user_id: string;
  event_slug: string;
  name: string | null;
  phone: string | null;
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

/** No-op while no event is paid. */
export const reconcilePendingEvents = async (sync: (id: string) => Promise<Booking>) =>
  PAID.size === 0
    ? { changed: 0, failed: [] }
    : reconcilePending("event_registrations", "status", applyEventBooking, sync);

export async function getEventRow(userId: string, slug: string): Promise<EventRow | null> {
  const { data, error } = await supabase
    .from("event_registrations")
    .select("*")
    .eq("user_id", userId)
    .eq("event_slug", slug)
    .maybeSingle();
  if (error) throw new Error(`Failed to read event registration: ${error.message}`);
  return data;
}

/** The user's registrations as `{ [eventSlug]: status }`. */
export async function getRegisteredEvents(userId: string): Promise<Record<string, string>> {
  const { data, error } = await supabase
    .from("event_registrations")
    .select("event_slug, status, eventrr_booking_id")
    .eq("user_id", userId);
  if (error) throw new Error(`Failed to read event registrations: ${error.message}`);
  const rows = (data ?? []) as Pick<EventRow, "event_slug" | "status" | "eventrr_booking_id">[];
  // Just back from paying: re-check pending payments so they show as registered.
  await Promise.all(
    rows.map(async (row) => {
      if (row.status !== PaymentStatus.PendingPayment || !row.eventrr_booking_id) return;
      row.status = await eventrr
        .syncBooking(row.eventrr_booking_id)
        .then(applyEventBooking)
        .catch(() => row.status);
    }),
  );
  return Object.fromEntries(rows.map((row) => [row.event_slug, row.status]));
}
