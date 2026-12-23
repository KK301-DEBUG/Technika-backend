/**
 * Merchandise orders on Eventrr. Real app, `fetch` stubbed with an in-memory
 * Supabase and Eventrr. Run: pnpm test
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { FastifyInstance } from "fastify";

process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = "http://supa.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
process.env.EVENTRR_API_URL = "http://eventrr.test";
process.env.EVENTRR_API_KEY = "ek_test";
process.env.EVENTRR_WEBHOOK_SECRET = "whsec_test";
process.env.EVENTRR_MERCH_EVENT_ID = "evt_merch";
process.env.FRONT_END_BASE_URL = "https://technika.co";
delete process.env.SENTRY_DSN;

type Row = Record<string, any>;
let orders: Row[] = [];
const bookings = new Map<string, Row>();
let seq = 0;
let syncDown = false;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function supabaseFetch(url: URL, init: RequestInit): Response {
  const headers = new Headers(init.headers);
  if (url.pathname === "/auth/v1/user") {
    const name = /^Bearer tok-(\w+)$/.exec(headers.get("authorization") ?? "")?.[1];
    return name ? json({ id: `u-${name}`, email: `${name}@example.com`, user_metadata: {} }) : json({ msg: "bad jwt" }, 401);
  }
  const table = url.pathname.replace("/rest/v1/", "");
  if (table !== "merch_orders") return json([]); // other features' reconcile
  const method = init.method ?? "GET";
  const body = init.body ? JSON.parse(String(init.body)) : undefined;
  if (method === "POST") {
    orders.push({ ...body, registered_at: new Date(Date.now() + ++seq).toISOString() });
    return json(null, 201);
  }
  const out = orders.filter((row) =>
    [...url.searchParams].every(([col, expr]) => {
      if (expr.startsWith("eq.")) return String(row[col]) === expr.slice(3);
      if (expr.startsWith("neq.")) return String(row[col]) !== expr.slice(4);
      return true;
    }),
  );
  if (method === "PATCH") out.forEach((row) => Object.assign(row, body));
  else out.sort((a, b) => b.registered_at.localeCompare(a.registered_at));
  return json(out);
}

function eventrrFetch(url: URL, init: RequestInit): Response {
  if (url.pathname === "/v1/events/evt_merch/bookings") {
    const input = JSON.parse(String(init.body));
    const id = `bk_${++seq}`;
    const b = {
      ...input, id, status: "pending", amount: 99900 * input.quantity,
      payment_link: { url: `https://pay.test/${id}`, status: "created", expires_at: new Date(Date.now() + 7_200_000).toISOString() },
    };
    bookings.set(id, b);
    return json(b, 201);
  }
  const b = bookings.get(url.pathname.split("/")[3]);
  if (syncDown) return json({ error: { code: "x" } }, 500);
  return b ? json(b) : json({ error: { code: "x" } }, 404);
}

const realFetch = globalThis.fetch;
let app: FastifyInstance;

before(async () => {
  globalThis.fetch = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.host === "supa.test") return supabaseFetch(url, init);
    if (url.host === "eventrr.test") return eventrrFetch(url, init);
    return realFetch(input, init);
  }) as typeof fetch;
  (await import("../src/lib/supabase")).initializeSupabase();
  app = (await import("../src/app")).default;
  app.log.level = "silent";
  await app.ready();
});
after(async () => {
  await app.close();
  globalThis.fetch = realFetch;
});

const contact = { name: "Asha Rao", phone: "9876543210", college: "NIT Patna" };
const piece = (size: string, quantity = 1, type = "jacket") => ({ type, size, quantity });
const order = (who: string, body: object) =>
  app.inject({ method: "POST", url: "/merch/order", headers: { authorization: `Bearer tok-${who}` }, payload: { ...contact, ...body } });
const get = (who: string, url: string) => app.inject({ method: "GET", url, headers: { authorization: `Bearer tok-${who}` } });
const bookingOf = (orderId: string) => bookings.get(orders.find((o) => o.id === orderId)!.eventrr_booking_id)!;

test("sign-in is required", async () => {
  assert.equal((await app.inject({ method: "GET", url: "/merch/orders" })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: "/merch/order", payload: contact })).statusCode, 401);
});

test("single item: booked at Eventrr's price, listed, then paid", async () => {
  const r = await order("a", { item: piece("M", 2) });
  assert.equal(r.statusCode, 200, r.body);
  const { orderId, paymentUrl } = r.json();
  const b = bookingOf(orderId);
  assert.equal(paymentUrl, b.payment_link.url);
  assert.equal(b.quantity, 2);
  assert.equal(b.purchaser.phone, "+919876543210");
  assert.equal(b.metadata.kind, "merch");
  assert.equal(b.callback_url, "https://technika.co/merchandise");
  assert.ok(b.reference_id.length <= 64);

  const [listed] = (await get("a", "/merch/orders")).json().orders;
  assert.equal(listed.paymentStatus, "PENDING");
  assert.equal(listed.paymentUrl, paymentUrl);
  assert.equal(listed.amount, 1998);
  assert.deepEqual(listed.item, piece("M", 2));

  b.status = "paid";
  const s = await get("a", `/merch/order/${orderId}`);
  assert.equal(s.json().status, "PAID");
  assert.equal(s.json().paymentUrl, "");
  assert.equal(orders.find((o) => o.id === orderId)!.payment_status, "confirmed");
});

test("cart: `items` wins over `item`, sizes are merged and summed up", async () => {
  const r = await order("b", { item: piece("L"), items: [piece("L"), piece("M", 2), piece("L")] });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(bookingOf(r.json().orderId).quantity, 4);
  const [listed] = (await get("b", "/merch/orders")).json().orders;
  assert.deepEqual(listed.item, { type: "jacket", size: "M × 2, L × 2", quantity: 4 });
  assert.deepEqual(listed.items, [piece("M", 2), piece("L", 2)]);
});

test("repeating an unpaid order resumes it; a paid or cancelled one is a new order", async () => {
  const first = (await order("c", { item: piece("S") })).json().orderId;
  // JSONB returns keys in its own order.
  orders.find((o) => o.id === first)!.items = [{ size: "S", type: "jacket", quantity: 1 }];
  assert.equal((await order("c", { item: piece("S") })).json().orderId, first);
  assert.notEqual((await order("c", { item: piece("XL") })).json().orderId, first);

  bookingOf(first).status = "paid";
  const second = (await order("c", { item: piece("S") })).json().orderId;
  assert.notEqual(second, first);
  bookingOf(second).status = "cancelled";
  assert.notEqual((await order("c", { item: piece("S") })).json().orderId, second);
  assert.equal((await get("c", `/merch/order/${second}`)).json().status, "FAILED");
});

test("bad orders are refused with a message for the user", async () => {
  const before = bookings.size;
  for (const [body, message] of [
    [{}, /cart is empty/],
    [{ items: [] }, /cart is empty/],
    [{ item: piece("XS") }, /size/],
    [{ item: piece("M", 1, "tee") }, /not on sale/],
    [{ item: piece("M", 0) }, /quantity/],
    [{ item: piece("M", 1.5) }, /quantity/],
    [{ items: [piece("M", 6), piece("L", 5)] }, /up to 10/],
    [{ item: piece("M"), phone: "0000000000" }, /phone number/],
  ] as const) {
    const r = await app.inject({
      method: "POST", url: "/merch/order", remoteAddress: "10.0.0.1",
      headers: { authorization: "Bearer tok-d" }, payload: { ...contact, ...body },
    });
    assert.equal(r.statusCode, 400, r.body);
    assert.match(r.json().message, message);
  }
  assert.equal(bookings.size, before);
});

test("other users' orders and malformed ids are 404", async () => {
  const id = (await order("e", { item: piece("M") })).json().orderId;
  assert.equal((await get("f", `/merch/order/${id}`)).statusCode, 404);
  assert.equal((await get("e", "/merch/order/nope")).statusCode, 404);
  assert.deepEqual((await get("f", "/merch/orders")).json().orders, []);
});

test("orders are still listed when Eventrr is down", async () => {
  await order("g", { item: piece("M") });
  syncDown = true;
  const r = await get("g", "/merch/orders");
  syncDown = false;
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().orders[0].paymentStatus, "PENDING");
});

test("signed webhook confirms an order, and a paid order is never downgraded", async () => {
  const id = (await order("h", { item: piece("3XL") })).json().orderId;
  const send = (status: string) => {
    const raw = JSON.stringify({ type: "booking.paid", data: { booking: { ...bookingOf(id), status } } });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = createHmac("sha256", "whsec_test").update(`${ts}.${raw}`).digest("hex");
    return app.inject({
      method: "POST", url: "/eventrr/webhook", payload: raw,
      headers: { "content-type": "application/json", "x-webhook-timestamp": ts, "x-webhook-signature": `v1=${sig}` },
    });
  };
  assert.equal((await send("paid")).statusCode, 200);
  assert.equal(orders.find((o) => o.id === id)!.payment_status, "confirmed");
  await send("cancelled");
  assert.equal(orders.find((o) => o.id === id)!.payment_status, "confirmed");
});

test("reconcile confirms a paid order without a webhook", async () => {
  const { reconcilePendingMerch } = await import("../src/lib/merch");
  const { eventrr } = await import("../src/lib/eventrr");
  const id = (await order("i", { item: piece("M") })).json().orderId;
  bookingOf(id).status = "paid";
  await reconcilePendingMerch(eventrr.syncBooking);
  assert.equal(orders.find((o) => o.id === id)!.payment_status, "confirmed");
});
