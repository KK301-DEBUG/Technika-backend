/** Event fee lookups when Eventrr is flaky. Run: pnpm test */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = "http://supa.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
process.env.EVENTRR_API_URL = "http://eventrr.test";
process.env.EVENTRR_API_KEY = "ek_test";
process.env.EVENTRR_EVENT_IDS = JSON.stringify({ "robo-war": "evt_a", "tall-tower": "evt_b" });

test("fees: retries, never caches a failure, keeps the last known fee", async () => {
  mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  mock.method(console, "error", () => {});
  const calls = { evt_a: 0, evt_b: 0 };
  let failures = { evt_a: 0, evt_b: 0 };
  mock.method(globalThis, "fetch", async (input: any) => {
    const id = String(input).split("/").pop() as "evt_a" | "evt_b";
    calls[id]++;
    if (failures[id]-- > 0) throw new TypeError("fetch failed");
    return Response.json({ id, status: "active", ticket_price: 19900 });
  });
  const { getEventFees } = await import("../src/lib/events");

  // One dropped request is retried; a double failure leaves only that event out.
  failures = { evt_a: 1, evt_b: 2 };
  assert.deepEqual(await getEventFees(), { "robo-war": 199 });
  assert.deepEqual(calls, { evt_a: 2, evt_b: 2 });

  // The failed one is asked again right away, the good one stays cached.
  // Simultaneous requests share the lookup.
  const both = { "robo-war": 199, "tall-tower": 199 };
  assert.deepEqual(await Promise.all([getEventFees(), getEventFees()]), [both, both]);
  assert.deepEqual(calls, { evt_a: 2, evt_b: 3 });

  // Expired while Eventrr is down: known fees survive.
  mock.timers.tick(5 * 60 * 1000 + 1);
  failures = { evt_a: 99, evt_b: 99 };
  assert.deepEqual(await getEventFees(), both);
  mock.restoreAll();
  mock.timers.reset();
});
