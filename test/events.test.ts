/**
 * Event registration: verified BIT free, pass holders free for solo events,
 * everyone else pays through Eventrr. Real app, `fetch` stubbed with an
 * in-memory Supabase and Eventrr. Run: pnpm test
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";

process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = "http://supa.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
process.env.EVENTRR_API_URL = "http://eventrr.test";
process.env.EVENTRR_API_KEY = "ek_test";
process.env.EVENTRR_EVENT_IDS = JSON.stringify({
  "robo-war": "evt_rw", "solo-saga": "evt_solo", "escape-room": "evt_paused", "not-an-event": "evt_x",
});
process.env.FRONT_END_BASE_URL = "https://technika.co";
delete process.env.SENTRY_DSN;

/* ── Fake Supabase ─────────────────────────────────────────────── */
type Row = Record<string, any>;
const users: Record<string, { id: string; email: string; email_confirmed_at?: string }> = {
  "tok-bit": { id: "u-bit", email: "btech15001.24@bitmesra.ac.in", email_confirmed_at: "2026-12-19T00:00:00Z" },
  "tok-unverified-bit": { id: "u-unverified-bit", email: "15002.24@bitmesra.ac.in" },
  "tok-flag": { id: "u-flag", email: "flag@example.com" }, // profiles.is_bit
  "tok-alum": { id: "u-alum", email: "alum@example.com" },
  "tok-del": { id: "u-del", email: "del@example.com" },
  "tok-pending": { id: "u-pending", email: "pending@example.com" },
  "tok-none": { id: "u-none", email: "none@example.com" },
  "tok-late": { id: "u-late", email: "late@example.com" },
};
const tables: Record<string, Row[]> = {
  event_registrations: [],
  profiles: [
    { id: "u-flag", is_bit: true },
    { id: "u-bit", full_name: " Bittu B ", phone: "+91 98765 43210" },
  ],
  alumni_registrations: [{ user_id: "u-alum", payment_status: "confirmed" }],
  delegate_registrations: [
    { user_id: "u-del", payment_status: "confirmed" },
    { user_id: "u-pending", payment_status: "pending" },
  ],
};
let seq = 0;

