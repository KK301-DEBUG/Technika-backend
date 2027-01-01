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
 *     BIT_ONLY_SLUGS are open to them alone.
 *   - Paid alumni or delegate pass: solo events free, the rest paid.
 *   - Everyone else: pays the event's fee through Eventrr.
 * Events are identified by their slug. Keep EVENT_SLUGS, SOLO_SLUGS and
 * BIT_ONLY_SLUGS in sync with `slug` / `entryMode: "Solo"` / `bitOnly` in the frontend's src/lib/events-data.ts.
 */
export const EVENT_SLUGS: ReadonlySet<string> = new Set([
  // Technical
  "hackathon", "competitive-programming", "ampere-assemble", "robo-war",
  "robo-race-dirt-race", "tall-tower", "bridge-the-gap", "startup-sphere", "multisim-maverick",
  "cad-modelling", "brain-brawl", "utility-bot", "prompt-race", "speed-typing",
  // Cultural
  "solo-saga", "exuberance", "raag-unreleased", "fusion-fiesta",
  "ekanki", "matargasthi", "poetry", "kavi-sammelan",
  "youth-parliament", "fashion-insta", "wall-painting", "pencil-sketching", "art-attack",
  // Fun & Arena
  "campus-quest", "speed-cubing", "bgmi-blitz", "legacy-of-valor",
  "battle-for-booyah", "creator-war",
]);

/** Free for paid alumni and delegate passes (`entryMode: "Solo"`; for youth-parliament, its solo entry). */
export const SOLO_SLUGS: ReadonlySet<string> = new Set([
  "competitive-programming", "multisim-maverick", "cad-modelling", "speed-typing", "solo-saga", "raag-unreleased",
  "ekanki", "poetry", "kavi-sammelan", "youth-parliament", "pencil-sketching", "speed-cubing",
]);

/** Closed to everyone else, even with a pass or a fee set (`bitOnly` in the frontend). */
export const BIT_ONLY_SLUGS: ReadonlySet<string> = new Set(["campus-quest"]);

/** Used where no maximum is decided yet. */
const TEAM_LIMIT = 30;

/**
 * Team sizes including the leader (2K25 sizes where the event existed).
 * `solo`: may also be entered alone. Events not listed are solo only.
 * Sent to the frontend by /event/registration-status.
 */
export const TEAM_SIZES: Readonly<Record<string, { min: number; max: number; solo?: true }>> = {
  hackathon: { min: 2, max: 4 },
  "ampere-assemble": { min: 2, max: 3, solo: true },
  "robo-war": { min: 2, max: 5 },
  "robo-race-dirt-race": { min: 2, max: 5 },
  "tall-tower": { min: 2, max: 3 },
  "bridge-the-gap": { min: 2, max: 3 },
  "startup-sphere": { min: 2, max: 4, solo: true },
  "brain-brawl": { min: 2, max: 2, solo: true },
  "utility-bot": { min: 4, max: 4 },
  "prompt-race": { min: 2, max: 3 },
  "campus-quest": { min: 2, max: 4 },
  exuberance: { min: 3, max: 14 },
  "fusion-fiesta": { min: 2, max: 6 },
  matargasthi: { min: 8, max: 10 },
  "youth-parliament": { min: 2, max: TEAM_LIMIT, solo: true }, // size not decided yet
  "fashion-insta": { min: 2, max: 14, solo: true },
  "wall-painting": { min: 2, max: TEAM_LIMIT, solo: true }, // size not decided yet
  "art-attack": { min: 2, max: TEAM_LIMIT, solo: true }, // size not decided yet
  "bgmi-blitz": { min: 2, max: 4 },
  "legacy-of-valor": { min: 2, max: 5 },
  "battle-for-booyah": { min: 4, max: 4 },
  "creator-war": { min: 2, max: 2, solo: true },
};

/**
 * Paid events, from EVENTRR_EVENT_IDS (JSON): { "<slug>": "<Eventrr event id>" }.
 * The fee is the Eventrr event's `ticket_price`; pausing it on Eventrr closes
 * paid registration. Unlisted events have no paid registration.
 * Events with a separate team fee also list "<slug>:team"; the plain slug is
 * then the solo (per participant) fee. "<slug>:stay" is a solo entry with
 * accommodation in one ticket.
 */
function parseConfig(raw: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!raw) return map;
  try {
    for (const [slug, id] of Object.entries(JSON.parse(raw) ?? {})) {
      if (EVENT_SLUGS.has(slug.replace(/:(team|stay)$/, "")) && typeof id === "string" && id) map.set(slug, id);
    }
  } catch {
    console.error("EVENTRR_EVENT_IDS is not valid JSON; paid event registration is closed.");
  }
  return map;
}

const PAID = parseConfig(process.env.EVENTRR_EVENT_IDS);

/** "stay" = solo entry with accommodation. */
export type Entry = "solo" | "team" | "stay";

const feeKey = (slug: string, entry: Entry) => (entry === "solo" ? slug : `${slug}:${entry}`);

export const eventrrEventId = (slug: string, entry: Entry = "solo"): string | undefined => PAID.get(feeKey(slug, entry));

