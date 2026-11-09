import { type RouteConfig } from "@react-router/dev/routes";
import { flatRoutes } from "@react-router/fs-routes";

// Ignore co-located test files so fs-routes doesn't treat e.g. `ingest.test.ts`
// as a route module — that bundles vitest into the server build and crashes SSR
// ("Vitest failed to access its internal state").
export default flatRoutes({
  ignoredRouteFiles: ["**/*.test.{ts,tsx}", "**/*.spec.{ts,tsx}"],
}) satisfies RouteConfig;
