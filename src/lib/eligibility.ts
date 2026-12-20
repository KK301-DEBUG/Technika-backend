import { supabase } from "./supabase";
import { AuthUser, isBitUser } from "./auth";
import { HttpError } from "./utils";

/**
 * Who may buy which pass (same rules as Technika 2K25):
 *  - BIT Patna students: no delegate pass, accommodation or alumni pass
 *    (their festival pass is issued offline by the college);
 *  - paid alumni: no delegate pass or accommodation;
 *  - paid delegates: no alumni pass.
 * Each check returns the reason shown to the user, or null when allowed.
 */

export async function hasPaidAlumniPass(userId: string): Promise<boolean> {
  const { data } = await supabase
    .from("alumni_registrations")
    .select("payment_status")
    .eq("user_id", userId)
    .maybeSingle();
  return data?.payment_status === "confirmed";
}

export async function hasPaidDelegatePass(userId: string): Promise<boolean> {
  const { data } = await supabase
    .from("delegate_registrations")
    .select("payment_status")
    .eq("user_id", userId)
    .maybeSingle();
  return data?.payment_status === "confirmed";
}

export async function delegateBlock(user: AuthUser): Promise<string | null> {
  if (await isBitUser(user)) return "BIT Patna students receive their festival pass offline from the college.";
  if (await hasPaidAlumniPass(user.id)) return "Your alumni pass already includes festival access, so a delegate pass isn't needed.";
  return null;
}

export async function accommodationBlock(user: AuthUser): Promise<string | null> {
  if (await isBitUser(user)) return "Accommodation is not available for BIT Patna students.";
  if (await hasPaidAlumniPass(user.id)) return "Accommodation is not available with an alumni pass.";
  return null;
}

export async function alumniBlock(user: AuthUser): Promise<string | null> {
  if (await isBitUser(user)) return "The alumni pass is not available for current BIT Patna students.";
  if (await hasPaidDelegatePass(user.id)) return "You already hold a delegate pass, so an alumni pass isn't needed.";
  return null;
}

/** Throws 403 with the reason when `check` blocks the user. */
export async function assertAllowed(check: (user: AuthUser) => Promise<string | null>, user: AuthUser) {
  const reason = await check(user);
  if (reason) throw new HttpError(403, reason);
}
