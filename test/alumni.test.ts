/**
 * Alumni flow tests. Runs the real app with `fetch` stubbed: an in-memory
 * Supabase (auth + PostgREST) and an in-memory Eventrr.
 * Run: pnpm test
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";

process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = "http://supa.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
process.env.EVENTRR_API_URL = "http://eventrr.test";
process.env.EVENTRR_API_KEY = "ek_test";
process.env.EVENTRR_ALUMNI_EVENT_ID = "evt_alumni";
process.env.FRONT_END_BASE_URL = "https://technika.co";
delete process.env.SENTRY_DSN;

/* ── Fake Supabase ─────────────────────────────────────────────── */
type Row = Record<string, any>;
const users: Record<string, { id: string; email: string; email_confirmed_at?: string }> = {
  "tok-a": { id: "00000000-0000-0000-0000-00000000000a", email: "alice@example.com" },
  "tok-b": { id: "00000000-0000-0000-0000-00000000000b", email: "bob@example.com" },
  "tok-c": { id: "00000000-0000-0000-0000-00000000000c", email: "carol@example.com" },
  "tok-d": { id: "00000000-0000-0000-0000-00000000000d", email: "dave@example.com" },
  "tok-e": { id: "00000000-0000-0000-0000-00000000000e", email: "eve@example.com" },
};
const eventRows: Row[] = [];
const delegateRows: Row[] = [];
let rows: Row[] = [];
let dbFailNext = false;
let seq = 0;

function matches(row: Row, params: URLSearchParams) {
  for (const [col, expr] of params) {
    if (["select", "order", "limit", "columns"].includes(col)) continue;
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
  if (url.pathname === "/rest/v1/event_registrations") {
    assert.equal(init.method, "GET");
    return json(eventRows.filter((row) => matches(row, url.searchParams)));
  }
  if (url.pathname.startsWith("/rest/v1/rpc/")) {
    const { registrant_id, published_event_id, verified_bit_student } = JSON.parse(String(init.body));
    const alumni = rows.find((row) => row.user_id === registrant_id);
    const delegate = delegateRows.find((row) => row.user_id === registrant_id);
    const delegateStatus = delegate?.kind === "group" ? delegate.delegate_groups?.payment_status : delegate?.payment_status;
    const eligible = verified_bit_student || alumni?.payment_status === "confirmed" || delegateStatus === "confirmed";
    const registrations = eventRows.filter((row) => row.user_id === registrant_id);
    if (url.pathname.endsWith("/get_free_event_registration_status")) {
      return json({ eligible, events: Object.fromEntries(registrations.map((row) => [row.event_id, row.status])) });
    }

    assert.ok(url.pathname.endsWith("/register_free_event"));
    if (eligible && !registrations.some((row) => row.event_id === published_event_id)) {
      eventRows.push({ user_id: registrant_id, event_id: published_event_id, status: "confirmed" });
    }
    return json(eligible);
  }
  assert.equal(url.pathname, "/rest/v1/alumni_registrations");
  if (dbFailNext) {
    dbFailNext = false;
    return json({ code: "XX000", message: "relation secret_internal_table does not exist", details: null, hint: null }, 400);
  }
  const method = init.method ?? "GET";
  const body = init.body ? JSON.parse(String(init.body)) : undefined;
  let out: Row[];
  if (method === "GET") {
    out = rows.filter((r) => matches(r, url.searchParams));
    const order = url.searchParams.get("order");
    if (order) {
      const [col, dir] = order.split(".");
      out.sort((x, y) => (x[col] ?? "").localeCompare(y[col] ?? "") * (dir === "desc" ? -1 : 1));
    }
    const limit = url.searchParams.get("limit");
    if (limit) out = out.slice(0, Number(limit));
  } else if (method === "POST") {
    const row = {
      id: `row-${++seq}`,
      registered_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      eventrr_booking_id: null,
      ...body,
    };
    if (rows.some((r) => r.user_id === row.user_id)) return json({ code: "23505", message: "duplicate key" }, 409);
    rows.push(row);
    out = [row];
  } else if (method === "PATCH") {
    out = rows.filter((r) => matches(r, url.searchParams));
    out.forEach((r) => Object.assign(r, body));
  } else if (method === "DELETE") {
    out = rows.filter((r) => matches(r, url.searchParams));
    rows = rows.filter((r) => !out.includes(r));
  } else throw new Error(`unexpected ${method}`);

  if ((headers.get("accept") ?? "").includes("vnd.pgrst.object")) {
    return out.length === 1 ? json(out[0]) : json({ code: "PGRST116", message: "not one row" }, 406);
  }
  return json(out);
}

/* ── Fake Eventrr ──────────────────────────────────────────────── */
type B = Record<string, any>;
const bookings = new Map<string, B>();
const byIdem = new Map<string, string>();
const calls: string[] = [];
const eventrrBehaviour = { checkoutFails: new Set<string>(), syncFails: new Set<string>() };

const link = (minutes = 120) => ({
  url: `https://pay.test/${++seq}`,
  status: "created",
  expires_at: new Date(Date.now() + minutes * 60_000).toISOString(),
});

function eventrrFetch(url: URL, init: RequestInit): Response {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const err = (status: number, message: string) => json({ error: { code: "x", message, request_id: "req_1" } }, status);
  const method = init.method ?? "GET";
  const p = url.pathname;
  calls.push(`${method} ${p}`);

  let m = /^\/v1\/events\/([^/]+)\/bookings$/.exec(p);
  if (m && method === "POST") {
    const key = new Headers(init.headers).get("idempotency-key")!;
    if (byIdem.has(key)) return json(bookings.get(byIdem.get(key)!));
    const input = JSON.parse(String(init.body));
    const id = `bk_${++seq}`;
    const b = { id, event_id: m[1], status: "pending", reference_id: input.reference_id, metadata: input.metadata, purchaser: input.purchaser, payment_link: link(), tickets: [] };
    bookings.set(id, b);
    byIdem.set(key, id);
    return json(b, 201);
  }
  m = /^\/v1\/bookings\/([^/]+)(?:\/(sync|checkout|cancel))?$/.exec(p);
  const b = m && bookings.get(m[1]);
  if (!m || !b) return err(404, "not found");
  const action = m[2];
  if (action === "sync" && eventrrBehaviour.syncFails.has(b.id)) return err(500, "internal phonepe secret detail");
  if (action === "checkout") {
    if (eventrrBehaviour.checkoutFails.has(b.id)) return err(422, "PhonePe merchant misconfigured: secret detail");
    if (b.status !== "pending") return err(409, "not pending");
    b.payment_link = link();
  }
  if (action === "cancel") {
    if (b.status !== "pending") return err(409, "not pending");
    b.status = "cancelled";
    b.payment_link = { ...b.payment_link, status: "cancelled" };
  }
  return json(b);
}

function pay(id: string) {
  const b = bookings.get(id)!;
  b.status = "paid";
  b.paid_at = new Date().toISOString();
  b.payment_link = { ...b.payment_link, status: "paid" };
  b.tickets = [{ id: `tkt_${id}`, qr: `QR-${id}` }];
}

/* ── Harness ───────────────────────────────────────────────────── */
const realFetch = globalThis.fetch;
let app: FastifyInstance;
let reconcilePendingAlumni: typeof import("../src/lib/alumni").reconcilePendingAlumni;
let eventrr: typeof import("../src/lib/eventrr").eventrr;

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
  ({ reconcilePendingAlumni } = await import("../src/lib/alumni"));
  ({ eventrr } = await import("../src/lib/eventrr"));
  await app.ready();
});
after(async () => {
  await app.close();
  globalThis.fetch = realFetch;
});

