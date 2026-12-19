export const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
export const FRONT_END_BASE_URL =
  process.env.FRONT_END_BASE_URL || "https://technika.bitmesra.ac.in";
export const BIT_EMAILS: string[] = process.env.BIT_EMAILS
  ? JSON.parse(process.env.BIT_EMAILS)
  : [];

export enum PaymentStatus {
  Confirmed = "confirmed",
  Failed = "failed",
  PendingPayment = "pending_payment",
}
