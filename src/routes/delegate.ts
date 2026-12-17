import { FastifyPluginAsync } from "fastify";
import * as z from "zod";
import { AuthUser, validateAuthToken } from "../lib/auth";
import { supabase } from "../lib/supabase";
import CashfreeService from "../lib/cashfree";
import { hasConfirmedEvent } from "../lib/events";
import { HttpError, isBitEmail, uuid } from "../lib/utils";
import {
  BASE_URL,
  DELEGATE_FEE,
  DELEGATE_FEE_WITH_EVENTS,
  FRONT_END_BASE_URL,
} from "../constants";

/**
 * Delegate portal (Technika '27) — solo passes and group rooms.
 *
 * Contract: frontend src/lib/delegate/api.ts + README "Delegate portal".
 * Storage:  supabase/migrations/004_delegate_portal.sql
 *           (delegate_groups, delegate_registrations; service-role writes only).
 * Payments: Cashfree Payment Links. The returned `link_url` is the
 *           `paymentUrl` the frontend opens. Cashfree is the source of truth:
 *           pending payments are re-checked on every status read and the
 *           webhook only triggers such a re-check.
 *
 * Ported from the 2K25 Firebase/TiQR server (technika-server/src/routes/delegate.ts).
 */

type PayStatus = "none" | "pending" | "confirmed" | "failed";

interface Registration {
  user_id: string;
  kind: "solo" | "group";
  room_id: string | null;
  role: "owner" | "member" | null;
  name: string;
  email: string;
  phone: string;
  college: string;
  payment_status: PayStatus;
  payment_reference: string | null;
  amount_paise: number | null;
}

interface Group {
  room_id: string;
  owner_id: string;
  payment_status: PayStatus;
  payment_reference: string | null;
  amount_paise: number | null;
}

const LINK_PREFIX = "DLG_";
const ROOM_ID = /^[A-Za-z0-9]{15}$/;
const UNIQUE_VIOLATION = "23505";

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

// ------------------------------------------------------------------ database

async function getRegistration(userId: string): Promise<Registration | null> {
  const { data, error } = await supabase
    .from("delegate_registrations")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(`Failed to read delegate registration: ${error.message}`);
  return data;
}

async function getGroup(roomId: string): Promise<Group | null> {
  const { data, error } = await supabase
    .from("delegate_groups")
    .select("*")
    .eq("room_id", roomId)
    .maybeSingle();
  if (error) throw new Error(`Failed to read delegate room: ${error.message}`);
  return data;
}

async function getRoomMembers(roomId: string): Promise<Registration[]> {
  const { data, error } = await supabase
    .from("delegate_registrations")
    .select("*")
    .eq("room_id", roomId)
    .order("created_at", { ascending: true });
  if (error) throw new Error(`Failed to read room members: ${error.message}`);
  return data ?? [];
}

async function check(promise: PromiseLike<{ error: { message: string; code?: string } | null }>, what: string) {
  const { error } = await promise;
  if (error) {
    if (error.code === UNIQUE_VIOLATION) {
      throw new HttpError(409, "You are already registered or in a delegate room.");
    }
    throw new Error(`${what}: ${error.message}`);
  }
}

// ------------------------------------------------------------------ payments

/** Cashfree link status -> our status. `null` when the link can't be read. */
async function linkStatus(linkId: string): Promise<PayStatus | null> {
  const link = await CashfreeService.getLink(linkId);
  if (!link) return null;
  switch (link.status) {
    case "PAID":
      return "confirmed";
    case "ACTIVE":
    case "PARTIALLY_PAID":
      return "pending";
    case "EXPIRED":
    case "CANCELLED":
      return "failed";
    default:
      return null;
  }
}

/** Re-checks a pending solo payment with Cashfree and stores the result. */
async function syncSolo(reg: Registration): Promise<Registration> {
  if (reg.kind !== "solo" || reg.payment_status !== "pending" || !reg.payment_reference) return reg;
  const status = await linkStatus(reg.payment_reference);
  if (!status || status === reg.payment_status) return reg;

  await check(
    supabase
      .from("delegate_registrations")
      .update({ payment_status: status })
      .eq("user_id", reg.user_id)
      .eq("payment_reference", reg.payment_reference),
    "Failed to update delegate payment",
  );
  return { ...reg, payment_status: status };
}

