import { supabase } from "./supabase";
import { Booking, BookingStatus } from "./eventrr";
import { PaymentStatus } from "../constants";

export interface AlumniRow {
  id: string;
  user_id: string;
  full_name: string;
  email: string;
  phone: string;
  year_of_passing: string;
  merchandise_size: string | null;
  payment_status: PaymentStatus;
  eventrr_booking_id: string | null;
}

export const toPaymentStatus = (status: BookingStatus): PaymentStatus =>
  status === "paid" ? PaymentStatus.Confirmed : status === "cancelled" ? PaymentStatus.Failed : PaymentStatus.PendingPayment;

/** Stores an Eventrr booking's state on its alumni registration. Idempotent. */
export async function applyAlumniBooking(booking: Booking): Promise<PaymentStatus> {
  const status = toPaymentStatus(booking.status);
  if (status === PaymentStatus.PendingPayment) return status; // nothing changed
  const { error } = await supabase
    .from("alumni_registrations")
    .update({ payment_status: status, updated_at: new Date().toISOString() })
    .eq("eventrr_booking_id", booking.id)
    .neq("payment_status", PaymentStatus.Confirmed); // never downgrade a paid pass
  if (error) throw new Error(`Failed to update alumni payment: ${error.message}`);
  return status;
}

/**
 * Re-checks recent pending alumni bookings with Eventrr. Safety net so paid
 * registrations get confirmed even if a webhook never arrives and the user
 * never reopens their status.
 *
 * Least-recently-checked rows go first and each checked row is stamped
 * (updated_at), so the batch rotates through every pending row instead of
 * re-checking the same 50. One failing booking doesn't stop the batch.
 */
export async function reconcilePendingAlumni(
  sync: (id: string) => Promise<Booking>,
): Promise<{ changed: number; failed: { bookingId: string; error: unknown }[] }> {
  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const { data, error } = await supabase
    .from("alumni_registrations")
    .select("eventrr_booking_id")
    .eq("payment_status", PaymentStatus.PendingPayment)
    .not("eventrr_booking_id", "is", null)
    .gte("registered_at", since)
    .order("updated_at", { ascending: true, nullsFirst: true })
    .limit(50);
  if (error) throw new Error(`Failed to list pending alumni: ${error.message}`);

  let changed = 0;
  const failed: { bookingId: string; error: unknown }[] = [];
  for (const { eventrr_booking_id: bookingId } of data ?? []) {
    try {
      const status = await applyAlumniBooking(await sync(bookingId));
      if (status !== PaymentStatus.PendingPayment) changed++;
    } catch (error) {
      failed.push({ bookingId, error });
    }
    // Move the row to the back of the queue (also after a failure).
    await supabase
      .from("alumni_registrations")
      .update({ updated_at: new Date().toISOString() })
      .eq("eventrr_booking_id", bookingId)
      .eq("payment_status", PaymentStatus.PendingPayment);
  }
  return { changed, failed };
}
