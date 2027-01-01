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
  "robo-war": "evt_rw", "solo-saga": "evt_solo", "bgmi-blitz": "evt_paused", "campus-quest": "evt_cq", "escape-room": "evt_removed", "not-an-event": "evt_x",
  "fashion-insta": "evt_fs", "fashion-insta:team": "evt_ft", "youth-parliament": "evt_ys", "youth-parliament:team": "evt_yt", "youth-parliament:stay": "evt_yst",
  "not-an-event:team": "evt_x",
  hackathon: "evt_VPBHzarxzn41mSoKSf8o",
  "competitive-programming": "evt_cp",
  "competitive-programming:team": "evt_cp_team",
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
  "tok-switch": { id: "u-switch", email: "switch@example.com" },
  "tok-late": { id: "u-late", email: "late@example.com" },
  "tok-bit-events": { id: "u-bit-events", email: "btech15003.24@bitmesra.ac.in", email_confirmed_at: "2026-12-19T00:00:00Z" },
  "tok-paid-events": { id: "u-paid-events", email: "paid-events@example.com" },
};
const tables: Record<string, Row[]> = {
  event_registrations: [],
  accommodation_registrations: [{ user_id: "u-unverified-bit", payment_status: "confirmed" }],
  profiles: [
    { id: "u-flag", is_bit: true },
    { id: "u-bit", full_name: " Bittu B ", phone: "+91 98765 43210" },
    { id: "u-bit-events", full_name: "Bit Lead", phone: "+91 98765 43210" },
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
const prices: Record<string, number> = { evt_rw: 19900, evt_solo: 14900, evt_paused: 14900, evt_cq: 9900, evt_removed: 14900, evt_fs: 19900, evt_ft: 69900, evt_ys: 79900, evt_yt: 49900, evt_yst: 149900 };
Object.assign(prices, { evt_VPBHzarxzn41mSoKSf8o: 49900, evt_cp: 14900, evt_cp_team: 29900 });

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
const member = { name: "Mem B", email: "Mem@Example.com", phone: "9000000001", college: "BIT Patna" };
const team = (n = 2) => ({ members: Array(n - 1).fill(member) });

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
    assert.equal(Object.keys(s.fees).length, 33);
    assert.deepEqual(s.teamFees, {});
  }
  for (const tok of ["tok-alum", "tok-del"]) {
    const s = await status(tok);
    assert.equal(s.access, "solo");
    assert.equal(s.eligible, true);
    assert.equal(s.fees["solo-saga"], 0); // solo: free
    assert.equal(s.fees["poetry"], 0); // solo, no fee set: free
    assert.equal(s.fees["robo-war"], 199); // team: pays
    assert.equal(s.fees["tall-tower"], undefined); // team, no fee set: closed
  }
  for (const tok of ["tok-unverified-bit", "tok-pending", "tok-none"]) {
    const s = await status(tok);
    assert.equal(s.access, null);
    assert.equal(s.eligible, false);
    // Paused on Eventrr = closed; unknown slugs in the config are ignored.
    assert.deepEqual(s.fees, { "robo-war": 199, "solo-saga": 149, "fashion-insta": 199, "youth-parliament": 799, hackathon: 499, "competitive-programming": 149 });
    assert.deepEqual(s.teamFees, { "fashion-insta": 699, "youth-parliament": 499 });
    assert.deepEqual(s.events, {});
  }
});

test("free registrations: BIT any event, pass holders solo events; idempotent", async () => {
  assert.equal((await register("tok-bit", "robo-war", team())).json().status, "confirmed");
  assert.equal((await register("tok-bit", "robo-war", team())).json().status, "confirmed");
  assert.equal((await register("tok-bit", "tall-tower", team())).json().status, "confirmed");
  assert.equal(tables.event_registrations.filter((r) => r.user_id === "u-bit").length, 2);
  assert.equal(rowOf("tok-bit", "robo-war").amount_paise, 0);
  // Name + phone come from the signup profile; without one it still registers.
  assert.equal(rowOf("tok-bit", "robo-war").name, "Bittu B");
  assert.equal(rowOf("tok-bit", "robo-war").phone, "919876543210");

  assert.equal((await register("tok-del", "solo-saga")).json().status, "confirmed");
  assert.equal((await register("tok-alum", "poetry")).json().status, "confirmed");
  assert.equal([...bookings.values()].length, 0, "no Eventrr booking for free registrations");

  const listed = await call("tok-bit", "GET", "/event/registered");
  assert.deepEqual(listed.json().events, { "robo-war": "confirmed", "tall-tower": "confirmed" });
});

