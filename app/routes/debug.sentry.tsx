// Dev-only smoke test for the Sentry/GlitchTip integration. Hitting
// /debug/sentry throws an unhandled error in the loader, which the Sentry
// server SDK (see instrument.server.mjs) should capture and forward to the
// configured backend — a one-click way to confirm events actually flow.
//
//   1. docker compose -f observability/docker-compose.yml up -d
//   2. set SENTRY_DSN in .env, restart the dev server
//   3. open http://localhost:5173/debug/sentry
//   4. confirm the event appears at http://localhost:8000
//
// Guarded to development only: in production it 404s instead of throwing, so it
// never ships as a live error generator. A thrown Response (not an Error) is a
// normal control-flow signal in React Router and is NOT reported to Sentry.

import type { Route } from "./+types/debug.sentry";

export async function loader(_: Route.LoaderArgs) {
  if (process.env.NODE_ENV === "production") {
    throw new Response("Not Found", { status: 404 });
  }

  throw new Error("Sentry test error from /debug/sentry — if you see this in GlitchTip, it works.");
}
