# Technika Backend

Backend server for Technika - Alumni Registration System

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
- `POST /alumni/callback` - Webhook callback for payment updates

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
│   ├── cashfree.ts # Cashfree payment integration
│   └── utils.ts    # Utility functions
├── plugins/        # Fastify plugins
└── routes/
    ├── root.ts     # Root routes
    └── alumni.ts   # Alumni registration routes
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