const body = { name: "Alice A", email: "alice@example.com", phone: "9876543210", yearOfPassing: "2015" };
const register = (tok: string, b: object = body, headers: Record<string, string> = {}) =>
  app.inject({ method: "POST", url: "/alumni/register", headers: { authorization: `Bearer ${tok}`, ...headers }, payload: b });
const rowOf = (tok: string) => rows.find((r) => r.user_id === users[tok].id);

/* ── 1. Orphaned payments: an unpaid booking is always reused ──── */
test("registered + unpaid: same booking, even when the link can't be refreshed", async () => {
  const r1 = await register("tok-a");
  assert.equal(r1.statusCode, 200, r1.body);
  const first = r1.json().bookingId;

  // Valid link → same booking and link.
  const r2 = await register("tok-a");
  assert.equal(r2.json().bookingId, first);
  assert.equal(r2.json().paymentUrl, r1.json().paymentUrl);

  // Link expired and the refresh fails → error, booking kept, nothing new made.
  bookings.get(first)!.payment_link.expires_at = new Date(Date.now() - 1000).toISOString();
  eventrrBehaviour.checkoutFails.add(first);
  const bookingCount = bookings.size;
  const r3 = await register("tok-a");
  assert.equal(r3.statusCode, 502);
  assert.equal(r3.json().message, "Payment link unavailable, try again.");
  assert.equal(bookings.get(first)!.status, "pending", "never cancelled");
  assert.ok(!calls.some((c) => c.endsWith("/cancel")), "never cancels");
  assert.equal(bookings.size, bookingCount, "no new booking");
  assert.equal(rowOf("tok-a")!.eventrr_booking_id, first);

  // Eventrr recovers → the retry gets a fresh link on the same booking.
  eventrrBehaviour.checkoutFails.delete(first);
  const r4 = await register("tok-a");
  assert.equal(r4.statusCode, 200, r4.body);
  assert.equal(r4.json().bookingId, first);
  assert.notEqual(r4.json().paymentUrl, r1.json().paymentUrl);
});

