# Technika Backend

Backend server for Technika '27 — alumni registration and the delegate portal (solo + group passes).

## Tech Stack

- **Runtime**: Node.js with TypeScript
- **Framework**: Fastify v5
- **Database**: Supabase (PostgreSQL)
- **Authentication**: Supabase Auth
- **Payments**: Cashfree PG SDK
- **Error Tracking**: Sentry (optional)

## Getting Started

### Prerequisites

- Node.js 18+
- pnpm (recommended) or npm

### Installation

```bash
# Install dependencies
pnpm install

# Copy environment variables
cp .env.example .env

# Configure your .env file with:
# - Supabase URL and Service Role Key
# - Cashfree credentials
# - Other environment variables
```

### Development

```bash
# Start development server with hot reload
pnpm dev
```

### Production

```bash
# Build TypeScript
pnpm build

# Start production server
pnpm start
```

## API Endpoints

### Root
- `GET /` - Health check
- `GET /isBitEmail/:email` - Check if email is a BIT Mesra email

### Alumni
- `POST /alumni/register` - Register as alumni (requires auth)
- `GET /alumni/status` - Get registration status (requires auth)
- `GET /alumni/qr` - Get QR code checksum for entry (requires auth)
- `POST /alumni/webhook` - Webhook callback for payment updates

### Events
- `GET /event/registered` - `{ events: { [eventId]: status } }` (requires auth). Reads `event_registrations (user_id, event_id, status)`; returns `{}` until that table exists.

### Delegate portal

Serves the frontend's `/delegate`, `/delegate-registration` and `/delegate-group-registration` pages (Technika-27 `feat/delegate-portal`, contract in its `src/lib/delegate/api.ts`). Ported from the 2K25 server, moved from Firebase/TiQR to Supabase/Cashfree. All routes need the user's Supabase access token as `Authorization: Bearer …` except the webhook.

| Method & path | Body | Success response |
| --- | --- | --- |
| `GET /delegate/status/user` | — | `{ status, isOwner, isMember, roomId, name, email, phone, college }`; 404 = no record |
| `GET /delegate/status/room/:roomId` | — | `{ roomId, owner, users[], status }`; 404 = deleted, 403 = not a member |
| `POST /delegate/register/self` | `{ name, phone, college, callbackUrl }` | `{ paymentUrl }` or `{ status: "confirmed" }` |
| `POST /delegate/create` | `{ name, phone, college }` | `{ roomId }` (returns the existing room if you already own one) |
| `POST /delegate/join` | `{ name, phone, college, roomId }` | `{ roomId }` |
| `DELETE /delegate/leave` | `{ roomId }` | 2xx (members only) |
| `DELETE /delegate/delete` | `{ roomId }` | 2xx (owner only; members are removed too) |
| `POST /delegate/register/group` | `{ roomId, callbackUrl }` | `{ paymentUrl }` or `{ status: "confirmed" }` (owner pays for everyone) |
| `POST /delegate/webhook` | Cashfree payment-link webhook | 200 |

Rules:

- `status` is `none | pending | confirmed | failed`. Conflicts (already in a room, already registered, room already paid) return **409**.
- BIT Patna students (roll-number email or `profiles.is_bit`) get **403**: their pass is issued offline.
- Fees are computed server-side (`src/constants.ts`): solo ₹499, or ₹399 with a confirmed event registration; group = ₹499 × room size. Keep these in sync with `fees` in the frontend's `src/lib/delegate/config.ts`.
- Payments use **Cashfree Payment Links**; `paymentUrl` is the link's https `link_url`. Pending payments are re-checked with Cashfree on every status read, so the webhook is only a speed-up. It just triggers that re-check, so a forged call can't confirm anything.
- Joining or leaving a room with a pending group payment cancels that link; the owner pays again for the new roster. Paid rooms are locked.
- `callbackUrl` is only honoured on `FRONT_END_BASE_URL` (or localhost outside production); otherwise the gateway returns to the matching portal page.

**Database:** run `supabase/migrations/004_delegate_portal.sql`. It is the same file as the frontend's `20261209000001_delegate_portal.sql`, idempotent, so either one is fine.

**Frontend go-live:** set `NEXT_PUBLIC_DELEGATE_PORTAL=open` and `NEXT_PUBLIC_DELEGATE_API_URL=<this server's BASE_URL>` in Vercel. In the Cashfree dashboard, enable Payment Links for the same app ID.

## Project Structure

```
src/
├── server.ts       # Entry point
├── app.ts          # Fastify app configuration
├── sentry.ts       # Sentry error tracking setup
├── constants.ts    # Application constants
├── lib/
│   ├── auth.ts     # Authentication utilities
│   ├── supabase.ts # Supabase client initialization
│   ├── cashfree.ts # Cashfree payment integration (orders + payment links)
│   ├── events.ts   # Event registration lookups (delegate discount)
│   └── utils.ts    # Utility functions
├── plugins/        # Fastify plugins
└── routes/
    ├── root.ts     # Root routes
    ├── alumni.ts   # Alumni registration routes
    ├── delegate.ts # Delegate portal (solo + group rooms)
    └── event.ts    # Event registration lookups
```

## Environment Variables

| Variable | Description | Required |
|----------|-------------|----------|
| `PORT` | Server port | No (default: 3000) |
| `NODE_ENV` | Environment (development/production) | No |
| `BASE_URL` | Backend base URL | No |
| `FRONT_END_BASE_URL` | Frontend base URL | No |
| `SUPABASE_URL` | Supabase project URL | Yes |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase service role key | Yes |
| `CASHFREE_APP_ID` | Cashfree App ID | Yes |
| `CASHFREE_SECRET_KEY` | Cashfree Secret Key | Yes |
| `WEBHOOK_SECRET` | Webhook secret for signature verification | Yes |
| `SENTRY_DSN` | Sentry DSN for error tracking | No |
| `BIT_EMAILS` | JSON array of whitelisted emails | No |

## License

CC BY-NC-SA 4.0
