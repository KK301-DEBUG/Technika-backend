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
 * never reopens their status. Returns how many rows changed.
 */
export async function reconcilePendingAlumni(sync: (id: string) => Promise<Booking>): Promise<number> {
  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const { data, error } = await supabase
    .from("alumni_registrations")
    .select("eventrr_booking_id")
    .eq("payment_status", PaymentStatus.PendingPayment)
    .not("eventrr_booking_id", "is", null)
    .gte("registered_at", since)
    .limit(50);
  if (error) throw new Error(`Failed to list pending alumni: ${error.message}`);

  let changed = 0;
  for (const row of data ?? []) {
    const status = await applyAlumniBooking(await sync(row.eventrr_booking_id));
    if (status !== PaymentStatus.PendingPayment) changed++;
  }
  return changed;
}
