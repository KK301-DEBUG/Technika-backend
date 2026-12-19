import { supabase } from "./supabase";
import { Booking } from "./eventrr";
import { PaymentStatus } from "../constants";

/**
 * Re-checks recent pending Eventrr bookings of one table. Safety net so paid
 * registrations get confirmed even if a webhook never arrives and the user
 * never reopens their status.
 *
 * Least-recently-checked rows go first and each checked row is stamped
 * (updated_at), so the batch rotates through every pending row instead of
 * re-checking the same 50. One failing booking doesn't stop the batch.
 */
export async function reconcilePending(
  table: string,
  statusColumn: string,
  apply: (booking: Booking) => Promise<PaymentStatus>,
  sync: (id: string) => Promise<Booking>,
): Promise<{ changed: number; failed: { bookingId: string; error: unknown }[] }> {
  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const { data, error } = await supabase
    .from(table)
    .select("eventrr_booking_id")
    .eq(statusColumn, PaymentStatus.PendingPayment)
    .not("eventrr_booking_id", "is", null)
    .gte("registered_at", since)
    .order("updated_at", { ascending: true, nullsFirst: true })
    .limit(50);
  if (error) throw new Error(`Failed to list pending ${table}: ${error.message}`);

  let changed = 0;
  const failed: { bookingId: string; error: unknown }[] = [];
  for (const { eventrr_booking_id: bookingId } of (data ?? []) as { eventrr_booking_id: string }[]) {
    try {
      const status = await apply(await sync(bookingId));
      if (status !== PaymentStatus.PendingPayment) changed++;
    } catch (error) {
      failed.push({ bookingId, error });
    }
    // Move the row to the back of the queue (also after a failure).
    await supabase
      .from(table)
      .update({ updated_at: new Date().toISOString() })
      .eq("eventrr_booking_id", bookingId)
      .eq(statusColumn, PaymentStatus.PendingPayment);
  }
  return { changed, failed };
}