/** Re-checks a pending group payment; on success confirms every member. */
async function syncGroup(group: Group): Promise<Group> {
  if (group.payment_status !== "pending" || !group.payment_reference) return group;
  const status = await linkStatus(group.payment_reference);
  if (!status || status === group.payment_status) return group;

  await check(
    supabase
      .from("delegate_groups")
      .update({ payment_status: status })
      .eq("room_id", group.room_id)
      .eq("payment_reference", group.payment_reference),
    "Failed to update room payment",
  );

  if (status === "confirmed") {
    const members = await getRoomMembers(group.room_id);
    const perHead = members.length ? Math.round((group.amount_paise ?? 0) / members.length) : null;
    await check(
      supabase
        .from("delegate_registrations")
        .update({ payment_status: "confirmed", payment_reference: group.payment_reference, amount_paise: perHead })
        .eq("room_id", group.room_id),
      "Failed to confirm room members",
    );
  }
  return { ...group, payment_status: status };
}

/**
 * Membership is about to change: a pending group payment link no longer
 * matches the room, so cancel it (the owner pays again for the new roster).
 */
async function unlockGroup(group: Group): Promise<void> {
  const synced = await syncGroup(group);
  if (synced.payment_status === "confirmed") {
    throw new HttpError(409, "This room has already been paid for; its members can't change.");
  }
  if (synced.payment_status === "pending" && synced.payment_reference) {
    await CashfreeService.cancelLink(synced.payment_reference);
    await check(
      supabase
        .from("delegate_groups")
        .update({ payment_status: "none", payment_reference: null, amount_paise: null })
        .eq("room_id", group.room_id)
        .neq("payment_status", "confirmed"),
      "Failed to reset room payment",
    );
  }
}

/** Reuses a still-active link for the same amount, otherwise cancels it. */
async function reusableLink(reference: string | null, status: PayStatus, paidPaise: number | null, amountPaise: number) {
  if (status !== "pending" || !reference) return "";
  const link = await CashfreeService.getLink(reference);
  if (link?.status === "ACTIVE" && link.url && paidPaise === amountPaise) return link.url;
  await CashfreeService.cancelLink(reference);
  return "";
}

/** Payment return page: the caller's page when it's on our frontend. */
function returnUrl(callbackUrl: string | undefined, fallbackPath: string): string {
  const fallback = new URL(fallbackPath, FRONT_END_BASE_URL).href;
  if (!callbackUrl) return fallback;
  try {
    const url = new URL(callbackUrl);
    const allowed =
      url.origin === new URL(FRONT_END_BASE_URL).origin ||
      (process.env.NODE_ENV !== "production" && ["localhost", "127.0.0.1"].includes(url.hostname));
    return allowed ? `${url.origin}${url.pathname}` : fallback;
  } catch {
    return fallback;
  }
}

/** Cashfree wants a 10-digit Indian mobile number. */
const cashfreePhone = (phone: string) => phone.replace(/\D/g, "").slice(-10);

async function createLink(opts: {
  amount: number;
  purpose: string;
  user: AuthUser;
  name: string;
  phone: string;
  returnUrl: string;
  notes: Record<string, string>;
}) {
  return CashfreeService.createLink({
    linkId: `${LINK_PREFIX}${uuid()}`,
    amount: opts.amount,
    purpose: opts.purpose,
    customerName: opts.name,
    customerEmail: opts.user.email ?? "",
    customerPhone: cashfreePhone(opts.phone),
    returnUrl: opts.returnUrl,
    notifyUrl: `${BASE_URL}/delegate/webhook`,
    notes: opts.notes,
  });
}

// ---------------------------------------------------------------- eligibility

/** BIT Patna students get their pass offline (frontend src/lib/entitlements.ts). */
async function assertEligible(user: AuthUser) {
  if (!user.email) throw new HttpError(400, "Your account has no email address. Please sign in again.");
  let isBit = isBitEmail(user.email);
  if (!isBit) {
    const { data } = await supabase.from("profiles").select("is_bit").eq("id", user.id).maybeSingle();
    isBit = data?.is_bit === true;
  }
  if (isBit) {
    throw new HttpError(403, "BIT Patna students receive their festival pass offline from the college.");
  }
}