test("registered + paid (e.g. webhook missed): confirmed, no new booking", async () => {
  const r1 = await register("tok-c", { ...body, name: "Carol C" });
  const first = r1.json().bookingId;
  pay(first);
  const r2 = await register("tok-c", { ...body, name: "Carol C" });
  assert.equal(r2.statusCode, 200, r2.body);
  assert.equal(r2.json().status, "confirmed");
  assert.equal(rowOf("tok-c")!.payment_status, "confirmed");
  assert.equal(rowOf("tok-c")!.eventrr_booking_id, first);
});

test("registered + booking cancelled on Eventrr: new booking", async () => {
  const r1 = await register("tok-b", { ...body, name: "Bob B" });
  const first = r1.json().bookingId;
  bookings.get(first)!.status = "cancelled";

  const r2 = await register("tok-b", { ...body, name: "Bob B" });
  assert.equal(r2.statusCode, 200, r2.body);
  assert.notEqual(r2.json().bookingId, first);
  assert.equal(rowOf("tok-b")!.eventrr_booking_id, r2.json().bookingId);
  assert.equal(rows.filter((r) => r.user_id === users["tok-b"].id).length, 1);
});

/* ── 6. Identity ───────────────────────────────────────────────── */
test("purchaser email is the account email, not the body's", async () => {
  const r = await register("tok-d", { ...body, name: "Dave D", email: "victim@example.com" });
  assert.equal(r.statusCode, 200, r.body);
  const b = bookings.get(r.json().bookingId)!;
  assert.equal(b.purchaser.email, "dave@example.com");
  assert.equal(rowOf("tok-d")!.email, "dave@example.com");
  // Email may be omitted entirely.
  const { email: _e, ...noEmail } = body;
  const r2 = await register("tok-d", noEmail);
  assert.equal(r2.statusCode, 200, r2.body);
});

/* ── 7. Validation, caching ────────────────────────────────────── */
test("yearOfPassing must be a plausible year", async () => {
  for (const y of ["9999", "1954", String(new Date().getFullYear() + 1), "20a5"]) {
    const r = await register("tok-e", { ...body, yearOfPassing: y });
    assert.equal(r.statusCode, 400, `year ${y}`);
  }
  assert.equal((await register("tok-e", { ...body, yearOfPassing: "1990" })).statusCode, 200);
});

test("alumni responses are no-store; QR works once paid", async () => {
  const id = rowOf("tok-a")!.eventrr_booking_id;
  pay(id);
  const headers = { authorization: "Bearer tok-a" };
  const start = calls.length;
  const s = await app.inject({ url: "/alumni/status", headers });
  assert.equal(s.json().status, "pending_payment");
  assert.equal(s.headers["cache-control"], "no-store");
  assert.equal(calls.length, start);
  const refresh = await app.inject({ method: "POST", url: "/alumni/refresh", headers, payload: { action: "status" } });
  assert.equal(refresh.json().status, "confirmed");
  assert.equal(rowOf("tok-a")!.payment_status, "confirmed");
  assert.deepEqual(calls.slice(start), [`POST /v1/bookings/${id}/sync`]);
  const saved = await app.inject({ url: "/alumni/status", headers });
  assert.equal(saved.json().status, "confirmed");
  assert.equal(calls.length, start + 1);
  const q = await app.inject({ url: "/alumni/qr", headers: { authorization: "Bearer tok-a" } });
  assert.equal(q.statusCode, 200, q.body);
  assert.equal(q.json().qrData, `QR-${id}`);
  assert.equal(q.headers["cache-control"], "no-store");
  const unauth = await app.inject({ url: "/alumni/qr" });
  assert.equal(unauth.statusCode, 401);
});

