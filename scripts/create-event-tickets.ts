/**
 * Creates one Eventrr event per paid festival event and prints EVENTRR_EVENT_IDS.
 * Fees: registration fee sheet (Technika '27). Keys: `slug` in the frontend's
 * src/lib/events-data.ts, plus ":team" for a separate team fee and ":stay" for solo + accommodation. Safe to re-run: events that already exist (same
 * name) are reused, never duplicated.
 *
 *   pnpm tsx scripts/create-event-tickets.ts           # dry run
 *   pnpm tsx scripts/create-event-tickets.ts --apply   # create on Eventrr
 */
import "dotenv/config";

const EVENTS: { slug: string; name: string; price: number }[] = [
  // Technical
  { slug: "competitive-programming", name: "Competitive Programming", price: 99 },
  { slug: "ampere-assemble", name: "Ampere Assemble", price: 99 },
  { slug: "robo-war", name: "Robo War", price: 199 },
  { slug: "robo-race-dirt-race", name: "Robo Race (Dirt Race)", price: 199 },
  { slug: "tall-tower", name: "Tall Tower", price: 99 },
  { slug: "bridge-the-gap", name: "Bridge the Gap", price: 99 },
  { slug: "startup-sphere", name: "Startup Sphere", price: 149 },
  { slug: "multisim-maverick", name: "Multisim Maverick", price: 99 },
  { slug: "cad-modelling", name: "CAD Modelling", price: 99 },
  { slug: "brain-brawl", name: "Brain Brawl", price: 199 },
  { slug: "utility-bot", name: "Utility Bot (Utility Machine)", price: 99 },
  { slug: "prompt-race", name: "Prompt Race", price: 99 },
  { slug: "speed-typing", name: "Speed Typing", price: 99 },
  // Cultural
  { slug: "solo-saga", name: "Solo Saga (Solo Dance)", price: 199 },
  { slug: "exuberance", name: "Exuberance (Group Dance)", price: 499 },
  { slug: "raag-unreleased", name: "Raag Unreleased (Solo Music)", price: 149 },
  { slug: "fusion-fiesta", name: "Fusion Fiesta (Group Music)", price: 399 },
  { slug: "ekanki", name: "Ekanki (Mono Act)", price: 149 },
  { slug: "matargasthi", name: "Matargasthi (Group Act)", price: 599 },
  { slug: "kavi-sammelan", name: "Kavi Sammelan (Sufi Night)", price: 149 },
  { slug: "youth-parliament", name: "Youth Parliament (Participant)", price: 799 },
  { slug: "youth-parliament:stay", name: "Youth Parliament + Stay", price: 1499 },
  { slug: "youth-parliament:team", name: "Youth Parliament (Team)", price: 499 },
  { slug: "fashion-insta", name: "Fashion Insta (Participant)", price: 199 },
  { slug: "fashion-insta:team", name: "Fashion Insta (Team)", price: 699 },
  { slug: "poetry", name: "Poetry", price: 149 },
  { slug: "wall-painting", name: "Wall Painting", price: 149 },
  { slug: "pencil-sketching", name: "Pencil Sketching", price: 149 },
  { slug: "art-attack", name: "Art Attack", price: 149 },
  // Fun & Arena
  { slug: "speed-cubing", name: "Speed Cubing", price: 149 },
  { slug: "bgmi-blitz", name: "BGMI Blitz", price: 149 },
  { slug: "legacy-of-valor", name: "Legacy of Valor", price: 149 },
  { slug: "battle-for-booyah", name: "Battle for Booyah", price: 149 },
  { slug: "creator-war", name: "Creator War", price: 199 },
];

const API_URL = (process.env.EVENTRR_API_URL || "https://eventrr-api-staging.onrender.com").replace(/\/+$/, "");
const KEY = process.env.EVENTRR_API_KEY || "";
const apply = process.argv.includes("--apply");

async function call(method: string, path: string, body?: unknown, idem?: string) {
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${KEY}`,
      Accept: "application/json",
      ...(body !== undefined && { "Content-Type": "application/json" }),
      ...(idem && { "Idempotency-Key": idem }),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data: any = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${data?.error?.message ?? ""}`);
  return data;
}

async function main() {
  if (!KEY) throw new Error("EVENTRR_API_KEY is not set");
  const list = await call("GET", "/v1/events?limit=100");
  const existing = new Map<string, { id: string; ticket_price: number; livemode: boolean }>(
    (list.data ?? list).map((e: any) => [e.name, e]),
  );

  const ids: Record<string, string> = {};
  for (const ev of EVENTS) {
    const name = `Technika 27 - ${ev.name}`;
    const found = existing.get(name);
    if (found) {
      const note = found.ticket_price === ev.price * 100 ? "" : ` (fee on Eventrr is ₹${found.ticket_price / 100}, sheet says ₹${ev.price})`;
      console.log(`exists   ${found.id}  ₹${ev.price}  ${name}${note}`);
      ids[ev.slug] = found.id;
      continue;
    }
    if (!apply) {
      console.log(`would create        ₹${ev.price}  ${name}`);
      continue;
    }
    const created = await call(
      "POST",
      "/v1/events",
      {
        name,
        ticket_price: ev.price * 100,
        description: `Technika '27 registration: ${ev.name}. One registration per person or team.`,
        metadata: { kind: "event", slug: ev.slug },
      },
      `technika27-event-${ev.slug.replace(":", "-")}`,
    );
    console.log(`created  ${created.id}  ₹${ev.price}  ${name}  livemode=${created.livemode}`);
    ids[ev.slug] = created.id;
  }
  console.log(`\nEVENTRR_EVENT_IDS=${JSON.stringify(ids)}`);
  if (!apply) console.log("\nDry run. Re-run with --apply to create the missing events.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
