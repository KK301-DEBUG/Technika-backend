/**
 * Delegate (solo + group) and accommodation flows on Eventrr. Real app,
 * `fetch` stubbed with an in-memory Supabase and Eventrr. Run: pnpm test
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";

process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = "http://supa.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
process.env.EVENTRR_API_URL = "http://eventrr.test";
process.env.EVENTRR_API_KEY = "ek_test";
process.env.EVENTRR_DELEGATE_EVENT_ID = "evt_delegate";
process.env.EVENTRR_ACCOMMODATION_EVENT_ID = "evt_stay";
process.env.EVENTRR_ALUMNI_EVENT_ID = "evt_alumni";
process.env.FRONT_END_BASE_URL = "https://technika.co";
delete process.env.SENTRY_DSN;

/* ── Fake Supabase ─────────────────────────────────────────────── */
type Row = Record<string, any>;
const users: Record<string, { id: string; email: string; email_confirmed_at?: string }> = {};
for (const n of ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m"]) {
  users[`tok-${n}`] = { id: `u-${n}`, email: `${n}@example.com` };
}
users["tok-bit"] = { id: "u-bit", email: "btech15001.24@bitmesra.ac.in", email_confirmed_at: "2026-12-19T00:00:00Z" };
users["tok-alum"] = { id: "u-alum", email: "alum@example.com" };

const tables: Record<string, Row[]> = {
  delegate_registrations: [],
  delegate_groups: [],
  accommodation_registrations: [],
  event_registrations: [],
  alumni_registrations: [{ id: "al-1", user_id: "u-alum", payment_status: "confirmed" }],
  profiles: [],
};
const uniqueKey: Record<string, string> = {
  delegate_registrations: "user_id",
  delegate_groups: "room_id",
  accommodation_registrations: "user_id",
};
let seq = 0;
const now = () => new Date(Date.now() + ++seq).toISOString();

function matches(row: Row, params: URLSearchParams) {
  for (const [col, expr] of params) {
    if (["select", "order", "limit", "columns", "on_conflict"].includes(col)) continue;
    const v = row[col];
    const [op, ...rest] = expr.split(".");
    const val = rest.join(".");
    if (op === "eq" && String(v) !== val) return false;
    if (op === "neq" && String(v) === val) return false;
    if (op === "in" && !val.slice(1, -1).split(",").includes(String(v))) return false;
    if (op === "gte" && !(String(v) >= val)) return false;
    if (op === "not" && expr === "not.is.null" && v == null) return false;
  }
  return true;
}

function supabaseFetch(url: URL, init: RequestInit): Response {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const headers = new Headers(init.headers);
  if (url.pathname === "/auth/v1/user") {
    const user = users[(headers.get("authorization") ?? "").slice(7)];
    return user ? json({ ...user, aud: "authenticated", role: "authenticated", user_metadata: {} }) : json({ msg: "bad jwt" }, 401);
  }
  const table = url.pathname.replace("/rest/v1/", "");
  assert.ok(tables[table], `unexpected table ${table}`);
  const method = init.method ?? "GET";
  const body = init.body ? JSON.parse(String(init.body)) : undefined;
  const key = uniqueKey[table];
  let out: Row[];
  if (method === "GET") {
    out = tables[table].filter((r) => matches(r, url.searchParams));
    const order = url.searchParams.get("order");
    if (order) {
      const [col, dir] = order.split(".");
      out.sort((x, y) => String(x[col] ?? "").localeCompare(String(y[col] ?? "")) * (dir === "desc" ? -1 : 1));
    }
    const limit = url.searchParams.get("limit");
    if (limit) out = out.slice(0, Number(limit));
  } else if (method === "POST") {
    const upsert = (headers.get("prefer") ?? "").includes("merge-duplicates");
    const existing = key && tables[table].find((r) => r[key] === body[key]);
    if (existing && upsert) {
      Object.assign(existing, body, { updated_at: now() });
      out = [existing];
    } else if (existing) {
      return json({ code: "23505", message: "duplicate key" }, 409);
    } else {
      const row = {
        id: `row-${++seq}`,
        payment_status: table.startsWith("delegate") ? "none" : "pending_payment",
        payment_reference: null,
        amount_paise: null,
        eventrr_booking_id: null,
        created_at: now(),
        registered_at: now(),
        updated_at: now(),
        ...body,
      };
      tables[table].push(row);
      out = [row];
    }
  } else if (method === "PATCH") {
    out = tables[table].filter((r) => matches(r, url.searchParams));
    out.forEach((r) => Object.assign(r, body, { updated_at: now() }));
  } else if (method === "DELETE") {
    out = tables[table].filter((r) => matches(r, url.searchParams));
    tables[table] = tables[table].filter((r) => !out.includes(r));
    if (table === "delegate_groups") {
      const rooms = new Set(out.map((r) => r.room_id)); // FK cascade
      tables.delegate_registrations = tables.delegate_registrations.filter((r) => !rooms.has(r.room_id));
    }
  } else throw new Error(`unexpected ${method}`);

  if ((headers.get("accept") ?? "").includes("vnd.pgrst.object")) {
    return out.length === 1 ? json(out[0]) : json({ code: "PGRST116", message: "not one row" }, 406);
  }
  return json(out);
}

