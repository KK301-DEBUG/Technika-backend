import { FastifyPluginAsync } from "fastify";
import * as z from "zod";
import { AuthUser, validateAuthToken } from "../lib/auth";
import { assertAllowed, delegateBlock } from "../lib/eligibility";
import { supabase } from "../lib/supabase";
import { activePaymentUrl, Booking, eventrr } from "../lib/eventrr";
import {
  applyGroup,
  applySolo,
  cancelPending,
  check,
  coveredBy,
  eventrrPhone,
  getGroup,
  getRegistration,
  getRoomMembers,
  Group,
  MAX_GROUP_SIZE,
  payableCount,
  PayStatus,
  Registration,
  syncGroup,
  syncSolo,
  toPayStatus,
} from "../lib/delegate";
import { HttpError, uuid } from "../lib/utils";
import { FRONT_END_BASE_URL } from "../constants";

/**
 * Delegate portal (Technika '27) — solo passes and group rooms.
 *
 * Contract: frontend src/lib/delegate/api.ts + README "Delegate portal".
 * Storage:  supabase/migrations/004_delegate_portal.sql
 *           (delegate_groups, delegate_registrations; service-role writes only).
 * Payments: Eventrr (lib/delegate.ts). The fee is the ticket_price of
 *           EVENTRR_DELEGATE_EVENT_ID; a group pays once, every 5th member free.
 */

const DELEGATE_EVENT_ID = process.env.EVENTRR_DELEGATE_EVENT_ID || "";
const ROOM_ID = /^[A-Za-z0-9]{15}$/;

/** Per user and route; most of these call Eventrr. */
const READ_LIMIT = { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } };
const WRITE_LIMIT = { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } };

// ---------------------------------------------------------------- validation

const cleanText = (max: number) =>
  z
    .string()
    .transform((v) => v.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\ufeff]/g, "").replace(/\s+/g, " ").trim())
    .pipe(z.string().min(2).max(max).refine((v) => !/[<>{}[\]\\]/.test(v), "Contains invalid characters"));

const Phone = z
  .string()
  .transform((v) => v.replace(/[^\d+]/g, ""))
  .refine((v) => /^\+?\d{10,13}$/.test(v), "Please enter a valid phone number (10–13 digits)");

const Details = z.object({
  name: cleanText(120),
  phone: Phone,
  college: cleanText(120),
});

const SelfBody = Details.extend({ callbackUrl: z.string().optional() });
const JoinBody = Details.extend({ roomId: z.string().trim().regex(ROOM_ID, "Invalid room code") });
const GroupPayBody = z.object({ callbackUrl: z.string().optional() }).loose();

function parse<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
  const result = schema.safeParse(body ?? {});
  if (!result.success) {
    const issue = result.error.issues[0];
    const field = issue?.path.join(".");
    throw new HttpError(400, field ? `${field}: ${issue.message}` : "Invalid request body", z.flattenError(result.error));
  }
  return result.data;
}

// ------------------------------------------------------------------ payments

/** Payment return page: the caller's page when it's on our frontend (https only: Eventrr rule). */
function returnUrl(callbackUrl: string | undefined, fallbackPath: string): string | undefined {
  const fallback = new URL(fallbackPath, FRONT_END_BASE_URL).href;
  let url = fallback;
  if (callbackUrl) {
    try {
      const u = new URL(callbackUrl);
      if (u.origin === new URL(FRONT_END_BASE_URL).origin) url = `${u.origin}${u.pathname}`;
    } catch {
      // keep fallback
    }
  }
  return url.startsWith("https://") ? url : undefined;
}

