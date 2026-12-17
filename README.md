# Server for Technika 27

This repository contains the server-side code for Technika 27. The server is built using Fastify and TypeScript, with Supabase for auth and data and Cashfree for payments.

## Endpoints

All endpoints except the root and webhook endpoints need the user's Supabase access token as `Authorization: Bearer <token>`.

### Root

- `GET /`: Welcome message.
- `GET /health`: Health check.
- `GET /isBitEmail/:email`: Check whether an email belongs to a BIT Patna student.

### Alumni

- `POST /alumni/register`: Make a new registration as an alumni.
- `GET /alumni/status`: Get your alumni registration status.
- `GET /alumni/qr`: Return the QR data for the user's alumni registration.
- `POST /alumni/webhook`: Webhook endpoint for Cashfree to notify us about alumni payment status changes.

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

- `GET /event/registered`: Get all the events you registered for, as `{ events: { [eventId]: status } }`. Used by the delegate portal for the discounted fee.

  > **Note:** Reads the `event_registrations (user_id, event_id, status)` table and returns `{}` until that table exists.

## Database

Run the SQL files in `supabase/migrations/` in order on your Supabase project. `004_delegate_portal.sql` creates the `delegate_groups` and `delegate_registrations` tables. It is the same file as the frontend's `20261209000001_delegate_portal.sql` and is safe to run twice.

## Technologies Used

- **Fastify**: A fast and low-overhead web framework for Node.js.
- **TypeScript**: A strongly typed programming language that builds on JavaScript.
- **Supabase**: PostgreSQL database and authentication.
- **Cashfree**: Payment gateway (orders and payment links).
- **Zod**: Request validation.
- **Sentry**: Error tracking (optional).

## Setup Instructions

1. Install Node.js 18+ and pnpm if you haven't already.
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
| `CASHFREE_APP_ID` | Cashfree App ID | Yes |
| `CASHFREE_SECRET_KEY` | Cashfree Secret Key | Yes |
| `WEBHOOK_SECRET` | Webhook secret for signature verification | Yes |
| `SENTRY_DSN` | Sentry DSN for error tracking | No |
| `SENTRY_DISABLED` | Set to `true` to turn Sentry off | No |
| `BIT_EMAILS` | JSON array of extra emails treated as BIT Patna students | No |

### Frontend go-live

In the frontend's Vercel project, set `NEXT_PUBLIC_DELEGATE_PORTAL=open` and `NEXT_PUBLIC_DELEGATE_API_URL=<this server's BASE_URL>`. In the Cashfree dashboard, enable Payment Links for the same app ID.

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
│   └── utils.ts    # Utility functions
├── plugins/        # Fastify plugins
└── routes/
    ├── root.ts     # Root routes
    ├── alumni.ts   # Alumni registration
    ├── delegate.ts # Delegate portal (solo + group rooms)
    └── event.ts    # Event registration lookups
```

## Lore

The main goal of this project, apart from providing backend services for Technika 27, is to take the foundation laid by the [Technika 25 server](https://github.com/ikrishagarwal/technika-server) and rebuild it on a modern stack. Firebase made way for Supabase, so auth, data and access rules now live in one PostgreSQL database with row-level security. TiQR made way for Cashfree, with payments verified server-side against the gateway instead of trusting the browser.

The delegate system, the heart of the fest's registrations, was carried over and improved: solo passes, group rooms where the captain pays once for the whole contingent, fees computed on the server, and BIT Patna rules enforced at the API level. It sits behind the Harry Potter themed Technika 27 frontend, and every endpoint is shaped to match what that frontend expects.

Along the way, this was a chance to go deeper into Fastify, SQL migrations and Postgres constraints, payment webhooks done safely, and stricter type safety with Zod and TypeScript, while keeping the codebase small enough for the next team to pick up for Technika 28.

## Authors

- [KK](https://github.com/KK301-DEBUG): Technika 27