/* ── Fake Eventrr ──────────────────────────────────────────────── */
const bookings = new Map<string, Row>();
const byIdem = new Map<string, string>();
/** Failures to simulate. */
const failPassesFor = new Set<string>();
const prices: Record<string, number> = { evt_delegate: 69900, evt_stay: 149900, evt_alumni: 149900 };

function eventrrFetch(url: URL, init: RequestInit): Response {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const method = init.method ?? "GET";
  let m = /^\/v1\/events\/([^/]+)\/bookings$/.exec(url.pathname);
  if (m && method === "POST") {
    const key = new Headers(init.headers).get("idempotency-key")!;
    if (byIdem.has(key)) return json(bookings.get(byIdem.get(key)!));
    const input = JSON.parse(String(init.body));
    const id = `bk_${++seq}`;
    const quantity = input.quantity ?? 1;
    const free = input.booking_type === "complimentary";
    if (free && failPassesFor.has(input.purchaser.email)) return json({ error: { code: "x", message: "down" } }, 503);
    const b = {
      id, event_id: m[1], status: free ? "paid" : "pending", quantity, booking_type: input.booking_type ?? "online",
      send_email: input.send_email, amount: free ? 0 : prices[m[1]] * quantity,
      metadata: input.metadata, purchaser: input.purchaser, callback_url: input.callback_url,
      payment_link: { url: `https://pay.test/${id}`, status: "created", expires_at: new Date(Date.now() + 7_200_000).toISOString() },
      tickets: free ? [{ id: `tkt_${id}_0`, qr: `QR-${id}-0` }] : [],
    };
    bookings.set(id, b);
    byIdem.set(key, id);
    return json(b, 201);
  }
  m = /^\/v1\/bookings\/([^/]+)(?:\/(sync|checkout|cancel))?$/.exec(url.pathname);
  const b = m && bookings.get(m[1]);
  if (!m || !b) return json({ error: { code: "x", message: "not found" } }, 404);
  if (m[2] === "sync" && b.status === "paid" && !b.tickets?.length) {
    b.tickets = Array.from({ length: b.quantity }, (_, i) => ({ id: `tkt_${b.id}_${i}`, qr: `QR-${b.id}-${i}` }));
  }
  if (m[2] === "cancel") {
    if (b.status !== "pending") return json({ error: { code: "x", message: "not pending" } }, 409);
    b.status = "cancelled";
  }
  return json(b);
}

const pay = (id: string) => {
  const b = bookings.get(id)!;
  b.status = "paid";
  b.tickets = Array.from({ length: b.quantity ?? 1 }, (_, i) => ({ id: `tkt_${id}_${i}`, qr: `QR-${id}-${i}` }));
};

