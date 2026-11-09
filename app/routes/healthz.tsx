// Liveness endpoint for Docker HEALTHCHECK, reverse-proxy readiness, and uptime
// monitors. Intentionally shallow (no DB round-trip) so it reflects "the server
// is up and serving" rather than full dependency health.

import type { Route } from "./+types/healthz";

export async function loader(_: Route.LoaderArgs) {
  return Response.json({ status: "ok", uptime: Math.round(process.uptime()) });
}
