import { supabase } from "./supabase";
import { Booking } from "./eventrr";
import { toPaymentStatus } from "./alumni";
import { reconcilePending } from "./reconcile";
import { PaymentStatus } from "../constants";

export interface AccommodationRow {
  id: string;
  user_id: string;
  full_name: string;
  email: string;
  phone: string;
  college: string;
  preferences: string | null;
  payment_status: PaymentStatus;
  eventrr_booking_id: string | null;
}

/** Stores an Eventrr booking's state on its accommodation row. Idempotent. */
export async function applyAccommodationBooking(booking: Booking): Promise<PaymentStatus> {
  const status = toPaymentStatus(booking.status);
  if (status === PaymentStatus.PendingPayment) return status;
  const { error } = await supabase
    .from("accommodation_registrations")
    .update({ payment_status: status, updated_at: new Date().toISOString() })
    .eq("eventrr_booking_id", booking.id)
    .neq("payment_status", PaymentStatus.Confirmed); // never downgrade a paid stay
  if (error) throw new Error(`Failed to update accommodation payment: ${error.message}`);
  return status;
}

export const reconcilePendingAccommodation = (sync: (id: string) => Promise<Booking>) =>
  reconcilePending("accommodation_registrations", "payment_status", applyAccommodationBooking, sync);
