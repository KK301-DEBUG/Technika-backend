/**
 * Free event registration (BIT Patna students, paid alumni, paid delegates).
 * Real app, `fetch` stubbed with an in-memory Supabase. Run: pnpm test
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";

process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = "http://supa.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
delete process.env.EVENTRR_API_KEY; // no reconcile loop
delete process.env.SENTRY_DSN;

type Row = Record<string, any>;
const users: Record<string, { id: string; email: string }> = {
  "tok-bit": { id: "u-bit", email: "btech15001.24@bitmesra.ac.in" },
  "tok-flag": { id: "u-flag", email: "flag@example.com" }, // profiles.is_bit
  "tok-alum": { id: "u-alum", email: "alum@example.com" },
  "tok-del": { id: "u-del", email: "del@example.com" },
  "tok-pending": { id: "u-pending", email: "pending@example.com" },
  "tok-none": { id: "u-none", email: "none@example.com" },
};
const tables: Record<string, Row[]> = {
  event_registrations: [],
  profiles: [{ id: "u-flag", is_bit: true }],
  alumni_registrations: [{ user_id: "u-alum", payment_status: "confirmed" }],
  delegate_registrations: [
    { user_id: "u-del", payment_status: "confirmed" },
    { user_id: "u-pending", payment_status: "pending" },
  ],
};

function matches(row: Row, params: URLSearchParams) {
  for (const [col, expr] of params) {
    if (["select", "order", "limit", "columns", "on_conflict"].includes(col)) continue;
    const [op, ...rest] = expr.split(".");
    if (op === "eq" && String(row[col]) !== rest.join(".")) return false;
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
  let out: Row[];
  if (method === "GET") {
    out = tables[table].filter((r) => matches(r, url.searchParams));
  } else if (method === "POST") {
    assert.equal(url.searchParams.get("on_conflict"), "user_id,event_slug");
    const body = JSON.parse(String(init.body));
    const existing = tables[table].find((r) => r.user_id === body.user_id && r.event_slug === body.event_slug);
    if (existing) Object.assign(existing, body);
    else tables[table].push({ id: `row-${tables[table].length}`, ...body });
    out = [];
  } else throw new Error(`unexpected ${method}`);
  if ((headers.get("accept") ?? "").includes("vnd.pgrst.object")) {
    return out.length === 1 ? json(out[0]) : json({ code: "PGRST116", message: "not one row" }, 406);
  }
  return json(out);
}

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

const call = (tok: string, method: "GET" | "POST", url: string) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${tok}` } });

test("registration-status: eligible = BIT (email or flag), paid alumni, paid delegate", async () => {
  for (const [tok, eligible] of [
    ["tok-bit", true], ["tok-flag", true], ["tok-alum", true], ["tok-del", true],
    ["tok-pending", false], ["tok-none", false],
  ] as const) {
    const r = await call(tok, "GET", "/event/registration-status");
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().eligible, eligible, tok);
    assert.deepEqual(r.json().events, {});
    assert.equal(r.headers["cache-control"], "no-store");
  }
});

test("eligible users register free; twice is fine; it shows up everywhere", async () => {
  const r1 = await call("tok-del", "POST", "/event/robo-war/register");
  assert.equal(r1.statusCode, 200, r1.body);
  assert.equal(r1.json().status, "confirmed");
  assert.equal((await call("tok-del", "POST", "/event/robo-war/register")).statusCode, 200);
  assert.equal(tables.event_registrations.filter((r) => r.user_id === "u-del").length, 1);

  await call("tok-del", "POST", "/event/solo-saga/register");
  const status = await call("tok-del", "GET", "/event/registration-status");
  assert.deepEqual(status.json().events, { "robo-war": "confirmed", "solo-saga": "confirmed" });
  const registered = await call("tok-del", "GET", "/event/registered");
  assert.deepEqual(registered.json().events, { "robo-war": "confirmed", "solo-saga": "confirmed" });
});

test("ineligible users, unknown events and signed-out requests are refused", async () => {
  const none = await call("tok-none", "POST", "/event/robo-war/register");
  assert.equal(none.statusCode, 403);
  assert.match(none.json().message, /alumni or delegate pass/);
  assert.equal((await call("tok-pending", "POST", "/event/robo-war/register")).statusCode, 403);
  assert.equal((await call("tok-bit", "POST", "/event/not-an-event/register")).statusCode, 404);
  assert.equal((await app.inject({ method: "POST", url: "/event/robo-war/register" })).statusCode, 401);
  assert.equal((await app.inject({ url: "/event/registration-status" })).statusCode, 401);
  assert.equal(tables.event_registrations.some((r) => r.user_id === "u-none" || r.user_id === "u-pending"), false);
});