test("pending status checks do not start checkout, and resume reuses a usable link", async () => {
  const headers = { authorization: "Bearer tok-d" };
  const id = rowOf("tok-d")!.eventrr_booking_id;
  const originalUrl = bookings.get(id)!.payment_link.url;
  const refresh = (action: string) => app.inject({
    method: "POST", url: "/alumni/refresh", headers, payload: { action },
  });

  const start = calls.length;
  const status = await refresh("status");
  assert.equal(status.statusCode, 200, status.body);
  assert.deepEqual(status.json(), { status: "pending_payment", bookingId: id });
  assert.deepEqual(calls.slice(start), [`POST /v1/bookings/${id}/sync`]);

  const resume = await refresh("resume");
  assert.equal(resume.json().paymentUrl, originalUrl);
  assert.equal(calls.length, start + 2);

  bookings.get(id)!.payment_link.expires_at = new Date(0).toISOString();
  const renewal = await refresh("resume");
  assert.ok(renewal.json().paymentUrl);
  assert.notEqual(renewal.json().paymentUrl, originalUrl);
  assert.deepEqual(calls.slice(start + 2), [`POST /v1/bookings/${id}/sync`, `POST /v1/bookings/${id}/checkout`]);
});

/* ── 4. Error leaks ────────────────────────────────────────────── */
test("5xx hides internal messages; deliberate HttpError messages still show", async () => {
  dbFailNext = true;
  const r = await app.inject({ url: "/alumni/status", headers: { authorization: "Bearer tok-b" } });
  assert.equal(r.statusCode, 500);
  assert.equal(r.json().message, "Internal Server Error");
  assert.doesNotMatch(r.body, /secret_internal_table/);

  // Eventrr upstream text is not forwarded either.
  const id = rowOf("tok-e")!.eventrr_booking_id;
  eventrrBehaviour.syncFails.add(id);
  const r2 = await app.inject({
    method: "POST", url: "/alumni/refresh", headers: { authorization: "Bearer tok-e" }, payload: { action: "status" },
  });
  assert.equal(r2.statusCode, 502);
  assert.equal(r2.json().message, "The payment service failed. Please try again.");
  assert.doesNotMatch(r2.body, /secret detail/);
  eventrrBehaviour.syncFails.delete(id);
});

/* ── 3. CORS ───────────────────────────────────────────────────── */
test("CORS only allows the frontend (and localhost outside production)", async () => {
  const pre = (origin: string) =>
    app.inject({
      method: "OPTIONS",
      url: "/alumni/status",
      headers: { origin, "access-control-request-method": "GET", "access-control-request-headers": "authorization" },
    });
  const good = await pre("https://technika.co");
  assert.equal(good.headers["access-control-allow-origin"], "https://technika.co");
  assert.equal(good.headers["access-control-allow-credentials"], undefined);
  assert.equal((await pre("http://localhost:3001")).headers["access-control-allow-origin"], "http://localhost:3001");
  for (const bad of ["https://evil.com", "https://technika.co.evil.com", "http://localhost.evil.com"]) {
    assert.equal((await pre(bad)).headers["access-control-allow-origin"], undefined, bad);
  }
  const { isAllowedOrigin } = await import("../src/app");
  process.env.NODE_ENV = "production";
  assert.equal(isAllowedOrigin("http://localhost:3001"), false);
  assert.equal(isAllowedOrigin("https://technika.co"), true);
  process.env.NODE_ENV = "test";
});

/* ── 7. isBitEmail ─────────────────────────────────────────────── */
test("/isBitEmail needs auth and only answers for your own email", async () => {
  assert.equal((await app.inject({ url: "/isBitEmail/btech15001.21@bitmesra.ac.in" })).statusCode, 401);
  const other = await app.inject({ url: "/isBitEmail/btech15001.21@bitmesra.ac.in", headers: { authorization: "Bearer tok-a" } });
  assert.equal(other.statusCode, 403);
  const own = await app.inject({ url: "/isBitEmail/Alice@Example.com", headers: { authorization: "Bearer tok-a" } });
  assert.equal(own.statusCode, 200);
  assert.equal(own.json().isBitEmail, false);
});

/* ── 8. Reconcile ──────────────────────────────────────────────── */
test("reconcile rotates through all pending rows and survives failures", async () => {
  rows = [];
  const old = Date.now() - 60_000;
  for (let i = 0; i < 60; i++) {
    const id = `bk_rec_${i}`;
    bookings.set(id, { id, status: "pending", metadata: { kind: "alumni" }, payment_link: link(), tickets: [] });
    rows.push({
      id: `rec-${i}`,
      user_id: `u-${i}`,
      payment_status: "pending_payment",
      eventrr_booking_id: id,
      registered_at: new Date(old).toISOString(),
      // Newest rows have the oldest updated_at would starve under "first 50".
      updated_at: new Date(old + i * 10).toISOString(),
    });
  }
  pay("bk_rec_59"); // a row that "first 50 in insertion order" would never reach
  eventrrBehaviour.syncFails.add("bk_rec_0"); // first in the batch fails

  const first = await reconcilePendingAlumni(eventrr.syncBooking);
  assert.equal(first.failed.length, 1);
  assert.equal(first.failed[0].bookingId, "bk_rec_0");

  const second = await reconcilePendingAlumni(eventrr.syncBooking);
  assert.equal(first.changed + second.changed, 1);
  assert.equal(rows.find((r) => r.id === "rec-59")!.payment_status, "confirmed");
  eventrrBehaviour.syncFails.delete("bk_rec_0");
});

