import { supabase } from "./supabase";
import { Booking } from "./eventrr";
import { toPaymentStatus } from "./alumni";
import { reconcilePending } from "./reconcile";
import { PaymentStatus } from "../constants";

/** Keep in sync with PRODUCT.type and SIZE_CHART in the frontend's merch-experience.tsx. */
export const MERCH_TYPES = ["jacket"] as const;
export const MERCH_SIZES = ["S", "M", "L", "XL", "XXL", "3XL"] as const;
/** Eventrr's per-booking limit. */
export const MAX_PIECES = 10;

export interface MerchItem {
  type: (typeof MERCH_TYPES)[number];
  size: (typeof MERCH_SIZES)[number];
  quantity: number;
}

export interface MerchOrderRow {
  id: string;
  user_id: string;
  full_name: string;
  email: string;
  phone: string;
  college: string;
  items: MerchItem[];
  quantity: number;
  amount_paise: number;
  payment_status: PaymentStatus;
  eventrr_booking_id: string;
}

/** One line per type and size, in a fixed order, so equal carts compare equal. */
export function mergeItems(items: MerchItem[]): MerchItem[] {
  return MERCH_TYPES.flatMap((type) =>
    MERCH_SIZES.map((size) => ({
      type,
      size,
      quantity: items.reduce((n, i) => (i.type === type && i.size === size ? n + i.quantity : n), 0),
    })),
  ).filter((i) => i.quantity > 0);
}

/** "M", or "M × 2, L × 1" for an order with several sizes. */
export const sizeSummary = (items: MerchItem[]): string =>
  items.length === 1 ? items[0].size : items.map((i) => `${i.size} × ${i.quantity}`).join(", ");

/** Same pieces? Compared by field: Postgres JSONB doesn't keep key order. */
export const sameItems = (a: MerchItem[], b: MerchItem[]): boolean =>
  a.length === b.length &&
  a.every((x, i) => x.type === b[i].type && x.size === b[i].size && x.quantity === b[i].quantity);

/** Stores an Eventrr booking's state on its merch order. Idempotent. */
export async function applyMerchBooking(booking: Booking): Promise<PaymentStatus> {
  const status = toPaymentStatus(booking.status);
  if (status === PaymentStatus.PendingPayment) return status;
  const { error } = await supabase
    .from("merch_orders")
    .update({ payment_status: status, updated_at: new Date().toISOString() })
    .eq("eventrr_booking_id", booking.id)
    .neq("payment_status", PaymentStatus.Confirmed); // never downgrade a paid order
  if (error) throw new Error(`Failed to update merch payment: ${error.message}`);
  return status;
}

export const reconcilePendingMerch = (sync: (id: string) => Promise<Booking>) =>
  reconcilePending("merch_orders", "payment_status", applyMerchBooking, sync);
