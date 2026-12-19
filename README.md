# Server for Technika 27

This repository contains the server-side code for Technika 27. The server is built using Fastify and TypeScript, with Supabase for auth and data, and Eventrr and Cashfree for payments.

## Endpoints

All endpoints except `/`, `/health` and the webhooks need the user's Supabase access token as `Authorization: Bearer <token>`.

### Root

- `GET /`: Welcome message.
- `GET /health`: Health check.
- `GET /isBitEmail/:email`: Check whether your own email belongs to a BIT Patna student. Returns `{ success: true, isBitEmail: boolean }`. Signed in; 403 for any other email.

### Alumni

Paid through [Eventrr](https://eventrr-api-staging.onrender.com/docs/api/). The price is the `ticket_price` of the Eventrr event set in `EVENTRR_ALUMNI_EVENT_ID`.

- `POST /alumni/register`: Register as an alumni. Body `{ name, phone, yearOfPassing }`. The ticket email is always the signed-in account's (a body `email` is ignored). `yearOfPassing` is 1955 to the current year. Rate limit: 10/min per user. Returns `{ status: "pending_payment", bookingId, paymentUrl }` (open `paymentUrl` to pay) or `{ status: "confirmed" }`. Calling it again resumes the same booking and refreshes an expired link.
- `GET /alumni/status`: Get your alumni registration status (`pending_payment | confirmed | failed`, 404 = unregistered). Reads saved status from Supabase. Rate limit: 30/min per user.
- `POST /alumni/refresh`: Send `{"action":"status"}` to check payment with Eventrr, or `{"action":"resume"}` to continue checkout on the existing booking. Resume reuses a valid link. Rate limit: 10/min per user.
- `GET /alumni/qr`: Return the QR value of your paid alumni ticket. Rate limit: 30/min per user.

Alumni responses are sent with `Cache-Control: no-store`. Registering again: paid → `confirmed`; unpaid → always the same booking, reusing a valid link (if the link can't be refreshed, a 502 "Payment link unavailable, try again." and the next try reuses it); only a booking cancelled on Eventrr is replaced by a new one. A payable booking is never replaced, so no payment can be orphaned.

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
- `POST /delegate/webhook`: Webhook endpoint for Cashfree to notify us about delegate payment status changes.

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
- BIT Patna students (roll-number email or `profiles.is_bit`) get **403**: their pass is issued offline by the college.
- Fees are computed server-side (`src/constants.ts`): solo ₹499, or ₹399 with a confirmed event registration; group = ₹499 × room size. Keep these in sync with `fees` in the frontend's `src/lib/delegate/config.ts`.
- Payments use **Cashfree Payment Links**. Pending payments are re-checked with Cashfree on every status read; the webhook only triggers that re-check, so a forged call can't confirm anything.
- Joining or leaving a room with a pending group payment cancels that link, and the owner pays again for the new roster. Paid rooms are locked.
- `callbackUrl` is only honoured on `FRONT_END_BASE_URL` (or localhost outside production); otherwise the gateway returns to the matching portal page.

### Events

- `GET /event/registration-status`: Load `{ eligible, events }` for the signed-in user in one database request. Eligible users have a verified BIT Patna student email or a confirmed alumni, solo delegate, or group delegate pass.
- `POST /event/:eventId/register`: Check eligibility and save a confirmed registration in one database request. Returns `{ status: "confirmed" }` on success, including repeat requests for the same event. Returns 403 for ineligible accounts and 404 for unknown event slugs. Rate limit: 60/min per user.
- `GET /event/registered`: Read the user's registered events as `{ success, events: { [eventId]: status } }`. Used by the profile and the delegate discount.

These endpoints use Supabase for eligibility and registration. Deploy after applying migrations 007 and 008.

## Security notes

- CORS allows only `FRONT_END_BASE_URL` (and `localhost` when `NODE_ENV` is not `production`).
- 5xx responses carry a generic message unless thrown as `HttpError`; details are only in the server logs.
- Sentry never receives request bodies or emails.
- `axios` is pinned to `^1.22.0` via `pnpm.overrides` (cashfree-pg 4.x ships a vulnerable 1.7.7).

## Tests

`pnpm test` runs the alumni payment and free event signup tests against in-memory fakes of Supabase and Eventrr (no network or keys needed).

## Database

Run the SQL files in `supabase/migrations/` in order on your Supabase project:

1. `001_alumni_registrations.sql`: alumni registration table.
2. `002_registrations.sql`: legacy general registration table.
3. `003_contact_submissions.sql`: contact form submissions.
4. `004_delegate_portal.sql`: creates the `delegate_groups` and `delegate_registrations` tables. It is the same file as the frontend's `20261209000001_delegate_portal.sql` and is safe to run twice.
5. `005_alumni_eventrr.sql`: links each alumni registration to its Eventrr booking. The old Cashfree columns are kept and nullable for historic rows.
6. `006_drop_alumni_merchandise_size.sql`: drops the alumni `merchandise_size` column (the kit size field was removed).
7. `007_event_registrations.sql`: stores one confirmed free signup per account and event for `GET /event/registered`. Apply it before deploying the event signup routes.
8. `008_optimize_event_eligibility.sql`: reads eligibility and registrations in one database request and checks eligibility in the signup statement. Apply it before deploying the signup API.

## Technologies Used

- **Fastify**: A fast and low-overhead web framework for Node.js.
- **TypeScript**: A strongly typed programming language that builds on JavaScript.
- **Supabase**: PostgreSQL database and authentication.
- **Cashfree**: Payment gateway (orders and payment links).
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
| `NODE_ENV` | `development` / `production` (production uses live Cashfree) | No |
| `BASE_URL` | Public URL of this server (used for webhooks) | Yes in production |
| `FRONT_END_BASE_URL` | Frontend URL (payment return pages) | Yes in production |
| `SUPABASE_URL` | Supabase project URL | Yes |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase service role key | Yes |
| `CASHFREE_APP_ID` | Cashfree App ID (delegate portal) | Yes |
| `CASHFREE_SECRET_KEY` | Cashfree Secret Key | Yes |
| `EVENTRR_API_URL` | Eventrr API base URL | No (default: staging) |
| `EVENTRR_API_KEY` | Eventrr workspace API key (test or live) | Yes |
| `EVENTRR_WEBHOOK_SECRET` | Eventrr workspace webhook secret | Yes, for webhooks |
| `EVENTRR_ALUMNI_EVENT_ID` | Eventrr event for alumni passes | Yes, for alumni |
| `SENTRY_DSN` | Sentry DSN for error tracking | No |
| `SENTRY_DISABLED` | Set to `true` to turn Sentry off | No |
| `BIT_EMAILS` | JSON array of extra emails treated as BIT Patna students | No |

### Frontend go-live

In the frontend's Vercel project, set `NEXT_PUBLIC_DELEGATE_PORTAL=open` and `NEXT_PUBLIC_DELEGATE_API_URL=<this server's BASE_URL>`. <!-- TODO: verify these names; the current Technika 27 frontend reads NEXT_PUBLIC_API_URL / NEXT_PUBLIC_API_BASE_URL. --> In the Cashfree dashboard, enable Payment Links for the same app ID.

## Important Information

- Base URL: `http://localhost:3000`

## Project Structure

```
src/
├── server.ts       # Entry point
├── app.ts          # Fastify app configuration
├── sentry.ts       # Sentry error tracking setup
├── constants.ts    # Application constants (prices, statuses)
├── lib/
│   ├── auth.ts     # Supabase token validation
│   ├── supabase.ts # Supabase client initialization
│   ├── cashfree.ts # Cashfree orders + payment links
│   ├── events.ts   # Event registration lookups
│   ├── eventrr.ts  # Eventrr client + webhook verification
│   ├── alumni.ts   # Alumni booking state
│   └── utils.ts    # Utility functions
├── plugins/
│   └── eventrr-reconcile.ts # Re-checks pending Eventrr payments every 2 min
└── routes/
    ├── root.ts     # Root routes
    ├── alumni.ts   # Alumni registration
    ├── delegate.ts # Delegate portal (solo + group rooms)
    ├── eventrr.ts  # Eventrr webhook
    └── event.ts    # Event registration lookups
```

## Lore

The main goal of this project, apart from providing backend services for Technika 27, is to build a backend that is secure, simple and easy to hand over. Supabase handles auth and data, so users, profiles and registrations live in one PostgreSQL database protected by row-level security. Cashfree handles payments, and every payment is verified on the server against the gateway instead of trusting the browser.

The delegate system is the heart of the fest's registrations: solo passes, group rooms where the captain pays once for the whole contingent, fees computed on the server, and BIT Patna rules enforced at the API level. It powers the Harry Potter themed Technika 27 frontend, and every endpoint is shaped to match what that frontend expects.

Along the way, this was a chance to go deeper into Fastify, SQL migrations and Postgres constraints, payment webhooks done safely, and stricter type safety with Zod and TypeScript, while keeping the codebase small enough for the next team to pick up.

## Authors

- [KK](https://github.com/KK301-DEBUG): Technika 27