async function createBooking(opts: {
  /** Passes to pay for. */
  payable: number;
  user: AuthUser;
  name: string;
  phone: string;
  callbackUrl: string | undefined;
  metadata: Record<string, string>;
}): Promise<Booking> {
  if (!DELEGATE_EVENT_ID) throw new HttpError(503, "Delegate payments are not configured yet.");
  // Fresh reference per attempt (Eventrr keeps reference_id unique per event,
  // even after a cancel); the same value is the idempotency key.
  const ref = `delegate-${uuid()}`;
  // One ticket (the payer's own) for the price of several.
  let amount: number | undefined;
  if (opts.payable > 1) {
    const event = await eventrr.getEvent(DELEGATE_EVENT_ID);
    if (event.status === "paused") throw new HttpError(403, "Delegate registration is closed right now.");
    amount = event.ticket_price * opts.payable;
  }
  let booking = await eventrr.createBooking(
    DELEGATE_EVENT_ID,
    {
      quantity: 1,
      ...(amount !== undefined && { amount }),
      purchaser: { name: opts.name, email: opts.user.email!, phone: eventrrPhone(opts.phone) },
      reference_id: ref,
      metadata: { kind: "delegate", user_id: opts.user.id, ...opts.metadata },
      ...(opts.callbackUrl && { callback_url: opts.callbackUrl }),
      link_expires_in_minutes: 120,
    },
    ref,
  );
  // Never hand out a link that charges less than the passes cost.
  if (amount !== undefined && !(booking.amount >= amount)) {
    await eventrr.cancelBooking(booking.id);
    throw new Error(`Eventrr booking ${booking.id} is for ${booking.amount} paise instead of ${amount}`);
  }
  if (booking.status === "pending" && !booking.payment_link?.url) booking = await eventrr.checkout(booking.id);
  return booking;
}

/** A pending booking that still covers `members` delegates: its (refreshed) link, else "". */
async function resumable(reference: string | null, status: PayStatus, members: number): Promise<{ booking: Booking; url: string } | null> {
  if (status !== "pending" || !reference) return null;
  const booking = await eventrr.syncBooking(reference);
  if (toPayStatus(booking) !== "pending" || coveredBy(booking) !== members) return { booking, url: "" };
  const url = await activePaymentUrl(booking).catch(() => "");
  if (!url) throw new HttpError(502, "Payment link unavailable, try again.");
  return { booking, url };
}

/**
 * Membership is about to change: a pending group booking no longer matches
 * the room, so cancel it (the owner pays again for the new roster).
 */
async function unlockGroup(group: Group): Promise<void> {
  const synced = await syncGroup(group);
  if (synced.payment_status === "confirmed") {
    throw new HttpError(409, "This room has already been paid for; its members can't change.");
  }
  if (synced.payment_status === "pending" && synced.payment_reference) {
    await cancelPending(synced.payment_reference, (b) => applyGroup(synced, b));
    await check(
      supabase
        .from("delegate_groups")
        .update({ payment_status: "none", payment_reference: null, amount_paise: null })
        .eq("room_id", group.room_id)
        .eq("payment_reference", synced.payment_reference) // never a newer booking
        .neq("payment_status", "confirmed"),
      "Failed to reset room payment",
    );
  }
}

/**
 * Cancels the room's pending booking if it no longer matches the roster.
 * Joining, leaving and paying each save their own change first and then call
 * this, so when they overlap at least one of them sees the other's change.
 * Returns true when a booking was cancelled; throws 409 when already paid.
 */
async function dropStaleBooking(roomId: string): Promise<boolean> {
  const group = await getGroup(roomId);
  if (group?.payment_status !== "pending" || !group.payment_reference) return false;
  const [booking, members] = await Promise.all([eventrr.getBooking(group.payment_reference), getRoomMembers(roomId)]);
  if (coveredBy(booking) === members.length) return false;
  await unlockGroup(group);
  return true;
}

// ---------------------------------------------------------------- eligibility

/** BIT Patna students and paid alumni can't buy a delegate pass (lib/eligibility.ts). */
async function assertEligible(user: AuthUser) {
  if (!user.email) throw new HttpError(400, "Your account has no email address. Please sign in again.");
  await assertAllowed(delegateBlock, user);
}

/** Drops an unpaid solo registration so the user can join/create a room. */
async function clearUnpaidSolo(reg: Registration) {
  const synced = await syncSolo(reg);
  if (synced.payment_status === "confirmed") {
    throw new HttpError(409, "You are already registered as an individual delegate.");
  }
  if (synced.payment_status === "pending" && synced.payment_reference) {
    await cancelPending(synced.payment_reference, (b) => applySolo(synced, b));
  }
  await check(
    supabase
      .from("delegate_registrations")
      .delete()
      .eq("user_id", reg.user_id)
      .eq("kind", "solo")
      .neq("payment_status", "confirmed"),
    "Failed to clear unpaid registration",
  );
}

const member = (r: Registration) => ({
  uid: r.user_id,
  name: r.name,
  email: r.email,
  phone: r.phone,
  college: r.college,
});

// -------------------------------------------------------------------- routes

