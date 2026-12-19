import { customAlphabet } from "nanoid";
import { BIT_EMAILS } from "../constants";

export function uuid() {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  return customAlphabet(chars, 15)();
}

export class HttpError extends Error {
  statusCode: number;
  error: object;

  constructor(statusCode: number, message: string, error: object = {}) {
    super();
    this.statusCode = statusCode;
    this.message = message;
    this.error = error;
  }
}

export function isBitEmail(email: string | null | undefined): boolean {
  const normalized = (email ?? "").trim().toLowerCase();
  if (!normalized) return false;
  // BIT Patna roll-number emails, same rule as the frontend's src/lib/bit-email.ts:
  // .2X batches only, optional programme prefix, @bitmesra.ac.in.
  if (/^[a-z]*15\d{3}\.2\d@bitmesra\.ac\.in$/.test(normalized)) return true;

  return BIT_EMAILS.includes(normalized);
}
