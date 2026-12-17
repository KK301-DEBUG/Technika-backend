export const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
export const FRONT_END_BASE_URL =
  process.env.FRONT_END_BASE_URL || "https://technika.co";
export const WebhookSecret = process.env.WEBHOOK_SECRET || "";
export const BIT_EMAILS: string[] = process.env.BIT_EMAILS
  ? JSON.parse(process.env.BIT_EMAILS)
  : [];

export enum PaymentStatus {
  Confirmed = "confirmed",
  Failed = "failed",
  PendingPayment = "pending_payment",
}

// Alumni ticket pricing (in INR)
export const ALUMNI_TICKET_PRICE = 500;

// Delegate pass pricing (in INR, incl. convenience fee & GST).
// Must match `fees` in the frontend's src/lib/delegate/config.ts.
export const DELEGATE_FEE = 499;
/** Solo pass for users holding a confirmed event registration. */
export const DELEGATE_FEE_WITH_EVENTS = 399;