const delegate: FastifyPluginAsync = async (fastify): Promise<void> => {
  fastify.decorateRequest("user", null);

  fastify.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const user = await validateAuthToken(request).catch(() => null);
    if (!user) {
      return reply.code(401).send({ error: true, message: "Unauthorized" });
    }
    request.setDecorator("user", user);
  });

  /** The user's delegate state. 404 = no record and in no room. */
  fastify.get("/delegate/status/user", READ_LIMIT, async function (request, reply) {
    const user = request.getDecorator<AuthUser>("user");
    let reg = await getRegistration(user.id);

    if (!reg) {
      reply.code(404);
      // `blocked`: why this user can't register (shown instead of the forms).
      const blocked = await delegateBlock(user);
      return { error: true, message: "No delegate record", isOwner: false, isMember: false, ...(blocked && { blocked }) };
    }

    let status: PayStatus = reg.payment_status;
    // Eventrr hiccup: show the stored status rather than failing.
    if (reg.kind === "solo") {
      reg = await syncSolo(reg).catch(() => reg!);
      status = reg.payment_status;
    } else if (reg.room_id) {
      const group = await getGroup(reg.room_id);
      if (group) status = (await syncGroup(group).catch(() => group)).payment_status;
    }

    return {
      success: true,
      status,
      isOwner: reg.role === "owner",
      isMember: reg.role === "member",
      roomId: reg.room_id ?? "",
      name: reg.name,
      email: reg.email,
      phone: reg.phone,
      college: reg.college,
    };
  });

  /**
   * QR of the signed-in delegate's own ticket.
   */
  fastify.get("/delegate/qr", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async function (request, reply) {
    const user = request.getDecorator<AuthUser>("user");
    const reg = await getRegistration(user.id);
    if (!reg || reg.payment_status !== "confirmed" || !reg.payment_reference) {
      reply.code(403);
      return { error: true, message: "Payment not confirmed", status: reg?.payment_status ?? "none" };
    }

    const booking = await eventrr.getBooking(reg.payment_reference);
    // Older group bookings hold everyone's tickets, in room order.
    const index =
      booking.quantity > 1 && reg.room_id
        ? (await getRoomMembers(reg.room_id)).findIndex((m) => m.user_id === user.id)
        : 0;
    const ticket = index >= 0 ? booking.tickets?.[index] : undefined;
    if (!ticket?.qr) throw new HttpError(502, "Ticket not issued yet. Please try again shortly.");

    return { success: true, qrData: ticket.qr, ticketId: ticket.id, name: reg.name };
  });

  /** Room details for its owner and members. 404 = deleted. */
  fastify.get<{ Params: { roomId: string } }>("/delegate/status/room/:roomId", READ_LIMIT, async function (request, reply) {
    const user = request.getDecorator<AuthUser>("user");
    const { roomId } = request.params;

    const group = ROOM_ID.test(roomId) ? await getGroup(roomId) : null;
    if (!group) {
      reply.code(404);
      return { error: true, message: "Delegate room not found" };
    }

    const members = await getRoomMembers(roomId);
    if (!members.some((m) => m.user_id === user.id)) {
      reply.code(403);
      return { error: true, message: "You are not a member of this delegate room" };
    }

    const synced = await syncGroup(group).catch(() => group);
    const owner = members.find((m) => m.role === "owner");

    return {
      success: true,
      roomId,
      owner: owner ? member(owner) : null,
      users: members.filter((m) => m.role === "member").map(member),
      status: synced.payment_status,
    };
  });

  /** Solo pass: returns a payment link, or `{ status: "confirmed" }`. */
  fastify.post("/delegate/register/self", WRITE_LIMIT, async function (request) {
    const user = request.getDecorator<AuthUser>("user");
    const body = parse(SelfBody, request.body);
    await assertEligible(user);

    let reg = await getRegistration(user.id);
    if (reg?.kind === "group") {
      throw new HttpError(409, "You are already in a group delegate room. Leave or delete it to register individually.");
    }
    if (reg) {
      reg = await syncSolo(reg);
      if (reg.payment_status === "confirmed") return { success: true, status: "confirmed" };
    }

    const details = { name: body.name, email: user.email!, phone: body.phone, college: body.college };

    // Unpaid booking: reuse it with a fresh link; cancelled: start over.
    const resume = reg ? await resumable(reg.payment_reference, reg.payment_status, 1) : null;
    if (resume?.booking.status === "paid") {
      await applySolo(reg!, resume.booking);
      return { success: true, status: "confirmed" };
    }
    if (resume?.url) {
      await check(
        supabase.from("delegate_registrations").update(details).eq("user_id", user.id),
        "Failed to update delegate details",
      );
      return { success: true, status: "pending", paymentUrl: resume.url };
    }

    const booking = await createBooking({
      payable: 1,
      user,
      name: body.name,
      phone: body.phone,
      callbackUrl: returnUrl(body.callbackUrl, "/delegate-registration"),
      metadata: { type: "solo" },
    });

    try {
      await check(
        supabase.from("delegate_registrations").upsert(
          {
            user_id: user.id,
            kind: "solo",
            room_id: null,
            role: null,
            ...details,
            payment_status: "pending",
            payment_reference: booking.id,
            amount_paise: booking.amount,
          },
          { onConflict: "user_id" },
        ),
        "Failed to save delegate registration",
      );
    } catch (error) {
      await eventrr.cancelBooking(booking.id).catch(() => undefined);
      throw error;
    }

    if (!booking.payment_link?.url) throw new HttpError(502, "Could not create a payment link. Please try again.");
    return { success: true, status: "pending", paymentUrl: booking.payment_link.url };
  });

  /** Create a group room; the creator becomes its owner. */
  fastify.post("/delegate/create", WRITE_LIMIT, async function (request) {
    const user = request.getDecorator<AuthUser>("user");
    const body = parse(Details, request.body);
    await assertEligible(user);

    const reg = await getRegistration(user.id);
    if (reg?.kind === "group") {
      if (reg.role === "owner" && reg.room_id) return { success: true, roomId: reg.room_id };
      throw new HttpError(409, "You are already a member of a delegate room. Leave it first.");
    }
    if (reg) await clearUnpaidSolo(reg);

    const roomId = uuid();
    await check(
      supabase.from("delegate_groups").insert({ room_id: roomId, owner_id: user.id }),
      "Failed to create room",
    );

    try {
      await check(
        supabase.from("delegate_registrations").insert({
          user_id: user.id,
          kind: "group",
          room_id: roomId,
          role: "owner",
          name: body.name,
          email: user.email,
          phone: body.phone,
          college: body.college,
        }),
        "Failed to create room",
      );
    } catch (error) {
      await supabase.from("delegate_groups").delete().eq("room_id", roomId);
      throw error;
    }

    return { success: true, roomId };
  });

  /** Join a room by its 15-character code. */
  fastify.post("/delegate/join", WRITE_LIMIT, async function (request) {
    const user = request.getDecorator<AuthUser>("user");
    const body = parse(JoinBody, request.body);
    await assertEligible(user);

    const reg = await getRegistration(user.id);
    if (reg?.kind === "group") {
      if (reg.room_id === body.roomId) return { success: true, roomId: body.roomId };
      throw new HttpError(409, "You are already in another delegate room. Leave it first.");
    }

    const group = await getGroup(body.roomId);
    if (!group) throw new HttpError(404, "Delegate room not found. Check the code and try again.");
    const synced = await syncGroup(group);
    if (synced.payment_status === "confirmed") {
      throw new HttpError(409, "This room has already been paid for and can't take new members.");
    }

    if ((await getRoomMembers(body.roomId)).length >= MAX_GROUP_SIZE) {
      throw new HttpError(409, `This room is full (max ${MAX_GROUP_SIZE} delegates).`);
    }

    if (reg) await clearUnpaidSolo(reg);
    await unlockGroup(synced);

    await check(
      supabase.from("delegate_registrations").insert({
        user_id: user.id,
        kind: "group",
        room_id: body.roomId,
        role: "member",
        name: body.name,
        email: user.email,
        phone: body.phone,
        college: body.college,
      }),
      "Failed to join room",
    );

    // The owner may have started or finished paying while we were joining.
    try {
      await dropStaleBooking(body.roomId);
      const joined = await getRegistration(user.id);
      if (!joined || (joined.payment_status !== "confirmed" && (await getGroup(body.roomId))?.payment_status === "confirmed")) {
        throw new HttpError(409, "This room has already been paid for and can't take new members.");
      }
    } catch (error) {
      await supabase
        .from("delegate_registrations")
        .delete()
        .eq("user_id", user.id)
        .eq("room_id", body.roomId)
        .neq("payment_status", "confirmed");
      throw error;
    }

    return { success: true, roomId: body.roomId };
  });

  /** Members leave before payment. Owners must delete the room instead. */
  fastify.delete("/delegate/leave", WRITE_LIMIT, async function (request) {
    const user = request.getDecorator<AuthUser>("user");
    const reg = await getRegistration(user.id);

    if (!reg || reg.kind !== "group" || !reg.room_id) {
      return { success: true, message: "You are not part of any delegate room" };
    }
    if (reg.role === "owner") {
      throw new HttpError(400, "Room owners can't leave; delete the room instead.");
    }

    const group = await getGroup(reg.room_id);
    if (group) await unlockGroup(group);

    await check(
      supabase
        .from("delegate_registrations")
        .delete()
        .eq("user_id", user.id)
        .neq("payment_status", "confirmed"),
      "Failed to leave room",
    );
    // Left while the owner was starting to pay. They have left either way.
    await dropStaleBooking(reg.room_id).catch((err) => {
      request.log.warn({ err, room: reg.room_id }, "Delegate: booking check after leaving failed");
    });
    return { success: true, message: "Left the delegate room" };
  });

  /** Owner deletes the room; members are removed with it (FK cascade). */
  fastify.delete("/delegate/delete", WRITE_LIMIT, async function (request) {
    const user = request.getDecorator<AuthUser>("user");
    const reg = await getRegistration(user.id);

    if (!reg || reg.kind !== "group" || !reg.room_id) {
      return { success: true, message: "You don't own a delegate room" };
    }
    if (reg.role !== "owner") {
      throw new HttpError(403, "Only the room owner can delete the room.");
    }

    const group = await getGroup(reg.room_id);
    if (group) {
      await unlockGroup(group);
      await check(
        supabase
          .from("delegate_groups")
          .delete()
          .eq("room_id", group.room_id)
          .eq("owner_id", user.id)
          .neq("payment_status", "confirmed"),
        "Failed to delete room",
      );
    }
    return { success: true, message: "Delegate room deleted" };
  });

  /** Owner pays for everyone in the room. */
  fastify.post("/delegate/register/group", WRITE_LIMIT, async function (request) {
    const user = request.getDecorator<AuthUser>("user");
    const body = parse(GroupPayBody, request.body);
    await assertEligible(user);

    const reg = await getRegistration(user.id);
    if (!reg || reg.kind !== "group" || reg.role !== "owner" || !reg.room_id) {
      throw new HttpError(403, "Only the room owner can pay for the group.");
    }

    const group = await getGroup(reg.room_id);
    if (!group) throw new HttpError(404, "Delegate room not found");

    const synced = await syncGroup(group);
    if (synced.payment_status === "confirmed") return { success: true, status: "confirmed" };

    const members = await getRoomMembers(group.room_id);
    if (members.length > MAX_GROUP_SIZE) {
      throw new HttpError(400, `A room can pay for at most ${MAX_GROUP_SIZE} delegates.`);
    }

    // Same roster and still unpaid: reuse the booking; otherwise replace it.
    const resume = await resumable(synced.payment_reference, synced.payment_status, members.length);
    if (resume?.booking.status === "paid") {
      await applyGroup(synced, resume.booking);
      return { success: true, status: "confirmed" };
    }
    if (resume?.url) return { success: true, status: "pending", paymentUrl: resume.url };
    if (resume && toPayStatus(resume.booking) === "pending") {
      await cancelPending(resume.booking.id, (b) => applyGroup(synced, b));
    }

    const booking = await createBooking({
      payable: payableCount(members.length),
      user,
      name: reg.name,
      phone: reg.phone,
      callbackUrl: returnUrl(body.callbackUrl, "/delegate-group-registration"),
      metadata: { type: "group", room_id: group.room_id, members: String(members.length) },
    });

    try {
      await check(
        supabase
          .from("delegate_groups")
          .update({ payment_status: "pending", payment_reference: booking.id, amount_paise: booking.amount })
          .eq("room_id", group.room_id)
          .neq("payment_status", "confirmed"),
        "Failed to save room payment",
      );
    } catch (error) {
      await eventrr.cancelBooking(booking.id).catch(() => undefined);
      throw error;
    }

    // Someone joined or left while the booking was being made.
    if (await dropStaleBooking(group.room_id)) {
      throw new HttpError(409, "Your room's members just changed. Please check the list and pay again.");
    }

    if (!booking.payment_link?.url) throw new HttpError(502, "Could not create a payment link. Please try again.");
    return { success: true, status: "pending", paymentUrl: booking.payment_link.url };
  });
};

export default delegate;
