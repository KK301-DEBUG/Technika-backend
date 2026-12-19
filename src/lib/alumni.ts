import { supabase } from "./supabase";
import { Booking, BookingStatus } from "./eventrr";
import { PaymentStatus } from "../constants";
import { reconcilePending } from "./reconcile";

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

/** Re-checks pending alumni bookings with Eventrr (see reconcilePending). */
export const reconcilePendingAlumni = (sync: (id: string) => Promise<Booking>) =>
  reconcilePending("alumni_registrations", "payment_status", applyAlumniBooking, sync);