/* ── Fees (each cached 5 min; a failed lookup never closes an event) ── */

const PRICE_TTL_MS = 5 * 60 * 1000;
/** While Eventrr is failing, a known fee is reused this long before asking again. */
const STALE_TTL_MS = 30 * 1000;
/** `fee: null` = paused on Eventrr. */
const feeCache = new Map<string, { fee: number | null; expires: number }>();
let refreshing: Promise<void> | null = null;

async function refreshFee(slug: string, id: string): Promise<void> {
  try {
    const ev = await eventrr.getEvent(id).catch(() => eventrr.getEvent(id)); // one retry
    feeCache.set(slug, { fee: ev.status === "paused" ? null : ev.ticket_price / 100, expires: Date.now() + PRICE_TTL_MS });
  } catch (err) {
    console.error(`Eventrr: fee lookup failed for ${slug}:`, err instanceof Error ? err.message : err);
    // Keep the last known fee. With none, store nothing: the next request asks again.
    const last = feeCache.get(slug);
    if (last) last.expires = Date.now() + STALE_TTL_MS;
  }
}

/** `{ [slug]: fee in rupees }` for paid events that are open. */
export async function getEventFees(): Promise<Record<string, number>> {
  const now = Date.now();
  const due = [...PAID].filter(([slug]) => (feeCache.get(slug)?.expires ?? 0) <= now);
  if (due.length > 0) {
    // Simultaneous visitors share one refresh.
    refreshing ??= Promise.all(due.map(([slug, id]) => refreshFee(slug, id)))
      .then(() => undefined)
      .finally(() => { refreshing = null; });
    // Known fees are served at once and updated in the background.
    if (due.some(([slug]) => !feeCache.has(slug))) await refreshing;
  }
  const fees: Record<string, number> = {};
  for (const [slug, { fee }] of feeCache) if (fee !== null) fees[slug] = fee;
  return fees;
}

export type FreeAccess = "all" | "solo" | null;

/** BIT Patna students: all events free; paid alumni/delegate pass: solo events. */
export async function freeAccess(user: AuthUser): Promise<FreeAccess> {
  if (await isBitUser(user)) return "all";
  const [alumni, delegate] = await Promise.all([hasPaidAlumniPass(user.id), hasPaidDelegatePass(user.id)]);
  return alumni || delegate ? "solo" : null;
}

/**
 * What each event costs this user: 0 = free, n = rupees. Unlisted = can't register.
 * `teamFees` only has events with a separate team fee (none for BIT: all free).
 * `stayFees`: solo entry with accommodation, when `canStay`; never free.
 */
export async function feesFor(
  access: FreeAccess,
  canStay: boolean,
): Promise<Record<"fees" | "teamFees" | "stayFees", Record<string, number>>> {
  const fees: Record<string, number> = {};
  const teamFees: Record<string, number> = {};
  const stayFees: Record<string, number> = {};
  for (const [key, fee] of Object.entries(await getEventFees())) {
    const [slug, entry] = key.split(":");
    if (access !== "all" && BIT_ONLY_SLUGS.has(slug)) continue;
    if (!entry) fees[slug] = fee;
    else if (entry === "stay") {
      if (canStay) stayFees[slug] = fee;
    } else if (access !== "all" && TEAM_SIZES[slug]) teamFees[slug] = fee;
  }
  for (const slug of EVENT_SLUGS) {
    if (access === "all" || (access === "solo" && SOLO_SLUGS.has(slug))) fees[slug] = 0;
  }
  return { fees, teamFees, stayFees };
}

/* ── Registrations ─────────────────────────────────────────────── */

export interface EventRow {
  id: string;
  user_id: string;
  event_slug: string;
  name: string | null;
  phone: string | null;
  entry: Entry | null;
  status: PaymentStatus;
  amount_paise: number;
  eventrr_booking_id: string | null;
}

/** Digits with country code (91 added to 10-digit numbers). */
export const toPhoneDigits = (value: string): string => {
  const digits = value.replace(/\D/g, "");
  return digits.length === 10 ? `91${digits}` : digits;
};

/** Name, phone and college saved at signup. Missing or unusable values are left out. */
export async function savedContact(user: AuthUser): Promise<{ name?: string; phone?: string; college?: string }> {
  const { data, error } = await supabase.from("profiles").select("full_name, phone, college").eq("id", user.id).maybeSingle();
  if (error) console.error("Failed to read profile for event registration:", error.message);
  const meta = user.user_metadata ?? {};
  const name = String(data?.full_name?.trim() || meta.full_name || meta.display_name || meta.name || "").trim();
  const phone = toPhoneDigits(String(data?.phone || meta.phone || ""));
  const college = String(data?.college?.trim() || meta.college || "").trim();
  return {
    ...(college.length >= 2 && college.length <= 160 && { college }),
    ...(name.length >= 2 && name.length <= 120 && { name }),
    ...(/^\d{8,15}$/.test(phone) && { phone }),
  };
}

/** Stores an Eventrr booking's state on its event registration. Idempotent. */
export async function applyEventBooking(booking: Booking): Promise<PaymentStatus> {
  const status = toPaymentStatus(booking);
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