/* ── Harness ───────────────────────────────────────────────────── */
const realFetch = globalThis.fetch;
let app: FastifyInstance;

before(async () => {
  globalThis.fetch = (async (input: any, init: RequestInit = {}) => {
    const req = input instanceof Request ? input : null;
    const url = new URL(req ? req.url : String(input));
    const merged: RequestInit = req
      ? { method: req.method, headers: req.headers, body: req.body ? await req.text() : undefined, ...init }
      : init;
    if (url.host === "supa.test") return supabaseFetch(url, merged);
    if (url.host === "eventrr.test") return eventrrFetch(url, merged);
    return realFetch(input, init);
  }) as typeof fetch;

  const { initializeSupabase } = await import("../src/lib/supabase");
  initializeSupabase();
  app = (await import("../src/app")).default;
  app.log.level = "silent";
  await app.ready();
});
after(async () => {
  await app.close();
  globalThis.fetch = realFetch;
});

const call = (tok: string, method: "GET" | "POST" | "DELETE", url: string, payload?: object) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${tok}` }, ...(payload && { payload }) });
const details = (n: string) => ({ name: `Person ${n.toUpperCase()}`, phone: "9876543210", college: "NIT Patna" });
const regOf = (tok: string) => tables.delegate_registrations.find((r) => r.user_id === users[tok].id);

/* ── Delegate: solo ────────────────────────────────────────────── */
test("solo pass: ₹699 Eventrr booking, resumed on retry, confirmed when paid", async () => {
  const r1 = await call("tok-a", "POST", "/delegate/register/self", { ...details("a"), callbackUrl: "https://technika.co/delegate-registration?x=1" });
  assert.equal(r1.statusCode, 200, r1.body);
  assert.equal(r1.json().status, "pending");
  const id = regOf("tok-a").payment_reference;
  const bk = bookings.get(id)!;
  assert.equal(bk.amount, 69900);
  assert.equal(bk.quantity, 1);
  assert.equal(bk.metadata.kind, "delegate");
  assert.equal(bk.purchaser.phone, "+919876543210");
  assert.equal(bk.callback_url, "https://technika.co/delegate-registration");
  assert.equal(r1.json().paymentUrl, bk.payment_link.url);

  const r2 = await call("tok-a", "POST", "/delegate/register/self", details("a"));
  assert.equal(regOf("tok-a").payment_reference, id, "same booking on retry");
  assert.equal(r2.json().paymentUrl, bk.payment_link.url);

  pay(id);
  const s = await call("tok-a", "GET", "/delegate/status/user");
  assert.equal(s.json().status, "confirmed");
  assert.equal(s.headers["cache-control"], "no-store");
  const r3 = await call("tok-a", "POST", "/delegate/register/self", details("a"));
  assert.equal(r3.json().status, "confirmed");
});

test("solo booking cancelled on Eventrr: a new booking is made", async () => {
  await call("tok-b", "POST", "/delegate/register/self", details("b"));
  const first = regOf("tok-b").payment_reference;
  bookings.get(first)!.status = "cancelled";
  const r = await call("tok-b", "POST", "/delegate/register/self", details("b"));
  assert.equal(r.statusCode, 200, r.body);
  assert.notEqual(regOf("tok-b").payment_reference, first);
});

test("BIT Patna students are refused", async () => {
  const r = await call("tok-bit", "POST", "/delegate/register/self", details("bit"));
  assert.equal(r.statusCode, 403);
});

/* ── Delegate: group ───────────────────────────────────────────── */
test("group room: one payment for everyone; roster change replaces it; paid confirms all", async () => {
  const created = await call("tok-c", "POST", "/delegate/create", details("c"));
  assert.equal(created.statusCode, 200, created.body);
  const roomId = created.json().roomId;

  // An unpaid solo booking is cancelled when its owner joins a room.
  await call("tok-d", "POST", "/delegate/register/self", details("d"));
  const soloBooking = regOf("tok-d").payment_reference;
  assert.equal((await call("tok-d", "POST", "/delegate/join", { ...details("d"), roomId })).statusCode, 200);
  assert.equal(bookings.get(soloBooking)!.status, "cancelled");

  const p1 = await call("tok-c", "POST", "/delegate/register/group", { callbackUrl: "https://technika.co/delegate-group-registration" });
  assert.equal(p1.statusCode, 200, p1.body);
  const first = tables.delegate_groups.find((g) => g.room_id === roomId)!.payment_reference;
  assert.equal(bookings.get(first)!.quantity, 2);
  assert.equal(bookings.get(first)!.metadata.members, "2");
  assert.equal(bookings.get(first)!.amount, 2 * 69900);

  // Members can't pay; same roster reuses the booking.
  assert.equal((await call("tok-d", "POST", "/delegate/register/group", {})).statusCode, 403);
  await call("tok-c", "POST", "/delegate/register/group", {});
  assert.equal(tables.delegate_groups.find((g) => g.room_id === roomId)!.payment_reference, first);

  // A new member cancels the pending booking; paying again books 3.
  assert.equal((await call("tok-e", "POST", "/delegate/join", { ...details("e"), roomId })).statusCode, 200);
  assert.equal(bookings.get(first)!.status, "cancelled");
  await call("tok-c", "POST", "/delegate/register/group", {});
  const second = tables.delegate_groups.find((g) => g.room_id === roomId)!.payment_reference;
  assert.equal(bookings.get(second)!.amount, 3 * 69900);

  pay(second);
  const room = await call("tok-e", "GET", `/delegate/status/room/${roomId}`);
  assert.equal(room.json().status, "confirmed");
  for (const tok of ["tok-c", "tok-d", "tok-e"]) assert.equal(regOf(tok).payment_status, "confirmed", tok);

  // Every member gets their own ticket, in room order (owner first).
  const qrs = [];
  for (const tok of ["tok-c", "tok-d", "tok-e"]) {
    const q = await call(tok, "GET", "/delegate/qr");
    assert.equal(q.statusCode, 200, q.body);
    qrs.push(q.json().qrData);
  }
  assert.deepEqual(qrs, [0, 1, 2].map((i) => `QR-${second}-${i}`));

  // Paid rooms are locked.
  assert.equal((await call("tok-f", "POST", "/delegate/join", { ...details("f"), roomId })).statusCode, 409);
  assert.equal((await call("tok-d", "DELETE", "/delegate/leave", { roomId })).statusCode, 409);
});

/** Runs `during` while the next Eventrr booking is being created. */
async function whileBooking<T>(during: () => Promise<unknown>, run: () => Promise<T>): Promise<T> {
  const inner = globalThis.fetch;
  let done = false;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!done && /\/v1\/events\/[^/]+\/bookings$/.test(url)) {
      done = true;
      await during();
    }
    return inner(input, init);
  }) as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = inner;
  }
}

const resetRooms = () => {
  tables.delegate_registrations = [];
  tables.delegate_groups = [];
};
const groupOf = (roomId: string) => tables.delegate_groups.find((g) => g.room_id === roomId)!;

test("joining while the owner starts paying cancels that booking; paying again covers everyone", async () => {
  resetRooms();
  const roomId = (await call("tok-a", "POST", "/delegate/create", details("a"))).json().roomId;
  const r = await whileBooking(
    async () => assert.equal((await call("tok-b", "POST", "/delegate/join", { ...details("b"), roomId })).statusCode, 200),
    () => call("tok-a", "POST", "/delegate/register/group", {}),
  );
  assert.equal(r.statusCode, 409, r.body);
  assert.equal(r.json().paymentUrl, undefined);
  assert.equal([...bookings.values()].at(-1)!.status, "cancelled");
  assert.equal(groupOf(roomId).payment_status, "none");

  assert.equal((await call("tok-a", "POST", "/delegate/register/group", {})).statusCode, 200);
  assert.equal(bookings.get(groupOf(roomId).payment_reference)!.amount, 2 * 69900);
});

test("leaving while the owner starts paying cancels that booking too", async () => {
  resetRooms();
  const roomId = (await call("tok-a", "POST", "/delegate/create", details("a"))).json().roomId;
  await call("tok-b", "POST", "/delegate/join", { ...details("b"), roomId });
  const r = await whileBooking(
    async () => assert.equal((await call("tok-b", "DELETE", "/delegate/leave", { roomId })).statusCode, 200),
    () => call("tok-a", "POST", "/delegate/register/group", {}),
  );
  assert.equal(r.statusCode, 409, r.body);
  assert.equal(groupOf(roomId).payment_status, "none");
});

test("a group payment never confirms more members than it paid for", async () => {
  resetRooms();
  const roomId = (await call("tok-a", "POST", "/delegate/create", details("a"))).json().roomId;
  await call("tok-a", "POST", "/delegate/register/group", {});
  const id = groupOf(roomId).payment_reference;
  tables.delegate_registrations.push({
    user_id: "u-b", kind: "group", room_id: roomId, role: "member", name: "B", email: "b@example.com",
    phone: "9876543210", college: "X", payment_status: "none", created_at: now(),
  });
  pay(id);
  const { applyDelegateBooking } = await import("../src/lib/delegate");
  assert.equal(await applyDelegateBooking(bookings.get(id) as any), "confirmed");
  assert.equal(regOf("tok-a")!.payment_status, "confirmed");
  assert.equal(regOf("tok-a")!.amount_paise, 69900);
  assert.equal(regOf("tok-b"), undefined); // free to register again
});

test("delegate routes are rate limited per user", async () => {
  const codes = [];
  for (let i = 0; i < 11; i++) codes.push((await call("tok-m", "POST", "/delegate/join", {})).statusCode);
  assert.deepEqual(codes, [...Array(10).fill(400), 429]);
  assert.equal((await call("tok-l", "POST", "/delegate/join", {})).statusCode, 400);
});

test("a paid booking is never cancelled by a roster change", async () => {
  const roomId = (await call("tok-f", "POST", "/delegate/create", details("f"))).json().roomId;
  await call("tok-f", "POST", "/delegate/register/group", {});
  const id = tables.delegate_groups.find((g) => g.room_id === roomId)!.payment_reference;
  pay(id); // paid, but we haven't synced yet
  const r = await call("tok-g", "POST", "/delegate/join", { ...details("g"), roomId });
  assert.equal(r.statusCode, 409);
  assert.equal(bookings.get(id)!.status, "paid");
  assert.equal(regOf("tok-f").payment_status, "confirmed");
});

test("rooms hold at most 10 delegates (Eventrr booking limit)", async () => {
  const roomId = (await call("tok-h", "POST", "/delegate/create", details("h"))).json().roomId;
  // Pad the room with 9 members directly.
  for (let i = 0; i < 9; i++) {
    tables.delegate_registrations.push({
      user_id: `pad-${i}`, kind: "group", room_id: roomId, role: "member", name: "Pad", email: `p${i}@x.com`,
      phone: "9876543210", college: "X", payment_status: "none", created_at: now(),
    });
  }
  const r = await call("tok-i", "POST", "/delegate/join", { ...details("i"), roomId });
  assert.equal(r.statusCode, 409);
  assert.match(r.json().message, /full/);
});

test("webhook-style apply confirms a solo pass by booking id", async () => {
  const { applyDelegateBooking } = await import("../src/lib/delegate");
  await call("tok-j", "POST", "/delegate/register/self", details("j"));
  const id = regOf("tok-j").payment_reference;
  pay(id);
  assert.equal(await applyDelegateBooking(bookings.get(id) as any), "confirmed");
  assert.equal(regOf("tok-j").payment_status, "confirmed");
  assert.equal(await applyDelegateBooking({ ...bookings.get(id), id: "bk_unknown" } as any), null);
});

test("reconcile confirms pending delegate bookings without a webhook", async () => {
  const { reconcilePendingDelegates } = await import("../src/lib/delegate");
  const { eventrr } = await import("../src/lib/eventrr");
  await call("tok-k", "POST", "/delegate/register/self", details("k"));
  pay(regOf("tok-k").payment_reference);
  const { changed } = await reconcilePendingDelegates(eventrr.syncBooking);
  assert.ok(changed >= 1);
  assert.equal(regOf("tok-k").payment_status, "confirmed");
});

/* ── Accommodation ─────────────────────────────────────────────── */
const stay = { name: "Liam L", phone: "9876543210", college: "IIT Patna", preferences: "Ground floor" };
const stayOf = (tok: string) => tables.accommodation_registrations.find((r) => r.user_id === users[tok].id);

test("accommodation: ₹1,499 booking, resumed on retry, confirmed + QR when paid", async () => {
  const r1 = await call("tok-l", "POST", "/accommodation/register", stay);
  assert.equal(r1.statusCode, 200, r1.body);
  assert.equal(r1.json().status, "pending_payment");
  const bk = bookings.get(r1.json().bookingId)!;
  assert.equal(bk.amount, 149900);
  assert.equal(bk.metadata.kind, "accommodation");
  assert.equal(bk.callback_url, "https://technika.co/accommodation");
  assert.equal(stayOf("tok-l").preferences, "Ground floor");

  const r2 = await call("tok-l", "POST", "/accommodation/register", stay);
  assert.equal(r2.json().bookingId, bk.id);

  pay(bk.id);
  const s = await call("tok-l", "GET", "/accommodation/status");
  assert.equal(s.json().status, "confirmed");
  assert.equal(s.json().details.college, "IIT Patna");
  const q = await call("tok-l", "GET", "/accommodation/qr");
  assert.equal(q.json().qrData, `QR-${bk.id}-0`);
});

test("accommodation is refused for BIT Patna students and paid alumni", async () => {
  assert.equal((await call("tok-bit", "POST", "/accommodation/register", stay)).statusCode, 403);
  assert.equal((await call("tok-alum", "POST", "/accommodation/register", stay)).statusCode, 403);
  assert.equal((await call("tok-m", "GET", "/accommodation/status")).statusCode, 404);
});

/* ── Cross-pass rules (2K25) ───────────────────────────────────── */
test("paid alumni can't buy a delegate pass; the status says why", async () => {
  const r = await call("tok-alum", "POST", "/delegate/register/self", details("alum"));
  assert.equal(r.statusCode, 403);
  assert.match(r.json().message, /alumni pass/);
  assert.equal((await call("tok-alum", "POST", "/delegate/create", details("alum"))).statusCode, 403);
  const s = await call("tok-alum", "GET", "/delegate/status/user");
  assert.equal(s.statusCode, 404);
  assert.match(s.json().blocked, /alumni pass/);
  assert.equal((await call("tok-m", "GET", "/delegate/status/user")).json().blocked, undefined);
});

test("paid delegates can't buy an alumni pass; the status says why", async () => {
  // tok-a holds a paid solo pass (first test).
  const r = await call("tok-a", "POST", "/alumni/register", { name: "Person A", phone: "9876543210", yearOfPassing: "2015", size: "M" });
  assert.equal(r.statusCode, 403);
  assert.match(r.json().message, /delegate pass/);
  const s = await call("tok-a", "GET", "/alumni/status");
  assert.match(s.json().blocked, /delegate pass/);
});

test("accommodation status explains a block before the form is filled", async () => {
  const s = await call("tok-alum", "GET", "/accommodation/status");
  assert.equal(s.statusCode, 404);
  assert.match(s.json().blocked, /alumni pass/);
  assert.match((await call("tok-bit", "GET", "/accommodation/status")).json().blocked, /BIT Patna/);
});

test("delegate QR needs a paid pass", async () => {
  assert.equal((await call("tok-b", "GET", "/delegate/qr")).statusCode, 403);
  const q = await call("tok-a", "GET", "/delegate/qr");
  assert.equal(q.statusCode, 200, q.body);
  assert.match(q.json().qrData, /^QR-/);
});

/** A room of `size` people, owned by tok-a. */
async function fillRoom(size: number) {
  resetRooms();
  const roomId = (await call("tok-a", "POST", "/delegate/create", details("a"))).json().roomId;
  for (let i = 1; i < size; i++) {
    tables.delegate_registrations.push({
      user_id: `g-${i}`, kind: "group", room_id: roomId, role: "member", name: `Guest ${i}`, email: `g${i}@example.com`,
      phone: "9876543210", college: "X", payment_status: "none", created_at: now(),
    });
  }
  return roomId;
}
const passesOf = (paid: string) => [...bookings.values()].filter((b) => b.metadata.paid_booking === paid);

test("4 + 1: every 5th pass is free", async () => {
  const { payableCount } = await import("../src/lib/delegate");
  assert.deepEqual([1, 2, 3, 4, 5, 6, 9, 10].map(payableCount), [1, 2, 3, 4, 4, 5, 8, 8]);
});

test("a room of 5 pays for 4 tickets; the 5th pass is issued free, once", async () => {
  const roomId = await fillRoom(4);
  users["tok-fifth"] = { id: "u-fifth", email: "fifth@example.com" };
  assert.equal((await call("tok-fifth", "POST", "/delegate/join", { ...details("z"), roomId })).statusCode, 200);
  const r = await call("tok-a", "POST", "/delegate/register/group", {});
  assert.equal(r.statusCode, 200, r.body);
  assert.ok(r.json().paymentUrl);
  const id = groupOf(roomId).payment_reference;
  assert.equal(bookings.get(id)!.quantity, 4);
  assert.equal(bookings.get(id)!.amount, 4 * 69900);
  assert.equal(passesOf(id).length, 0); // nothing before payment

  pay(id);
  // Eventrr hiccup: the room stays pending and the next check finishes it.
  const { applyDelegateBooking } = await import("../src/lib/delegate");
  failPassesFor.add("fifth@example.com");
  await assert.rejects(applyDelegateBooking(bookings.get(id) as any));
  assert.equal(groupOf(roomId).payment_status, "pending");
  failPassesFor.clear();
  await applyDelegateBooking(bookings.get(id) as any);
  await applyDelegateBooking(bookings.get(id) as any);

  assert.equal(groupOf(roomId).payment_status, "confirmed");
  const members = tables.delegate_registrations.filter((x) => x.room_id === roomId);
  assert.equal(members.length, 5);
  assert.ok(members.every((x) => x.payment_status === "confirmed"));
  // 4 paid tickets + 1 free one: exactly one each.
  assert.equal(members.filter((x) => x.payment_reference === id).length, 4);
  const free = passesOf(id);
  assert.deepEqual(free.map((b) => [b.purchaser.email, b.quantity, b.send_email]), [["fifth@example.com", 1, true]]);
  assert.equal((await call("tok-a", "GET", "/delegate/qr")).json().qrData, `QR-${id}-0`);
  assert.equal((await call("tok-fifth", "GET", "/delegate/qr")).json().qrData, `QR-${free[0].id}-0`);
});

test("a room of 10 pays for 8", async () => {
  const roomId = await fillRoom(10);
  assert.equal((await call("tok-a", "POST", "/delegate/register/group", {})).statusCode, 200);
  const id = groupOf(roomId).payment_reference;
  assert.equal(bookings.get(id)!.amount, 8 * 69900);
  pay(id);
  const { applyDelegateBooking } = await import("../src/lib/delegate");
  await applyDelegateBooking(bookings.get(id) as any);
  assert.equal(passesOf(id).length, 2);
  assert.equal(tables.delegate_registrations.filter((x) => x.room_id === roomId && x.payment_status === "confirmed").length, 10);
});