function matches(row: Row, params: URLSearchParams) {
  for (const [col, expr] of params) {
    if (["select", "order", "limit", "columns", "on_conflict"].includes(col)) continue;
    const v = row[col];
    const [op, ...rest] = expr.split(".");
    const val = rest.join(".");
    if (op === "eq" && String(v) !== val) return false;
    if (op === "neq" && String(v) === val) return false;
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
  const rows = tables[table];
  assert.ok(rows, `unexpected table ${table}`);
  const method = init.method ?? "GET";
  const body = init.body ? JSON.parse(String(init.body)) : undefined;
  let out: Row[];
  if (method === "GET") {
    out = rows.filter((r) => matches(r, url.searchParams));
  } else if (method === "POST") {
    const existing = rows.find((r) => r.user_id === body.user_id && r.event_slug === body.event_slug);
    if (existing && !url.searchParams.get("on_conflict")) return json({ code: "23505", message: "duplicate key" }, 409);
    if (existing) Object.assign(existing, body);
    const row = existing ?? { id: `row-${++seq}`, registered_at: new Date().toISOString(), eventrr_booking_id: null, amount_paise: 0, ...body };
    if (!existing) rows.push(row);
    out = [row];
  } else if (method === "PATCH") {
    out = rows.filter((r) => matches(r, url.searchParams));
    out.forEach((r) => Object.assign(r, body));
  } else if (method === "DELETE") {
    out = rows.filter((r) => matches(r, url.searchParams));
    tables[table] = rows.filter((r) => !out.includes(r));
  } else throw new Error(`unexpected ${method}`);
  if ((headers.get("accept") ?? "").includes("vnd.pgrst.object")) {
    return out.length === 1 ? json(out[0]) : json({ code: "PGRST116", message: "not one row" }, 406);
  }
  return json(out);
}

/* ── Fake Eventrr ──────────────────────────────────────────────── */
const bookings = new Map<string, Row>();
const byIdem = new Map<string, string>();
const prices: Record<string, number> = { evt_rw: 19900, evt_solo: 14900, evt_paused: 14900 };

function eventrrFetch(url: URL, init: RequestInit): Response {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const method = init.method ?? "GET";
  let m = /^\/v1\/events\/([^/]+)$/.exec(url.pathname);
  if (m && method === "GET") {
    return json({ id: m[1], name: m[1], ticket_price: prices[m[1]], status: m[1] === "evt_paused" ? "paused" : "active" });
  }
  m = /^\/v1\/events\/([^/]+)\/bookings$/.exec(url.pathname);
  if (m && method === "POST") {
    const key = new Headers(init.headers).get("idempotency-key")!;
    if (byIdem.has(key)) return json(bookings.get(byIdem.get(key)!));
    const input = JSON.parse(String(init.body));
    const id = `bk_${++seq}`;
    const b = {
      id, event_id: m[1], status: "pending", amount: prices[m[1]], reference_id: input.reference_id, metadata: input.metadata,
      purchaser: input.purchaser, callback_url: input.callback_url,
      payment_link: { url: `https://pay.test/${id}`, status: "created", expires_at: new Date(Date.now() + 7_200_000).toISOString() },
    };
    bookings.set(id, b);
    byIdem.set(key, id);
    return json(b, 201);
  }
  m = /^\/v1\/bookings\/([^/]+)(?:\/(sync|checkout|cancel))?$/.exec(url.pathname);
  const b = m && bookings.get(m[1]);
  if (!m || !b) return json({ error: { code: "x", message: "not found" } }, 404);
  if (m[2] === "cancel") b.status = "cancelled";
  return json(b);
}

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

const call = (tok: string, method: "GET" | "POST", url: string, payload?: object) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${tok}` }, ...(payload && { payload }) });
const register = (tok: string, slug: string, payload?: object) => call(tok, "POST", `/event/${slug}/register`, payload);
const rowOf = (tok: string, slug: string) =>
  tables.event_registrations.find((r) => r.user_id === users[tok].id && r.event_slug === slug);
const details = { name: "Alice A", phone: "98765 43210" };

test("registration-status: fees per user (BIT all free, pass solo free, others pay)", async () => {
  const status = async (tok: string) => {
    const r = await call(tok, "GET", "/event/registration-status");
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.headers["cache-control"], "no-store");
    return r.json();
  };
  for (const tok of ["tok-bit", "tok-flag"]) {
    const s = await status(tok);
    assert.equal(s.access, "all");
    assert.equal(s.eligible, true);
    assert.equal(s.fees["robo-war"], 0);
    assert.equal(s.fees["poetry"], 0);
    assert.equal(Object.keys(s.fees).length, 38);
  }
  for (const tok of ["tok-alum", "tok-del"]) {
    const s = await status(tok);
    assert.equal(s.access, "solo");
    assert.equal(s.eligible, true);
    assert.equal(s.fees["solo-saga"], 0); // solo: free
    assert.equal(s.fees["poetry"], 0); // solo, no fee set: free
    assert.equal(s.fees["robo-war"], 199); // team: pays
    assert.equal(s.fees["robo-soccer"], undefined); // team, no fee set: closed
  }
  for (const tok of ["tok-unverified-bit", "tok-pending", "tok-none"]) {
    const s = await status(tok);
    assert.equal(s.access, null);
    assert.equal(s.eligible, false);
    // Paused on Eventrr = closed; unknown slugs in the config are ignored.
    assert.deepEqual(s.fees, { "robo-war": 199, "solo-saga": 149 });
    assert.deepEqual(s.events, {});
  }
});

test("free registrations: BIT any event, pass holders solo events; idempotent", async () => {
  assert.equal((await register("tok-bit", "robo-war")).json().status, "confirmed");
  assert.equal((await register("tok-bit", "robo-war")).json().status, "confirmed");
  assert.equal((await register("tok-bit", "robo-soccer")).json().status, "confirmed");
  assert.equal(tables.event_registrations.filter((r) => r.user_id === "u-bit").length, 2);
  assert.equal(rowOf("tok-bit", "robo-war").amount_paise, 0);
  // Name + phone come from the signup profile; without one it still registers.
  assert.equal(rowOf("tok-bit", "robo-war").name, "Bittu B");
  assert.equal(rowOf("tok-bit", "robo-war").phone, "919876543210");

  assert.equal((await register("tok-del", "solo-saga")).json().status, "confirmed");
  assert.equal((await register("tok-alum", "poetry")).json().status, "confirmed");
  assert.equal([...bookings.values()].length, 0, "no Eventrr booking for free registrations");

  const listed = await call("tok-bit", "GET", "/event/registered");
  assert.deepEqual(listed.json().events, { "robo-war": "confirmed", "robo-soccer": "confirmed" });
});

test("paid event: details required, payment link, resumed on retry, confirmed once paid", async () => {
  assert.equal((await register("tok-none", "robo-war")).statusCode, 400);
  assert.equal((await register("tok-none", "robo-war", { ...details, phone: "12" })).statusCode, 400);

  const r1 = await register("tok-none", "robo-war", details);
  assert.equal(r1.statusCode, 200, r1.body);
  assert.equal(r1.json().status, "pending_payment");
  const row = rowOf("tok-none", "robo-war");
  const bk = bookings.get(row.eventrr_booking_id)!;
  assert.equal(r1.json().paymentUrl, `https://pay.test/${bk.id}`);
  assert.equal(bk.event_id, "evt_rw");
  assert.equal(bk.purchaser.email, "none@example.com");
  assert.equal(bk.purchaser.phone, "+919876543210");
  assert.deepEqual(bk.metadata, { kind: "event", user_id: "u-none", event_slug: "robo-war" });
  assert.equal(bk.callback_url, "https://technika.co/events?registered=robo-war");
  assert.equal(row.amount_paise, 19900);

  // Retry, even without details: same booking, same link.
  const r2 = await register("tok-none", "robo-war");
  assert.equal(r2.json().paymentUrl, r1.json().paymentUrl);
  assert.equal(bookings.size, 1);

  // Paid: the status read re-checks Eventrr and shows it as registered.
  bk.status = "paid";
  const s = await call("tok-none", "GET", "/event/registration-status");
  assert.equal(s.json().events["robo-war"], "confirmed");
  assert.equal((await register("tok-none", "robo-war")).json().status, "confirmed");
  assert.equal(bookings.size, 1);
});

