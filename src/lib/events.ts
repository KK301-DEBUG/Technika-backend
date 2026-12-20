import { supabase } from "./supabase";
import { AuthUser, isBitUser } from "./auth";
import { hasPaidAlumniPass, hasPaidDelegatePass } from "./eligibility";

/**
 * Event registration (Technika '27): free, for BIT Patna students and holders
 * of a paid alumni or delegate pass. Events are identified by their slug.
 *
 * Keep EVENT_SLUGS in sync with `slug` in the frontend's src/lib/events-data.ts.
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

/** BIT Patna student, or a paid alumni or delegate pass. */
export async function isEventEligible(user: AuthUser): Promise<boolean> {
  if (await isBitUser(user)) return true;
  const [alumni, delegate] = await Promise.all([hasPaidAlumniPass(user.id), hasPaidDelegatePass(user.id)]);
  return alumni || delegate;
}

/** The user's registrations as `{ [eventSlug]: status }`. */
export async function getRegisteredEvents(userId: string): Promise<Record<string, string>> {
  const { data, error } = await supabase
    .from("event_registrations")
    .select("event_slug, status")
    .eq("user_id", userId);
  if (error) throw new Error(`Failed to read event registrations: ${error.message}`);
  return Object.fromEntries((data ?? []).map((row) => [String(row.event_slug), String(row.status)]));
}

/** Registers the user (idempotent: registering twice keeps one row). */
export async function registerFreeEvent(userId: string, slug: string): Promise<void> {
  const { error } = await supabase
    .from("event_registrations")
    .upsert({ user_id: userId, event_slug: slug, status: "confirmed" }, { onConflict: "user_id,event_slug" });
  if (error) throw new Error(`Failed to save event registration: ${error.message}`);
}
