/**
 * Event registration tests. Real app, `fetch` stubbed with an in-memory
 * Supabase and Eventrr. Run: pnpm test
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";

process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = "http://supa.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
process.env.EVENTRR_API_URL = "http://eventrr.test";
process.env.EVENTRR_API_KEY = "ek_test";
process.env.EVENTRR_EVENT_IDS = JSON.stringify({ 2: "evt_cp", 17: "evt_solo", 31: "free", 5: "evt_paused", bad: "x" });
process.env.FRONT_END_BASE_URL = "https://technika.co";
delete process.env.SENTRY_DSN;

/* ── Fake Supabase ─────────────────────────────────────────────── */
type Row = Record<string, any>;
const users: Record<string, { id: string; email: string }> = {
  "tok-a": { id: "u-a", email: "alice@example.com" },
  "tok-b": { id: "u-b", email: "bob@example.com" },
  "tok-bit": { id: "u-bit", email: "btech15001.24@bitmesra.ac.in" },
  "tok-p": { id: "u-p", email: "pat@example.com" },
};
const tables: Record<string, Row[]> = { event_registrations: [], profiles: [{ id: "u-p", is_bit: true }], alumni_registrations: [] };
let seq = 0;

function matches(row: Row, params: URLSearchParams) {
  for (const [col, expr] of params) {
    if (["select", "order", "limit", "columns"].includes(col)) continue;
    const v = row[col];
    const [op, ...rest] = expr.split(".");
    const val = rest.join(".");
    if (op === "eq" && String(v) !== val) return false;
    if (op === "neq" && String(v) === val) return false;
    if (op === "gt" && !(Number(v) > Number(val))) return false;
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
    const limit = url.searchParams.get("limit");
    if (limit) out = out.slice(0, Number(limit));
  } else if (method === "POST") {
    const row = { id: `row-${++seq}`, registered_at: new Date().toISOString(), eventrr_booking_id: null, amount_paise: 0, members: [], ...body };
    if (rows.some((r) => r.user_id === row.user_id && r.event_id === row.event_id)) {
      return json({ code: "23505", message: "duplicate key" }, 409);
    }
    rows.push(row);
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
const prices: Record<string, number> = { evt_cp: 19900, evt_solo: 14900, evt_paused: 49900 };

function eventrrFetch(url: URL, init: RequestInit): Response {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const method = init.method ?? "GET";
  const p = url.pathname;

  let m = /^\/v1\/events\/([^/]+)$/.exec(p);
  if (m && method === "GET") {
    return json({ id: m[1], name: m[1], ticket_price: prices[m[1]], status: m[1] === "evt_paused" ? "paused" : "active" });
  }
  m = /^\/v1\/events\/([^/]+)\/bookings$/.exec(p);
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
  m = /^\/v1\/bookings\/([^/]+)(?:\/(sync|checkout|cancel))?$/.exec(p);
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

const body = { name: "Alice A", phone: "9876543210", college: "NIT Patna" };
const register = (tok: string, b: object) =>
  app.inject({ method: "POST", url: "/event/register", headers: { authorization: `Bearer ${tok}` }, payload: b });
const rowOf = (tok: string, eventId: number) =>
  tables.event_registrations.find((r) => r.user_id === users[tok].id && r.event_id === eventId);

test("/event/open is public and lists only configured, active events with prices", async () => {
  const r = await app.inject({ url: "/event/open" });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json().events, { 2: { price: 199 }, 17: { price: 149 }, 31: { price: 0 } });
});

test("closed events are refused; auth is required", async () => {
  assert.equal((await app.inject({ method: "POST", url: "/event/register", payload: { ...body, eventId: 2 } })).statusCode, 401);
  assert.equal((await register("tok-a", { ...body, eventId: 1 })).statusCode, 404);
  assert.equal((await register("tok-a", { ...body, eventId: 2, phone: "12" })).statusCode, 400);
});

test("paid event: booking + payment link, resumed on retry, confirmed once paid", async () => {
  const r1 = await register("tok-a", { ...body, eventId: 2, teamName: "Bits", members: ["Bob B"] });
  assert.equal(r1.statusCode, 200, r1.body);
  assert.equal(r1.json().status, "pending_payment");
  const bk = bookings.get(r1.json().bookingId)!;
  assert.equal(bk.purchaser.email, "alice@example.com");
  assert.equal(bk.purchaser.phone, "+919876543210");
  assert.equal(bk.metadata.kind, "event");
  assert.equal(bk.metadata.event_id, "2");
  assert.equal(bk.callback_url, "https://technika.co/events?registered=2");
  assert.equal(rowOf("tok-a", 2).amount_paise, 19900);
  assert.deepEqual(rowOf("tok-a", 2).members, ["Bob B"]);

  const r2 = await register("tok-a", { ...body, eventId: 2 });
  assert.equal(r2.json().bookingId, bk.id, "same booking on retry");

  bk.status = "paid";
  const s = await app.inject({ url: "/event/status/2", headers: { authorization: "Bearer tok-a" } });
  assert.equal(s.json().status, "confirmed");
  assert.equal(s.headers["cache-control"], "no-store");
  const reg = await app.inject({ url: "/event/registered", headers: { authorization: "Bearer tok-a" } });
  assert.deepEqual(reg.json().events, { 2: "confirmed" });

});

test("a second event is a separate registration", async () => {
  const r = await register("tok-a", { ...body, eventId: 17 });
  assert.equal(r.json().status, "pending_payment");
  assert.equal(tables.event_registrations.filter((x) => x.user_id === "u-a").length, 2);
});

test("free event: confirmed at once, no booking", async () => {
  const before = bookings.size;
  const r = await register("tok-b", { ...body, name: "Bob B", eventId: 31 });
  assert.equal(r.json().status, "confirmed");
  assert.equal(bookings.size, before);
});

test("BIT Patna students (email or profiles.is_bit) register for paid events free", async () => {
  for (const tok of ["tok-bit", "tok-p"]) {
    const r = await register(tok, { ...body, eventId: 2 });
    assert.equal(r.json().status, "confirmed", tok);
    assert.equal(rowOf(tok, 2).amount_paise, 0);
    assert.equal(rowOf(tok, 2).eventrr_booking_id, null);
  }
});

test("webhook-style apply confirms by booking id and never downgrades", async () => {
  const { applyEventBooking } = await import("../src/lib/events");
  const id = rowOf("tok-a", 17).eventrr_booking_id;
  const b = bookings.get(id)!;
  b.status = "paid";
  await applyEventBooking(b as any);
  assert.equal(rowOf("tok-a", 17).status, "confirmed");
  await applyEventBooking({ ...b, status: "cancelled" } as any);
  assert.equal(rowOf("tok-a", 17).status, "confirmed");
});