test("pass holders pay for team events; unverified BIT, closed events and bad requests pay or are refused", async () => {
  const r = await register("tok-del", "robo-war", details);
  assert.equal(r.json().status, "pending_payment");
  assert.equal((await register("tok-del", "robo-soccer", details)).statusCode, 403); // team, no fee
  assert.equal((await register("tok-alum", "robo-war", details)).json().status, "pending_payment"); // alumni also pays for team events
  assert.equal((await register("tok-unverified-bit", "robo-war", details)).json().status, "pending_payment");
  assert.equal((await register("tok-unverified-bit", "robo-soccer", details)).statusCode, 403); // unverified BIT, no fee set
  assert.equal((await register("tok-none", "escape-room", details)).statusCode, 403); // paused
  assert.equal((await register("tok-pending", "poetry")).statusCode, 403); // unpaid pass
  assert.equal((await register("tok-bit", "not-an-event")).statusCode, 404);
  assert.equal((await app.inject({ method: "POST", url: "/event/robo-war/register" })).statusCode, 401);
  assert.equal((await app.inject({ url: "/event/registration-status" })).statusCode, 401);
});

test("cancelled booking starts over; a pending booking is dropped once the event is free", async () => {
  await register("tok-late", "solo-saga", details);
  const first = rowOf("tok-late", "solo-saga");
  bookings.get(first.eventrr_booking_id)!.status = "cancelled";
  const r = await register("tok-late", "solo-saga", details);
  assert.equal(r.json().status, "pending_payment");
  const second = rowOf("tok-late", "solo-saga");
  assert.notEqual(second.id, first.id);
  assert.notEqual(second.eventrr_booking_id, first.eventrr_booking_id);

  // Buys a delegate pass meanwhile: solo events become free, the unpaid booking is cancelled.
  tables.delegate_registrations.push({ user_id: "u-late", payment_status: "confirmed" });
  assert.equal((await register("tok-late", "solo-saga")).json().status, "confirmed");
  assert.equal(bookings.get(second.eventrr_booking_id)!.status, "cancelled");
  assert.equal(rowOf("tok-late", "solo-saga").amount_paise, 0);
});

test("webhook-style apply confirms by booking id and never downgrades", async () => {
  const { applyEventBooking } = await import("../src/lib/events");
  await register("tok-pending", "robo-war", details);
  const row = rowOf("tok-pending", "robo-war");
  const bk = bookings.get(row.eventrr_booking_id)!;
  assert.equal(await applyEventBooking({ ...bk, status: "paid" } as any), "confirmed");
  assert.equal(row.status, "confirmed");
  await applyEventBooking({ ...bk, status: "cancelled" } as any);
  assert.equal(row.status, "confirmed");
});
