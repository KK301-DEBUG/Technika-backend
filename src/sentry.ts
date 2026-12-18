import Sentry from "@sentry/node";

const sentryEnabled =
  !!process.env.SENTRY_DSN &&
  process.env.NODE_ENV === "production" &&
  process.env.SENTRY_DISABLED !== "true";

if (sentryEnabled) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    // Request bodies hold names, emails and phone numbers: never send them.
    sendDefaultPii: false,
    integrations: [Sentry.httpIntegration({ maxIncomingRequestBodySize: "none" })],
    beforeSend(event) {
      if (event.request) delete event.request.data;
      return event;
    },
    tracesSampleRate: 1.0,
    enableLogs: true,
  });

  console.log("Sentry initialized");
}
