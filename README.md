# Server for Technika 27

This repository contains the server-side code for Technika 27. The server is built using Fastify and TypeScript, with Supabase for auth and data, and Eventrr for payments.

## Endpoints

All endpoints except `/`, `/health` and the webhooks need the user's Supabase access token as `Authorization: Bearer <token>`.

### Root

- `GET /`: Welcome message.
- `GET /health`: Health check.
- `GET /isBitEmail/:email`: Check whether your own email belongs to a BIT Patna student. Returns `{ success: true, isBitEmail: boolean }`. Signed in; 403 for any other email.

### Alumni

Paid through [Eventrr](https://eventrr-api-staging.onrender.com/docs/api/). The price is the `ticket_price` of the Eventrr event set in `EVENTRR_ALUMNI_EVENT_ID`.

- `POST /alumni/register`: Register as an alumni. Body `{ name, phone, yearOfPassing }`. The ticket email is always the signed-in account's (a body `email` is ignored). `yearOfPassing` is 1955 to the current year. Rate limit: 10/min per user. Returns `{ status: "pending_payment", bookingId, paymentUrl }` (open `paymentUrl` to pay) or `{ status: "confirmed" }`. Calling it again resumes the same booking and refreshes an expired link.
- `GET /alumni/status`: Get your alumni registration status (`pending_payment | confirmed | failed`, 404 = `{ status: "unregistered", blocked? }`). Reads saved status from Supabase. Rate limit: 30/min per user.
- `POST /alumni/refresh`: Send `{"action":"status"}` to check payment with Eventrr, or `{"action":"resume"}` (default) to continue checkout on the existing booking. Returns `{ status, bookingId, ticketId?, paymentUrl? }` (resume reuses a valid link). Rate limit: 10/min per user.
- `GET /alumni/qr`: Return the QR value of your paid alumni ticket. Rate limit: 30/min per user.

Alumni responses are sent with `Cache-Control: no-store`. Registering again: paid → `confirmed`; unpaid → always the same booking, reusing a valid link (if the link can't be refreshed, a 502 "Payment link unavailable, try again." and the next try reuses it); only a booking cancelled on Eventrr, or `failed` there (link expired unpaid), is replaced by a new one. A payable booking is never replaced, so no payment can be orphaned.

### Eventrr

- `POST /eventrr/webhook`: Webhook endpoint for Eventrr to notify us about booking and payment changes. Set it as the workspace `webhook_url` (`${BASE_URL}/eventrr/webhook`, must be public https). Requests are verified with `EVENTRR_WEBHOOK_SECRET`. Manual refresh checks Eventrr on demand. Background reconciliation (`src/plugins/eventrr-reconcile.ts`) checks recent pending bookings in rotating batches every two minutes. Page loads read saved status from Supabase.

### Delegate

- `POST /delegate/create`: Create a new room for group delegate registration.
- `POST /delegate/join`: Join a group delegate room with the room code.
- `DELETE /delegate/leave`: Leave the delegate room you are a part of.
- `DELETE /delegate/delete`: Delete the delegate room you created. All members are removed with it.
- `GET /delegate/status/user`: Get your delegate registration status (per user).
- `GET /delegate/status/room/:roomId`: Get the status of a delegate room by its room ID.

  > **Note:** You must be a part of the room to access this endpoint.

- `POST /delegate/register/self`: Register a delegate pass for yourself (individual).
- `POST /delegate/register/group`: Register passes for all members in your delegate room (group owner exclusive).
- `GET /delegate/qr`: QR of your own entry ticket once your pass is paid. In a group room each member gets their own ticket.

#### Request & response reference

| Method & path | Body | Success response |
| --- | --- | --- |
| `GET /delegate/status/user` | — | `{ status, isOwner, isMember, roomId, name, email, phone, college }`; 404 = no record |
| `GET /delegate/status/room/:roomId` | — | `{ roomId, owner, users[], status }`; 404 = deleted, 403 = not a member |
| `POST /delegate/register/self` | `{ name, phone, college, callbackUrl }` | `{ paymentUrl }` or `{ status: "confirmed" }` |
| `POST /delegate/create` | `{ name, phone, college }` | `{ roomId }` (returns the existing room if you already own one) |
| `POST /delegate/join` | `{ name, phone, college, roomId }` | `{ roomId }` |
| `DELETE /delegate/leave` | `{ roomId }` | 2xx (members only) |
| `DELETE /delegate/delete` | `{ roomId }` | 2xx (owner only) |
| `POST /delegate/register/group` | `{ roomId, callbackUrl }` | `{ paymentUrl }` or `{ status: "confirmed" }` |

#### Rules

- `status` is `none | pending | confirmed | failed`. Conflicts (already in a room, already registered, room already paid) return **409**.
- **Who may buy what** (same as 2K25, `src/lib/eligibility.ts`): BIT Patna students (verified roll-number email or `profiles.is_bit`) get no delegate pass, accommodation or alumni pass (their pass is issued offline); paid alumni get no delegate pass or accommodation; paid delegates get no alumni pass. Blocked requests return **403** with the reason, and the `/delegate/status/user`, `/accommodation/status` and `/alumni/status` 404 responses carry it as `blocked` so the site can show it before the form.
- Fees come from Eventrr: the `ticket_price` of `EVENTRR_DELEGATE_EVENT_ID` (₹699) per paid delegate. Solo registration is one ticket at the event price. For a group, the owner pays once for the room: every fifth member is free, so the booking amount is the event price multiplied by `members - floor(members / 5)`. Eventrr receives one paid ticket per paid pass in the booking; members receive those tickets in room order. Each free pass is issued as its own complimentary ticket and emailed to that member. Keep `fees` in the frontend's `src/lib/delegate/config.ts` in sync for display.
- Rooms hold at most **10** delegates; joining a full room returns 409.
- Pending payments are re-checked with Eventrr on every status read, by the Eventrr webhook (`metadata.kind = "delegate"`) and by the 2-minute reconcile.
- Joining or leaving a room with a pending group payment cancels that booking, and the owner pays again for the new roster. Paid rooms are locked, and a booking paid in the meantime is never cancelled. A group payment confirms only the members covered by its ticket quantity; any other unpaid room members are removed and may register again.
- Delegate room reads are limited to 60 requests per minute per user. Delegate writes are limited to 10 per minute per user.
- `callbackUrl` is only honoured on `FRONT_END_BASE_URL`; otherwise the gateway returns to the matching portal page.

### Accommodation

Same as Technika 2K25: ₹1,499, 3 nights with meals, paid through Eventrr (`EVENTRR_ACCOMMODATION_EVENT_ID`, its `ticket_price` is the fee). Not for BIT Patna students or paid alumni (403). Run `supabase/migrations/007_accommodation.sql` first. Works like alumni:

- `POST /accommodation/register`: Body `{ name, phone, college, preferences? }`. Returns `{ status: "pending_payment", bookingId, paymentUrl }` or `{ status: "confirmed" }`; calling it again resumes the same booking.
- `POST /accommodation/refresh`: re-check payment; fresh link if still unpaid.
- `GET /accommodation/status`: `{ status, details }` (404 = none).
- `GET /accommodation/qr`: QR of the paid stay ticket.

**Export:** use the `accommodation_export` view (Supabase, Table Editor or `select * from accommodation_export`, then download CSV). It lists every paid stay: normal accommodation tickets and Youth Parliament + Accommodation tickets (`ticket` column).

### Events

- **BIT Patna students** (verified roll-number email or `profiles.is_bit`): every event free, including Campus Quest, which is only for BIT Patna students.
- **Paid alumni or delegate pass:** solo events free (`SOLO_SLUGS`), other events at their fee.
- **Everyone else:** pays the event's fee through Eventrr.
- **Campus Quest** (`campus-quest`) is reserved for BIT Patna students. It is hidden from fee listings and registration is rejected for all other users, including paid alumni and delegates.
- **Competitive Programming** (`competitive-programming`) is a solo event. Its team fee and team registration are unavailable; existing pending team bookings can still be resumed and completed without changing their roster.

Fees come from `EVENTRR_EVENT_IDS` (`{"<slug>":"<Eventrr event id>"}`); the fee is that Eventrr event's `ticket_price`, and pausing it closes paid registration. An event with no fee set can only be joined by those who get it free. Events are identified by their slug (`slug` in the frontend's `src/lib/events-data.ts`; keep `EVENT_SLUGS`, `SOLO_SLUGS` and `BIT_ONLY_SLUGS` in `src/lib/events.ts` in sync with the frontend's event data). Run migrations `008`, `009`, `010` and `013` first.

Extra keys: `"<slug>:team"` is a separate team fee, `"<slug>:stay"` a solo entry with accommodation in one ticket (Youth Parliament: solo ₹799, with accommodation ₹1,499). The stay ticket follows the accommodation rules (not for BIT Patna students, paid alumni or anyone who already has a paid stay), and its holders can't book accommodation again. Register with `entry: "stay"`; its fee is in `stayFees`.

- `GET /event/registration-status`: `{ success: true, eligible, access: "all" | "solo" | null, fees: { [slug]: rupees }, teamFees: { [slug]: rupees }, teams: { [slug]: { min, max, solo? } }, events: { [slug]: status } }`. `fees` is for this user: 0 = free, unlisted = closed. `teamFees` lists only events with a separate team fee (`"<slug>:team"` in `EVENTRR_EVENT_IDS`). `teams` gives team sizes including the leader; `solo` means the event can also be entered alone. Pending payments are re-checked with Eventrr.
- `POST /event/:slug/register`: body `{ entry?: "solo" | "team", name?, phone?, college?, members? }`. `members` is for teams only, without the leader: `[{ name, email, phone, college }]`. The leader's missing details come from their profile, and a pending registration may send an empty body to get its payment link again. Returns `{ success: true, status: "confirmed" }` or `{ success: true, status: "pending_payment", paymentUrl }`; retries reuse the same booking. 403 if closed for you, 404 for an unknown or removed slug. When switching entry type or moving from paid to free, a pending booking must be cancelled before the registration is reset; if cancellation fails, the existing registration remains in place.
- `GET /event/registered`: `{ success: true, events: { [slug]: status } }` (dashboard, common room).

### Merchandise

The Technika Zipper, paid through Eventrr. The price per piece is the `ticket_price` of `EVENTRR_MERCH_EVENT_ID` (₹999; keep `PRODUCT.price` in the frontend's `merch-experience.tsx` in sync for display). Open to every signed-in user, any number of orders, at most **10** pieces per order (Eventrr's per-booking limit). Run `supabase/migrations/011_merch_orders.sql` first. Statuses are `PAID | PENDING | FAILED`, as the merch page expects.

- `POST /merch/order`: body `{ name, phone, college, item: { type: "jacket", size, quantity } }`, or `items: [...]` for several sizes (`items` wins if both are sent). Sizes: S, M, L, XL, XXL, 3XL. Returns `{ success, orderId, status, paymentUrl }`. Repeating an unpaid order with the same pieces resumes it. 503 while `EVENTRR_MERCH_EVENT_ID` is unset. Rate limit: 10/min per user.
- `GET /merch/orders`: `{ success, orders: [{ id, paymentStatus, paymentUrl, amount, item, items }] }`, newest first. `item` sums up the order, `items` lists each size. The 5 newest unpaid orders are re-checked with Eventrr.
- `GET /merch/order/:id`: one of your orders, re-checked with Eventrr while unpaid. Returns the same fields plus `orderId` and `status`.

### Contact form database limits

Apply `supabase/migrations/012_contact_limits.sql` after migration `003_contact_submissions.sql`. It adds a trigger that validates and normalizes public contact submissions, sets `status` and `created_at` in the database, and enforces rate limits for inserts made with the Supabase `anon` or `authenticated` roles.

The trigger limits each client IP to 10 submissions per hour and all clients together to 100 per hour. It trims names and messages, lowercases emails, checks field lengths and formats and category values, and prefixes messages that begin with `=`, `+`, `@` or `-` so they are treated as text when copied to a spreadsheet. Existing rows are not changed. Browser roles can insert only `name`, `email`, `category`, `message` and `created_at`; they cannot read the rate-limit table. The dashboard and service role are not subject to these trigger limits.

## Security notes

- CORS allows only `FRONT_END_BASE_URL` (and `localhost` when `NODE_ENV` is not `production`).
- 5xx responses carry a generic message unless thrown as `HttpError`; details are only in the server logs.
- Sentry never receives request bodies or emails.

## Tests

`pnpm test` runs the alumni, delegate, accommodation, event and merch tests against in-memory fakes of Supabase and Eventrr (no network or keys needed).

## Database

Run the SQL files in `supabase/migrations/` in order on your Supabase project:

1. `001_alumni_registrations.sql`: alumni registration table.
2. `002_registrations.sql`: legacy general registrations table (unused by the current routes).
3. `003_contact_submissions.sql`: contact form submissions.
4. `004_delegate_portal.sql`: creates the `delegate_groups` and `delegate_registrations` tables. It is the same file as the frontend's `20261209000001_delegate_portal.sql` and is safe to run twice.
5. `005_alumni_eventrr.sql`: links each alumni registration to its Eventrr booking. The old Cashfree columns are kept and nullable for historic rows.
6. `006_drop_alumni_merchandise_size.sql`: drops the alumni `merchandise_size` column (the kit size field was removed).
7. `007_accommodation.sql`: accommodation bookings.
8. `008_event_registrations.sql`: event registrations (one row per user per event slug).
9. `009_event_fees.sql`: payment columns for paid event registrations.
10. `010_event_teams.sql`: team details for event registrations.
11. `011_merch_orders.sql`: merchandise orders.
12. `012_contact_limits.sql`: database validation and rate limits for public contact form submissions.
13. `013_event_accommodation.sql`: event tickets with accommodation, and the `accommodation_export` view.

## Technologies Used

- **Fastify**: A fast and low-overhead web framework for Node.js.
- **TypeScript**: A strongly typed programming language that builds on JavaScript.
- **Supabase**: PostgreSQL database and authentication.
- **Eventrr**: Ticketing and payments (PhonePe payment links).
- **Zod**: Request validation.
- **Sentry**: Error tracking (optional).

## Setup Instructions

1. Install Node.js 20+ (required by Fastify 5) and pnpm 10 (the repo pins `pnpm@10.6.2`).
2. Run `pnpm install`.
3. Make a copy of `.env.example` and rename it to `.env`. Fill in the required environment variables (see below).
4. Run the migrations in `supabase/migrations/` on your Supabase project.
5. Run `pnpm dev` to start the server in development mode with hot reload.
6. For production, run `pnpm build` and then `pnpm start`.

### Environment Variables

| Variable | Description | Required |
| --- | --- | --- |
| `PORT` | Server port | No (default: 3000) |
| `NODE_ENV` | `development` / `production` | No |
| `BASE_URL` | Public URL of this server (used for webhooks) | Yes in production |
| `FRONT_END_BASE_URL` | Frontend URL (payment return pages) | Yes in production |
| `SUPABASE_URL` | Supabase project URL | Yes |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase service role key | Yes |
| `EVENTRR_API_URL` | Eventrr API base URL | No (default: staging) |
| `EVENTRR_API_KEY` | Eventrr workspace API key (test or live) | Yes |
| `EVENTRR_WEBHOOK_SECRET` | Eventrr workspace webhook secret | Yes, for webhooks |
| `EVENTRR_ALUMNI_EVENT_ID` | Eventrr event for alumni passes | Yes, for alumni |
| `EVENTRR_DELEGATE_EVENT_ID` | Eventrr event for delegate passes (₹699 per person) | Yes, for delegates |
| `EVENTRR_ACCOMMODATION_EVENT_ID` | Eventrr event for accommodation (₹1,499) | Yes, for accommodation |
| `EVENTRR_MERCH_EVENT_ID` | Eventrr event for merchandise (₹999 per piece) | Yes, for merch |
| `EVENTRR_EVENT_IDS` | Paid events: `{"<slug>":"<Eventrr event id>"}` (see Events) | No (no paid events) |
| `SENTRY_DSN` | Sentry DSN for error tracking | No |
| `SENTRY_DISABLED` | Set to `true` to turn Sentry off | No |
| `BIT_EMAILS` | JSON array of extra emails treated as BIT Patna students | No |

### Frontend go-live

In the frontend's Vercel project, set `NEXT_PUBLIC_API_URL=<this server's BASE_URL>` (used by alumni, delegate, accommodation and events) and `NEXT_PUBLIC_DELEGATE_PORTAL=open` to show the delegate portal. Set the Eventrr workspace `webhook_url` to `${BASE_URL}/eventrr/webhook`.

## Important Information

- Base URL: `http://localhost:3000`

## Project Structure

```text
src/
├── server.ts       # Entry point
├── app.ts          # Fastify app configuration
├── sentry.ts       # Sentry error tracking setup
├── constants.ts    # Application constants (statuses)
├── lib/
│   ├── auth.ts     # Supabase token validation
│   ├── supabase.ts # Supabase client initialization
│   ├── eligibility.ts # Cross-pass & BIT student eligibility rules
│   ├── events.ts   # Event registration (free BIT / solo passes, Eventrr fees for others)
│   ├── delegate.ts # Delegate booking state (solo + group)
│   ├── accommodation.ts # Accommodation booking state
│   ├── merch.ts    # Merch items + order payment state
│   ├── reconcile.ts # Shared pending-payment re-check
│   ├── eventrr.ts  # Eventrr client + webhook verification
│   ├── alumni.ts   # Alumni booking state
│   └── utils.ts    # Utility functions
├── plugins/
│   └── eventrr-reconcile.ts # Re-checks pending Eventrr payments every 2 min
└── routes/
    ├── root.ts     # Root routes
    ├── alumni.ts   # Alumni registration
    ├── delegate.ts # Delegate portal (solo + group rooms)
    ├── accommodation.ts # Accommodation booking
    ├── merch.ts    # Merchandise orders
    ├── eventrr.ts  # Eventrr webhook
    └── event.ts    # Event registration
```

## Lore

The main goal of this project, apart from providing backend services for Technika 27, is to build a backend that is secure, simple and easy to hand over. Supabase handles auth and data, so users, profiles and registrations live in one PostgreSQL database protected by row-level security. Eventrr handles payments, and every payment is verified on the server against the gateway instead of trusting the browser.

The delegate system is the heart of the fest's registrations: solo passes, group rooms where the captain pays once for the whole contingent, fees computed on the server, and BIT Patna rules enforced at the API level. It powers the Harry Potter themed Technika 27 frontend, and every endpoint is shaped to match what that frontend expects.

Along the way, this was a chance to go deeper into Fastify, SQL migrations and Postgres constraints, payment webhooks done safely, and stricter type safety with Zod and TypeScript, while keeping the codebase small enough for the next team to pick up.

## Authors

- [KK](https://github.com/KK301-DEBUG): Technika 27
