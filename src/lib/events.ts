import { supabase } from "./supabase";

/**
 * The user's event registrations as `{ [eventId]: status }`.
 *
 * Reads `event_registrations (user_id, event_id, status)`. Event registration
 * isn't built for Technika '27 yet, so a missing table simply yields `{}`
 * (no delegate discount) and starts working once the table exists.
 */
export async function getRegisteredEvents(userId: string): Promise<Record<string, string>> {
  const { data, error } = await supabase
    .from("event_registrations")
    .select("event_id, status")
    .eq("user_id", userId);

  if (error || !data) return {};
  return Object.fromEntries(data.map((row) => [String(row.event_id), String(row.status)]));
}

/** True when the user holds at least one confirmed event registration. */
export async function hasConfirmedEvent(userId: string): Promise<boolean> {
  const events = await getRegisteredEvents(userId);
  return Object.values(events).some((status) => status === "confirmed");
}
