import Fastify, { FastifyInstance, FastifyServerOptions } from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import Sentry from "@sentry/node";
import { readdirSync } from "node:fs";
import path from "node:path";
import { AuthUser } from "./lib/auth";
import { HttpError } from "./lib/utils";
import { FRONT_END_BASE_URL } from "./constants";

export interface AppOptions extends FastifyServerOptions {}

const options: AppOptions = {
  routerOptions: {
    ignoreTrailingSlash: true,
  },
  logger: {
    transport: {
      target: "pino-pretty",
      options: {
        colorize: true,
        translateTime: "HH:MM:ss",
        singleLine: false,
        ignore: "pid,hostname,reqId,responseTime,level",
      },
    },
  },
};

const app: FastifyInstance = Fastify(options);

// Only the frontend may call the API from a browser (plus localhost outside
// production). Auth is a bearer token, so no credentials/cookies are needed.
const allowedOrigin = new URL(FRONT_END_BASE_URL).origin;
const LOCALHOST = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
export const isAllowedOrigin = (origin: string) =>
  origin === allowedOrigin || (process.env.NODE_ENV !== "production" && LOCALHOST.test(origin));

app.register(cors, {
  origin: (origin, cb) => cb(null, !origin || isAllowedOrigin(origin)),
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
});

// Opt-in per route (`config.rateLimit`); runs after auth so it can key on the user.
app.register(rateLimit, {
  global: false,
  hook: "preHandler",
  keyGenerator: (request) => ((request as any).user as AuthUser | null)?.id ?? request.ip,
});

app.setErrorHandler((error, request, reply) => {
  const err = error as any;
  const code = Number(err.statusCode) || 500;
  const sentryEnabled =
    !!process.env.SENTRY_DSN &&
    process.env.NODE_ENV === "production" &&
    process.env.SENTRY_DISABLED !== "true";

  const user = (request as any).user as AuthUser | null;
  const headers = { ...request.headers };
  headers.authorization = "";

  if (code >= 400 && code < 500) {
    request.log.info(err);
  } else {
    request.log.error(err);

    if (sentryEnabled) {
      Sentry.captureException(error, {
        extra: {
          route: request.url,
          method: request.method,
          headers: headers,
          // No body or email: they carry names, emails and phone numbers.
          user: { uid: user?.id || "unauthenticated" },
        },
      });
    }
  }

  // 5xx: only our own HttpError messages are written for users; anything else
  // (e.g. Supabase errors) may leak internals, so it gets a generic message.
  const expose = code < 500 || error instanceof HttpError;
  return reply.code(code).send({
    error: true,
    message: (expose && err.message) || "Internal Server Error",
    details: (expose && err.error) || {},
  });
});

// Auto-load plugins and routes
const dirs = ["./plugins", "./routes"];

for (const dir of dirs) {
  const dirPath = path.join(__dirname, dir);
  try {
    for (const file of readdirSync(dirPath)) {
      if (file.endsWith(".ts") || file.endsWith(".js")) {
        app.register(require(path.join(dirPath, file)));
      }
    }
  } catch {
    // Directory doesn't exist yet, skip
  }
}

// Setup Sentry error handler in production
if (
  !!process.env.SENTRY_DSN &&
  process.env.NODE_ENV === "production" &&
  process.env.SENTRY_DISABLED !== "true"
) {
  Sentry.setupFastifyErrorHandler(app);
}

export default app;
export { app, options };