/** Drops an unpaid solo registration so the user can join/create a room. */
async function clearUnpaidSolo(reg: Registration) {
  const synced = await syncSolo(reg);
  if (synced.payment_status === "confirmed") {
    throw new HttpError(409, "You are already registered as an individual delegate.");
  }
  if (synced.payment_reference) await CashfreeService.cancelLink(synced.payment_reference);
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
    if (request.routeOptions.url === "/delegate/webhook") return;

    const user = await validateAuthToken(request).catch(() => null);
    if (!user) {
      return reply.code(401).send({ error: true, message: "Unauthorized" });
    }
    request.setDecorator("user", user);
  });

  /** The user's delegate state. 404 = no record and in no room. */
  fastify.get("/delegate/status/user", async function (request, reply) {
    const user = request.getDecorator<AuthUser>("user");
    let reg = await getRegistration(user.id);

    if (!reg) {
      reply.code(404);
      return { error: true, message: "No delegate record", isOwner: false, isMember: false };
    }

    let status: PayStatus = reg.payment_status;
    if (reg.kind === "solo") {
      reg = await syncSolo(reg);
      status = reg.payment_status;
    } else if (reg.room_id) {
      const group = await getGroup(reg.room_id);
      if (group) status = (await syncGroup(group)).payment_status;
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

  /** Room details for its owner and members. 404 = deleted. */
  fastify.get<{ Params: { roomId: string } }>("/delegate/status/room/:roomId", async function (request, reply) {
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

    const synced = await syncGroup(group);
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
  fastify.post("/delegate/register/self", async function (request) {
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

    const amount = (await hasConfirmedEvent(user.id)) ? DELEGATE_FEE_WITH_EVENTS : DELEGATE_FEE;
    const details = { name: body.name, email: user.email!, phone: body.phone, college: body.college };

    const existingUrl = reg
      ? await reusableLink(reg.payment_reference, reg.payment_status, reg.amount_paise, amount * 100)
      : "";
    if (existingUrl) {
      await check(
        supabase.from("delegate_registrations").update(details).eq("user_id", user.id),
        "Failed to update delegate details",
      );
      return { success: true, status: "pending", paymentUrl: existingUrl };
    }

    const link = await createLink({
      amount,
      purpose: "Technika Delegate Pass",
      user,
      name: body.name,
      phone: body.phone,
      returnUrl: returnUrl(body.callbackUrl, "/delegate-registration"),
      notes: { kind: "solo", user_id: user.id },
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
            payment_reference: link.linkId,
            amount_paise: amount * 100,
          },
          { onConflict: "user_id" },
        ),
        "Failed to save delegate registration",
      );
    } catch (error) {
      await CashfreeService.cancelLink(link.linkId);
      throw error;
    }

    return { success: true, status: "pending", paymentUrl: link.url };
  });

  /** Create a group room; the creator becomes its owner. */
  fastify.post("/delegate/create", async function (request) {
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
  fastify.post("/delegate/join", async function (request) {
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

    return { success: true, roomId: body.roomId };
  });

  /** Members leave before payment. Owners must delete the room instead. */
  fastify.delete("/delegate/leave", async function (request) {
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
    return { success: true, message: "Left the delegate room" };
  });

  /** Owner deletes the room; members are removed with it (FK cascade). */
  fastify.delete("/delegate/delete", async function (request) {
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
  fastify.post("/delegate/register/group", async function (request) {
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
    const amount = members.length * DELEGATE_FEE;

    const existingUrl = await reusableLink(synced.payment_reference, synced.payment_status, synced.amount_paise, amount * 100);
    if (existingUrl) return { success: true, status: "pending", paymentUrl: existingUrl };

    const link = await createLink({
      amount,
      purpose: `Technika Delegate Passes x${members.length}`,
      user,
      name: reg.name,
      phone: reg.phone,
      returnUrl: returnUrl(body.callbackUrl, "/delegate-group-registration"),
      notes: { kind: "group", room_id: group.room_id, members: String(members.length) },
    });

    try {
      await check(
        supabase
          .from("delegate_groups")
          .update({ payment_status: "pending", payment_reference: link.linkId, amount_paise: amount * 100 })
          .eq("room_id", group.room_id)
          .neq("payment_status", "confirmed"),
        "Failed to save room payment",
      );
    } catch (error) {
      await CashfreeService.cancelLink(link.linkId);
      throw error;
    }

    return { success: true, status: "pending", paymentUrl: link.url };
  });

  /**
   * Cashfree payment-link webhook. The payload is only used to find the link;
   * its status is always re-fetched from Cashfree, so a forged call can at
   * most trigger a harmless re-check.
   */
  fastify.post("/delegate/webhook", async function (request) {
    const data = (request.body as any)?.data ?? {};
    const linkId = String(data.link_id ?? data.order?.order_tags?.link_id ?? "");
    if (!linkId.startsWith(LINK_PREFIX)) return { success: true, message: "Ignored" };

    const { data: group } = await supabase
      .from("delegate_groups")
      .select("*")
      .eq("payment_reference", linkId)
      .maybeSingle();
    if (group) {
      await syncGroup(group);
      return { success: true };
    }

    const { data: reg } = await supabase
      .from("delegate_registrations")
      .select("*")
      .eq("payment_reference", linkId)
      .eq("kind", "solo")
      .maybeSingle();
    if (reg) await syncSolo(reg);

    return { success: true };
  });
};

export default delegate;
