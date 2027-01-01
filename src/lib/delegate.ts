import { supabase } from "./supabase";
import { Booking, eventrr, isClosed } from "./eventrr";
import { HttpError } from "./utils";

/**
 * Delegate passes, paid through Eventrr (event EVENTRR_DELEGATE_EVENT_ID; its
 * ticket_price is the per-person fee). `payment_reference` holds the Eventrr
 * booking id of the delegate's own ticket. A group room is paid by its owner
 * in one booking (see payableCount); that booking is the owner's ticket, and
 * every other member then gets a complimentary booking mailed to them.
 * Eventrr is the source of truth: pending bookings are re-checked on status
 * reads, by the webhook and by the background reconcile.
 */

export type PayStatus = "none" | "pending" | "confirmed" | "failed";

export interface Registration {
  user_id: string;
  kind: "solo" | "group";
  room_id: string | null;
  role: "owner" | "member" | null;
  name: string;
  email: string;
  phone: string;
  college: string;
  payment_status: PayStatus;
  payment_reference: string | null;
  amount_paise: number | null;
}

export interface Group {
  room_id: string;
  owner_id: string;
  payment_status: PayStatus;
  payment_reference: string | null;
  amount_paise: number | null;
}

/** Eventrr takes at most 10 tickets per booking. */
export const MAX_GROUP_SIZE = 10;

/** "4 + 1": every 5th delegate of a room is free. */
export const payableCount = (members: number): number => members - Math.floor(members / 5);

/** How many delegates a booking pays for. */
export const coveredBy = (booking: Booking): number => Number(booking.metadata?.members) || booking.quantity;

/** Eventrr wants ^\+?[0-9]{8,15}$; 10-digit numbers get +91. */
export const eventrrPhone = (phone: string): string => {
  const digits = phone.replace(/\D/g, "");
  return `+${digits.length === 10 ? `91${digits}` : digits}`;
};

const UNIQUE_VIOLATION = "23505";

export const toPayStatus = (booking: Booking): PayStatus =>
  booking.status === "paid" ? "confirmed" : isClosed(booking) ? "failed" : "pending";

// ------------------------------------------------------------------ database

export async function getRegistration(userId: string): Promise<Registration | null> {
  const { data, error } = await supabase.from("delegate_registrations").select("*").eq("user_id", userId).maybeSingle();
  if (error) throw new Error(`Failed to read delegate registration: ${error.message}`);
  return data;
}

export async function getGroup(roomId: string): Promise<Group | null> {
  const { data, error } = await supabase.from("delegate_groups").select("*").eq("room_id", roomId).maybeSingle();
  if (error) throw new Error(`Failed to read delegate room: ${error.message}`);
  return data;
}

export async function getRoomMembers(roomId: string): Promise<Registration[]> {
  const { data, error } = await supabase
    .from("delegate_registrations")
    .select("*")
    .eq("room_id", roomId)
    .order("created_at", { ascending: true });
  if (error) throw new Error(`Failed to read room members: ${error.message}`);
  return data ?? [];
}

export async function check(promise: PromiseLike<{ error: { message: string; code?: string } | null }>, what: string) {
  const { error } = await promise;
  if (error) {
    if (error.code === UNIQUE_VIOLATION) {
      throw new HttpError(409, "You are already registered or in a delegate room.");
    }
    throw new Error(`${what}: ${error.message}`);
  }
}

// ------------------------------------------------------------------ payments

/** Stores a solo booking's state. Never downgrades a confirmed pass. */
export async function applySolo(reg: Registration, booking: Booking): Promise<Registration> {
  const status = toPayStatus(booking);
  if (status === reg.payment_status) return reg;
  await check(
    supabase
      .from("delegate_registrations")
      .update({ payment_status: status })
      .eq("user_id", reg.user_id)
      .eq("payment_reference", booking.id)
      .neq("payment_status", "confirmed"),
    "Failed to update delegate payment",
  );
  return { ...reg, payment_status: status };
}

/**
 * The booking holding this member's ticket: the paid one for the owner, else a
 * complimentary one that Eventrr mails to the member. Repeating it returns the
 * same booking (idempotency key), so nobody gets two tickets.
 */
async function passFor(member: Registration, paid: Booking): Promise<Booking> {
  if (member.role === "owner" || paid.quantity > 1) return paid; // > 1: made before passes were separate
  const ref = `pass-${member.user_id}-${paid.id.slice(-12)}`;
  const pass = await eventrr.createBooking(
    paid.event_id,
    {
      booking_type: "complimentary",
      send_email: true,
      quantity: 1,
      purchaser: { name: member.name, email: member.email, phone: eventrrPhone(member.phone) },
      reference_id: ref,
      metadata: { kind: "delegate_pass", user_id: member.user_id, paid_booking: paid.id },
    },
    ref,
  );
  if (pass.status !== "paid") throw new Error(`Delegate pass ${pass.id} was not issued (${pass.status})`);
  return pass;
}

