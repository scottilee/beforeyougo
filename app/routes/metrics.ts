// Prometheus scrape endpoint — token-gated resource route.
//
// A resource route (no default component): React Router returns the loader's
// Response directly without SSR, so it never renders through entry.server and
// never counts itself in the HTTP histogram.
//
// DORMANT BY DEFAULT: with PROMETHEUS_METRICS_TOKEN unset this 404s, so a deploy that
// hasn't opted in exposes nothing. When set, Prometheus must send
// `Authorization: Bearer <PROMETHEUS_METRICS_TOKEN>` (see the observability stack's
// `apps` scrape job / .env.example). The exposition is aggregate counters only — no PII.

import type { Route } from "./+types/metrics";
import { metricsRegistry, renderMetrics } from "~/lib/metrics.server";

export async function loader({ request }: Route.LoaderArgs) {
  const token = process.env.PROMETHEUS_METRICS_TOKEN;
  // Not configured → behave as if the route doesn't exist.
  if (!token) return new Response("Not found", { status: 404 });

  if (request.headers.get("authorization") !== `Bearer ${token}`) {
    return new Response("Unauthorized", { status: 401 });
  }

  return new Response(await renderMetrics(), {
    headers: { "Content-Type": metricsRegistry.contentType },
  });
}