test("paid event: details required, payment link, resumed on retry, confirmed once paid", async () => {
  assert.equal((await register("tok-none", "robo-war")).statusCode, 400);
  assert.equal((await register("tok-none", "robo-war", { ...details, ...team(), phone: "12" })).statusCode, 400);

  const r1 = await register("tok-none", "robo-war", { ...details, ...team() });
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
  const r = await register("tok-del", "robo-war", { ...details, ...team() });
  assert.equal(r.json().status, "pending_payment");
  assert.equal((await register("tok-del", "tall-tower", { ...details, ...team() })).statusCode, 403); // team, no fee
  assert.equal((await register("tok-alum", "robo-war", { ...details, ...team() })).json().status, "pending_payment"); // alumni also pays for team events
  assert.equal((await register("tok-unverified-bit", "robo-war", { ...details, ...team() })).json().status, "pending_payment");
  assert.equal((await register("tok-unverified-bit", "tall-tower", { ...details, ...team() })).statusCode, 403); // unverified BIT, no fee set
  assert.equal((await register("tok-none", "bgmi-blitz", { ...details, ...team() })).statusCode, 403); // paused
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

test("booking failed on Eventrr (link expired): shown as failed, then a new booking", async () => {
  await register("tok-alum", "robo-war", { ...details, ...team(4) });
  const first = rowOf("tok-alum", "robo-war");
  const booking = bookings.get(first.eventrr_booking_id)!;

  // Failed but the link still works: keep it, never a second payable booking.
  booking.status = "failed";
  assert.equal((await register("tok-alum", "robo-war")).json().paymentUrl, booking.payment_link.url);

  booking.payment_link = { ...booking.payment_link, status: "expired", expires_at: new Date(Date.now() - 1000).toISOString() };
  assert.equal((await call("tok-alum", "GET", "/event/registration-status")).json().events["robo-war"], "failed");
  const r = await register("tok-alum", "robo-war", { ...details, ...team(4) });
  assert.equal(r.json().status, "pending_payment", r.body);
  const second = rowOf("tok-alum", "robo-war");
  assert.notEqual(second.eventrr_booking_id, first.eventrr_booking_id);
  assert.equal(r.json().paymentUrl, bookings.get(second.eventrr_booking_id)!.payment_link.url);
  tables.event_registrations = tables.event_registrations.filter((x) => x !== second);
});

test("solo and team fees: charged by entry, resumable, switchable while unpaid", async () => {
  const booking = (tok: string, slug: string) => bookings.get(rowOf(tok, slug).eventrr_booking_id)!;
  const solo = await register("tok-none", "fashion-insta", { ...details, entry: "solo" });
  assert.equal(solo.json().status, "pending_payment", solo.body);
  const first = booking("tok-none", "fashion-insta");
  assert.equal(first.event_id, "evt_fs");
  assert.equal(rowOf("tok-none", "fashion-insta").amount_paise, 19900);

  // Switching to team drops the unpaid solo booking and charges the team fee.
  const teamReg = await register("tok-none", "fashion-insta", { ...details, entry: "team", ...team() });
  assert.equal(teamReg.json().status, "pending_payment", teamReg.body);
  const second = booking("tok-none", "fashion-insta");
  assert.equal(first.status, "cancelled");
  assert.equal(second.event_id, "evt_ft");
  assert.equal(second.metadata.entry, "team");
  assert.equal(rowOf("tok-none", "fashion-insta").amount_paise, 69900);

  // "Complete payment" (no choice sent) and the same choice resume the team booking.
  assert.equal((await register("tok-none", "fashion-insta")).json().paymentUrl, teamReg.json().paymentUrl);
  assert.equal((await register("tok-none", "fashion-insta", { ...details, entry: "team", ...team() })).json().paymentUrl, teamReg.json().paymentUrl);
  second.status = "paid";
  assert.equal((await register("tok-none", "fashion-insta", { ...details, entry: "solo" })).json().status, "confirmed");
  assert.equal(second.status, "paid");

  // Pass holders: solo entry free, team entry paid (and resumable).
  const t = await register("tok-del", "youth-parliament", { ...details, entry: "team", ...team() });
  assert.equal(t.json().status, "pending_payment", t.body);
  assert.equal(rowOf("tok-del", "youth-parliament").amount_paise, 49900);
  assert.equal((await register("tok-del", "youth-parliament")).json().paymentUrl, t.json().paymentUrl);
  assert.equal((await register("tok-del", "youth-parliament", { entry: "solo" })).json().status, "confirmed");
  assert.equal(rowOf("tok-del", "youth-parliament").amount_paise, 0);

  // BIT students stay free.
  assert.equal((await register("tok-bit", "fashion-insta", { entry: "team", ...team() })).json().status, "confirmed");
});

test("solo + accommodation ticket: own fee, accommodation rules, resumable, blocks a second stay", async () => {
  const slug = "youth-parliament";
  const stayFees = async (tok: string) => (await call(tok, "GET", "/event/registration-status")).json().stayFees;
  assert.deepEqual(await stayFees("tok-none"), { [slug]: 1499 });
  for (const tok of ["tok-bit", "tok-alum", "tok-unverified-bit"]) { // BIT, alumni, already has a stay
    assert.deepEqual(await stayFees(tok), {});
    assert.equal((await register(tok, slug, { ...details, entry: "stay" })).statusCode, 403);
  }
  assert.equal((await register("tok-none", "solo-saga", { ...details, entry: "stay" })).statusCode, 400);

  // A delegate's solo entry is free, the ticket with accommodation is not.
  for (const tok of ["tok-none", "tok-late"]) {
    const r = await register(tok, slug, { ...details, entry: "stay" });
    assert.equal(r.json().status, "pending_payment", r.body);
    const row = rowOf(tok, slug);
    assert.equal(row.entry, "stay");
    assert.equal(row.amount_paise, 149900);
    assert.equal(bookings.get(row.eventrr_booking_id)!.event_id, "evt_yst");
    assert.equal((await register(tok, slug)).json().paymentUrl, r.json().paymentUrl);
  }

  assert.equal((await call("tok-none", "GET", "/accommodation/status")).json().blocked, undefined);
  bookings.get(rowOf("tok-none", slug).eventrr_booking_id)!.status = "paid";
  assert.equal((await register("tok-none", slug)).json().status, "confirmed");
  assert.match((await call("tok-none", "GET", "/accommodation/status")).json().blocked, /already includes accommodation/);

  // Switching an unpaid one to solo drops its booking.
  const old = bookings.get(rowOf("tok-late", slug).eventrr_booking_id)!;
  assert.equal((await register("tok-late", slug, { ...details, entry: "solo" })).json().status, "confirmed");
  assert.equal(old.status, "cancelled");
});

test("team details: stored, sizes enforced, corrected while unpaid", async () => {
  const msg = async (slug: string, payload?: object) => {
    const r = await register("tok-bit", slug, payload);
    assert.equal(r.statusCode, 400, r.body);
    return r.json().message as string;
  };
  assert.match(await msg("exuberance"), /3 to 14 members/); // an old page sends no team
  assert.match(await msg("exuberance", team(2)), /3 to 14/);
  assert.match(await msg("utility-bot", team(5)), /needs 4 members/);
  assert.match(await msg("exuberance", { entry: "solo" }), /team event/);
  assert.match(await msg("poetry", { entry: "team", ...team() }), /solo event/);
  assert.match(await msg("prompt-race", { members: [{ ...member, email: "nope" }] }), /^Member 2:/);
  assert.equal(rowOf("tok-bit", "exuberance"), undefined);

  assert.equal((await register("tok-bit", "exuberance", team(14))).json().status, "confirmed");
  const row = rowOf("tok-bit", "exuberance")!;
  assert.equal(row.entry, "team");
  assert.equal(row.email, "btech15001.24@bitmesra.ac.in");
  assert.equal(row.members.length, 13);
  assert.deepEqual(row.members[0], { name: "Mem B", email: "mem@example.com", phone: "919000000001", college: "BIT Patna" });

  // Paid: same booking when the details are corrected before paying.
  const a = await register("tok-late", "robo-war", { ...details, college: "NIT", entry: "team", ...team(2) });
  const b = await register("tok-late", "robo-war", { ...details, college: "NIT", entry: "team", ...team(5) });
  assert.equal(a.json().paymentUrl, b.json().paymentUrl);
  assert.equal(rowOf("tok-late", "robo-war").members.length, 4);
  assert.equal(rowOf("tok-late", "robo-war").college, "NIT");

  // Solo entries never keep members.
  await register("tok-bit", "creator-war", { entry: "solo", ...team() });
  assert.deepEqual(rowOf("tok-bit", "creator-war").members, []);
});

test("Campus Quest is for BIT Patna students only, even with a fee set or a pass", async () => {
  for (const tok of ["tok-none", "tok-del", "tok-alum", "tok-unverified-bit"]) {
    const s = await call(tok, "GET", "/event/registration-status");
    assert.equal(s.json().fees["campus-quest"], undefined);
    const r = await register(tok, "campus-quest", { ...details, ...team() });
    assert.equal(r.statusCode, 403, r.body);
    assert.match(r.json().message, /BIT Patna students/);
    assert.equal(rowOf(tok, "campus-quest"), undefined);
  }
  assert.equal((await register("tok-bit", "campus-quest", team())).json().status, "confirmed");
});

test("art events are open; removed events are gone, even with a fee set", async () => {
  assert.equal((await register("tok-bit", "wall-painting", { entry: "solo" })).json().status, "confirmed");
  assert.equal((await register("tok-bit", "art-attack", { entry: "team", ...team(3) })).json().status, "confirmed");
  assert.equal((await register("tok-alum", "pencil-sketching")).json().status, "confirmed"); // solo: free with a pass
  assert.equal((await register("tok-bit", "pencil-sketching", { entry: "team", ...team() })).statusCode, 400);
  assert.equal((await register("tok-alum", "wall-painting", { ...details, entry: "solo" })).statusCode, 403); // no fee set
  for (const slug of ["robo-soccer", "synced-showdown", "musical-marvel", "hulchul", "storytelling", "paint-ball", "escape-room"]) {
    assert.equal((await register("tok-flag", slug, { ...details, ...team() })).statusCode, 404, slug);
  }
});

test("webhook-style apply confirms by booking id and never downgrades", async () => {
  const { applyEventBooking } = await import("../src/lib/events");
  await register("tok-pending", "robo-war", { ...details, ...team() });
  const row = rowOf("tok-pending", "robo-war");
  const bk = bookings.get(row.eventrr_booking_id)!;
  assert.equal(await applyEventBooking({ ...bk, status: "paid" } as any), "confirmed");
  assert.equal(row.status, "confirmed");
  await applyEventBooking({ ...bk, status: "cancelled" } as any);
  assert.equal(row.status, "confirmed");
});

test("Competitive Programming is solo-only and uses solo pricing", async () => {
  const slug = "competitive-programming";
  const status = (await call("tok-paid-events", "GET", "/event/registration-status")).json();
  assert.equal(status.teams[slug], undefined);
  assert.equal(status.teamFees[slug], undefined);
  assert.equal(status.fees[slug], 149);
  assert.equal((await register("tok-bit-events", slug, { entry: "team", ...team() })).statusCode, 400);
  assert.equal((await register("tok-bit-events", slug, team())).statusCode, 400);
  assert.equal(rowOf("tok-bit-events", slug), undefined);
  for (const token of ["tok-bit-events", "tok-alum", "tok-del"]) {
    assert.equal((await register(token, slug, { entry: "solo" })).json().status, "confirmed");
    assert.equal(rowOf(token, slug).amount_paise, 0);
  }
  assert.equal((await register("tok-paid-events", slug, { ...details, entry: "solo" })).json().status, "pending_payment");
  assert.equal(rowOf("tok-paid-events", slug).amount_paise, 14900);
});

test("existing Competitive Programming team bookings can finish without changing the roster", async () => {
  const slug = "competitive-programming";
  const token = "tok-flag"; // Free for new entries
  const booking = {
    id: "bk_legacy_cp", event_id: "evt_cp_team", status: "pending", amount: 29900,
    payment_link: { url: "https://pay.test/bk_legacy_cp", status: "created", expires_at: new Date(Date.now() + 7_200_000).toISOString() },
  };
  bookings.set(booking.id, booking);
  const row = {
    id: "row_legacy_cp", user_id: users[token].id, event_slug: slug, status: "pending_payment",
    entry: "team", members: [member], eventrr_booking_id: booking.id, amount_paise: booking.amount,
  };
  tables.event_registrations.push(row);
  assert.equal((await register(token, slug, {})).json().paymentUrl, booking.payment_link.url);
  booking.status = "paid";
  assert.equal((await register(token, slug, {})).json().status, "confirmed");
  assert.equal((await register(token, slug, { entry: "solo" })).json().status, "confirmed");
  assert.equal(rowOf(token, slug), row);
  assert.equal(row.entry, "team");
  assert.deepEqual(row.members, [member]);
});

test("Hackathon enforces 2–4 people and supports paid, resumed, and BIT-free teams", async () => {
  const slug = "hackathon";
  assert.deepEqual((await call("tok-paid-events", "GET", "/event/registration-status")).json().teams[slug], { min: 2, max: 4 });
  for (const size of [1, 5]) {
    assert.equal((await register("tok-paid-events", slug, { ...details, entry: "team", ...team(size) })).statusCode, 400);
  }
  assert.equal((await register("tok-paid-events", slug, { ...details, entry: "solo" })).statusCode, 400);
  const paid = await register("tok-paid-events", slug, { ...details, entry: "team", ...team(4) });
  assert.equal(paid.json().status, "pending_payment", paid.body);
  const paidRow = rowOf("tok-paid-events", slug);
  assert.equal(bookings.get(paidRow.eventrr_booking_id)?.event_id, "evt_VPBHzarxzn41mSoKSf8o");
  assert.equal(paidRow.members.length, 3);
  assert.equal((await register("tok-paid-events", slug, {})).json().paymentUrl, paid.json().paymentUrl);
  assert.equal((await register("tok-bit-events", slug, { entry: "team", ...team() })).json().status, "confirmed");
  assert.equal(rowOf("tok-bit-events", slug).amount_paise, 0);
  assert.equal(rowOf("tok-bit-events", slug).members.length, 1);
});

test("switching entry keeps the old booking when it can't be cancelled, so its payment still counts", async () => {
  const solo = await register("tok-switch", "fashion-insta", { entry: "solo", ...details });
  const old = solo.json().paymentUrl.split("/").pop();
  const inner = globalThis.fetch;
  const switchToTeam = () => register("tok-switch", "fashion-insta", { entry: "team", ...details, ...team() });
  let paidMeanwhile = false;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    if (!String(input instanceof Request ? input.url : input).endsWith("/cancel")) return inner(input, init);
    if (paidMeanwhile) bookings.get(old)!.status = "paid";
    return new Response("{}", { status: 503 });
  }) as typeof fetch;
  try {
    assert.equal((await switchToTeam()).statusCode, 502);
    assert.equal(rowOf("tok-switch", "fashion-insta")!.eventrr_booking_id, old);
    paidMeanwhile = true;
    assert.equal((await switchToTeam()).statusCode, 409);
  } finally {
    globalThis.fetch = inner;
  }
  assert.equal(rowOf("tok-switch", "fashion-insta")!.status, "confirmed");
});
