import type { AuthUser } from "./auth";
import { supabase } from "./supabase";
import { isBitEmail } from "./utils";

function eligibilityInput(user: AuthUser) {
  return {
    registrant_id: user.id,
    verified_bit_student: user.emailConfirmed === true && isBitEmail(user.email),
  };
}

export async function getRegistrationStatus(user: AuthUser): Promise<{
  eligible: boolean;
  events: Record<string, string>;
}> {
  const { data, error } = await supabase.rpc(
    "get_free_event_registration_status",
    eligibilityInput(user),
  );
  if (error) throw error;
  return data;
}

export async function getRegisteredEvents(userId: string): Promise<Record<string, string>> {
  const { data, error } = await supabase
    .from("event_registrations")
    .select("event_id, status")
    .eq("user_id", userId);

  if (error) throw error;
  return Object.fromEntries(data.map(({ event_id, status }) => [event_id, status]));
}

export async function registerForEvent(user: AuthUser, eventId: string): Promise<boolean> {
  const { data, error } = await supabase.rpc("register_free_event", {
    ...eligibilityInput(user),
    published_event_id: eventId,
  });
  if (error) throw error;
  return data === true;
}

/** True when the user holds at least one confirmed event registration. */
export async function hasConfirmedEvent(userId: string): Promise<boolean> {
  const events = await getRegisteredEvents(userId);
  return Object.values(events).some((status) => status === "confirmed");
}