/**
 * Stores a group booking's state. On payment, issues a pass to as many members
 * as were paid for, in room order (owner first).
 * Anyone beyond that slipped in while the booking was being made: they are
 * taken out of the room so they can register again.
 */
export async function applyGroup(group: Group, booking: Booking): Promise<Group> {
  const status = toPayStatus(booking);
  if (status === group.payment_status) return group;

  // Members first: if this fails, the room stays pending and is retried.
  if (status === "confirmed") {
    const covered = coveredBy(booking);
    const perHead = Math.round((group.amount_paise ?? booking.amount) / covered);
    const paidFor = (await getRoomMembers(group.room_id)).slice(0, covered);
    await Promise.all(
      paidFor
        .filter((m) => m.payment_status !== "confirmed") // done in an earlier try
        .map(async (m) => {
          const pass = await passFor(m, booking);
          await check(
            supabase
              .from("delegate_registrations")
              .update({ payment_status: "confirmed", payment_reference: pass.id, amount_paise: perHead })
              .eq("user_id", m.user_id)
              .eq("room_id", group.room_id),
            "Failed to confirm room member",
          );
        }),
    );
  }

  await check(
    supabase
      .from("delegate_groups")
      .update({ payment_status: status })
      .eq("room_id", group.room_id)
      .eq("payment_reference", booking.id)
      .neq("payment_status", "confirmed"),
    "Failed to update room payment",
  );

  if (status === "confirmed") {
    await check(
      supabase.from("delegate_registrations").delete().eq("room_id", group.room_id).neq("payment_status", "confirmed"),
      "Failed to release unpaid room members",
    );
  }
  return { ...group, payment_status: status };
}

/** Re-checks a pending solo payment with Eventrr. */
export async function syncSolo(reg: Registration): Promise<Registration> {
  if (reg.kind !== "solo" || reg.payment_status !== "pending" || !reg.payment_reference) return reg;
  return applySolo(reg, await eventrr.syncBooking(reg.payment_reference));
}

/** Re-checks a pending group payment with Eventrr. */
export async function syncGroup(group: Group): Promise<Group> {
  if (group.payment_status !== "pending" || !group.payment_reference) return group;
  return applyGroup(group, await eventrr.syncBooking(group.payment_reference));
}

/**
 * Cancels a pending booking. If it was paid in the meantime, the payment is
 * stored and a 409 stops the caller from replacing or changing it.
 */
export async function cancelPending(bookingId: string, onPaid: (booking: Booking) => Promise<unknown>): Promise<void> {
  try {
    await eventrr.cancelBooking(bookingId);
  } catch (error) {
    const booking = await eventrr.syncBooking(bookingId);
    if (booking.status === "paid") {
      await onPaid(booking);
      throw new HttpError(409, "This payment has already been received. Please refresh.");
    }
    if (!isClosed(booking)) throw error;
  }
}

/** Webhook / reconcile: applies a booking to whichever pass it belongs to. */
export async function applyDelegateBooking(booking: Booking): Promise<PayStatus | null> {
  const { data: group } = await supabase.from("delegate_groups").select("*").eq("payment_reference", booking.id).maybeSingle();
  if (group) return (await applyGroup(group, booking)).payment_status;

  const { data: reg } = await supabase
    .from("delegate_registrations")
    .select("*")
    .eq("payment_reference", booking.id)
    .eq("kind", "solo")
    .maybeSingle();
  if (reg) return (await applySolo(reg, booking)).payment_status;
  return null; // replaced/unknown booking: nothing to update
}

/**
 * Re-checks pending solo and group bookings (oldest check first; each checked
 * row is stamped so the batch rotates). One failure doesn't stop the batch.
 */
export async function reconcilePendingDelegates(
  sync: (id: string) => Promise<Booking>,
): Promise<{ changed: number; failed: { bookingId: string; error: unknown }[] }> {
  let changed = 0;
  const failed: { bookingId: string; error: unknown }[] = [];
  // Recent only, like alumni: status reads and the webhook still cover older rows.
  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

  for (const table of ["delegate_groups", "delegate_registrations"] as const) {
    let query = supabase
      .from(table)
      .select("payment_reference")
      .eq("payment_status", "pending")
      .not("payment_reference", "is", null)
      .gte("created_at", since);
    if (table === "delegate_registrations") query = query.eq("kind", "solo");
    const { data, error } = await query.order("updated_at", { ascending: true }).limit(25);
    if (error) throw new Error(`Failed to list pending ${table}: ${error.message}`);

    for (const { payment_reference: bookingId } of (data ?? []) as { payment_reference: string }[]) {
      try {
        const status = await applyDelegateBooking(await sync(bookingId));
        if (status && status !== "pending") changed++;
      } catch (error) {
        failed.push({ bookingId, error });
      }
      // Touch the row (trigger bumps updated_at) to move it to the back of the queue.
      await supabase
        .from(table)
        .update({ payment_status: "pending" })
        .eq("payment_reference", bookingId)
        .eq("payment_status", "pending");
    }
  }
  return { changed, failed };
}