/* ── 5. Rate limiting (last: it uses up the quota) ─────────────── */
test("rate limits are per user", async () => {
  let last = 0;
  for (let i = 0; i < 31; i++) {
    last = (await app.inject({ url: "/alumni/status", headers: { authorization: "Bearer tok-c" } })).statusCode;
  }
  assert.equal(last, 429);
  const other = await app.inject({ url: "/alumni/status", headers: { authorization: "Bearer tok-d" } });
  assert.notEqual(other.statusCode, 429, "another user is not affected");

  let reg = 0;
  for (let i = 0; i < 11; i++) reg = (await register("tok-e", { ...body, yearOfPassing: "1990" })).statusCode;
  assert.equal(reg, 429);
});

test("free events require verified BIT email or a confirmed pass and save one row per user and event", async () => {
  const verifiedAt = "2026-12-19T00:00:00Z";
  const fixtures = [
    { token: "bit", email: "btech15001.24@bitmesra.ac.in", email_confirmed_at: verifiedAt, allowed: true },
    { token: "unverified", email: "15002.24@bitmesra.ac.in", allowed: false },
    { token: "lookalike", email: "15002.24@bitmesra.ac.in.example.com", email_confirmed_at: verifiedAt, allowed: false },
    { token: "alumni", email: "alumni@example.com", alumniStatus: "confirmed", allowed: true },
    { token: "pending", email: "pending@example.com", alumniStatus: "pending_payment", allowed: false },
    { token: "solo", email: "solo@example.com", delegate: { kind: "solo", payment_status: "confirmed" }, allowed: true },
    { token: "group", email: "group@example.com", delegate: { kind: "group", payment_status: "pending", delegate_groups: { payment_status: "confirmed" } }, allowed: true },
    { token: "unpaid-group", email: "unpaid@example.com", delegate: { kind: "group", payment_status: "pending", delegate_groups: { payment_status: "pending" } }, allowed: false },
  ];
  const paymentCallsBefore = calls.length;
  for (const [index, fixture] of fixtures.entries()) {
    const id = `10000000-0000-0000-0000-00000000000${index}`;
    const { token, email, email_confirmed_at, alumniStatus, delegate, allowed } = fixture;
    users[token] = { id, email, email_confirmed_at };
    if (alumniStatus) rows.push({ user_id: id, payment_status: alumniStatus });
    if (delegate) delegateRows.push({ user_id: id, ...delegate });
    const headers = { authorization: `Bearer ${token}` };
    const status = await app.inject({ url: "/event/registration-status", headers });
    assert.deepEqual(status.json(), { eligible: allowed, events: {} }, token);

    const result = await app.inject({ method: "POST", url: "/event/hackathon/register", headers });
    assert.equal(result.statusCode, allowed ? 200 : 403, token);
    if (allowed) {
      const retry = await app.inject({ method: "POST", url: "/event/hackathon/register", headers });
      assert.equal(retry.statusCode, 200, token);
      assert.equal(eventRows.filter((row) => row.user_id === id).length, 1);
    }
    const profile = await app.inject({ url: "/event/registered", headers });
    assert.deepEqual(profile.json().events, allowed ? { hackathon: "confirmed" } : {}, token);
  }

  assert.equal((await app.inject({ method: "POST", url: "/event/hackathon/register" })).statusCode, 401);
  assert.equal((await app.inject({
    method: "POST", url: "/event/unknown-event/register", headers: { authorization: "Bearer bit" },
  })).statusCode, 404);
  const alumniHeaders = { authorization: "Bearer alumni" };
  const status = await app.inject({ url: "/event/registration-status", headers: alumniHeaders });
  assert.equal(status.json().eligible, true);
  rowOf("alumni")!.payment_status = "failed";
  const stale = await app.inject({ method: "POST", url: "/event/robo-soccer/register", headers: alumniHeaders });
  assert.equal(stale.statusCode, 403, "signup rechecks eligibility after a confirmed page response");
  assert.equal(calls.length, paymentCallsBefore);
});
