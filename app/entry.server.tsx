// Custom server entry (was the framework default) — exists to stamp security
// headers (incl. a per-request nonce CSP) on every document response and to
// report unhandled loader/action errors.

import { randomBytes } from "node:crypto";
import { PassThrough } from "node:stream";

import type { EntryContext, HandleErrorFunction, RouterContextProvider } from "react-router";
import { createReadableStreamFromReadable } from "@react-router/node";
import { ServerRouter } from "react-router";
import { isbot } from "isbot";
import { renderToPipeableStream } from "react-dom/server";
import * as Sentry from "@sentry/react-router";

import { getAuthFromRequest } from "./auth/auth";
import { logger } from "./lib/logger.server";
import {
  httpRequestDuration,
  httpRequestsInFlight,
  httpRequestsTotal,
  recordAppError,
} from "./lib/metrics.server";
import { NonceContext } from "./lib/nonce-context";
import { scrubPath } from "./lib/privacy";
import { setSecurityHeaders } from "./lib/security-headers.server";

// Coarse, low-cardinality route label for errors. handleError only has the
// request (no matched route), so use the first path segment — bounded to the
// number of top-level routes, never a slug/id.
function errorRoute(request: Request): string {
  try {
    return new URL(request.url).pathname.split("/").filter(Boolean)[0] ?? "root";
  } catch {
    return "unknown";
  }
}

// Report errors thrown in loaders/actions to Sentry (no-op until SENTRY_DSN is
// set — see instrument.server.mjs). Thrown Responses (4xx/redirects) are control
// flow, not errors, and React Router never routes them here.
export const handleError: HandleErrorFunction = async (error, { request }) => {
  // Don't report aborted requests — user navigated away before the response finished.
  if (request.signal.aborted) return;
  // Count first (alertable rate) — a thrown error here surfaces as a 500.
  recordAppError(errorRoute(request), 500);
  // Attribute to the signed-in user (id only — never PII) and attach request
  // context. getAuthFromRequest is read-only and never throws, but guard anyway
  // so error reporting can't itself throw.
  const userId = await getAuthFromRequest(request).catch(() => null);

  // Logged as well as reported. Sentry is dormant until SENTRY_DSN is set, so
  // without this an unhandled loader/action error is completely invisible —
  // the browser shows the error boundary and the server says nothing at all.
  const route = scrubPath(request.url);
  logger.error("unhandled error in a loader or action", {
    route,
    method: request.method,
    error: error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error),
  });

  // The SHAPE of the request, never the request: a raw URL would hand a third
  // party record ids and search terms, none of which is needed to fix the bug.
  Sentry.captureException(error, {
    user: userId ? { id: userId } : undefined,
    extra: { route, method: request.method },
  });
};

const ABORT_DELAY = 5_000;

// Matched route id (e.g. "routes/profile") for the HTTP histogram — a stable,
// low-cardinality label, unlike the raw URL path. Resource routes that return a
// Response from their loader (healthz, metrics, …) don't render through here, so
// they're naturally excluded.
function routeLabel(routerContext: EntryContext): string {
  const matches = (
    routerContext as { staticHandlerContext?: { matches?: { route: { id: string } }[] } }
  ).staticHandlerContext?.matches;
  return matches?.[matches.length - 1]?.route.id ?? "unknown";
}

export default function handleRequest(
  request: Request,
  responseStatusCode: number,
  responseHeaders: Headers,
  routerContext: EntryContext,
  _loadContext: RouterContextProvider,
) {
  // One CSP nonce per request, threaded to React (its bootstrap scripts, via
  // <ServerRouter nonce>) and to root.tsx (its inline scripts, via NonceContext)
  // so the strict script-src policy admits exactly those and nothing else.
  const nonce = randomBytes(16).toString("base64");
  const labels = { method: request.method, route: routeLabel(routerContext) };
  httpRequestsInFlight.inc();
  const endTimer = httpRequestDuration.startTimer(labels);
  const render = isbot(request.headers.get("user-agent") || "")
    ? handleBotRequest(request, responseStatusCode, responseHeaders, routerContext, nonce)
    : handleBrowserRequest(request, responseStatusCode, responseHeaders, routerContext, nonce);
  // Observe on settle (shell ready ≈ time to first byte). dec in both paths so
  // the in-flight gauge can't leak on a render error.
  return render.then(
    (response) => {
      const status = String((response as Response).status);
      endTimer({ status });
      httpRequestsTotal.inc({ ...labels, status });
      httpRequestsInFlight.dec();
      return response;
    },
    (error) => {
      endTimer({ status: "500" });
      httpRequestsTotal.inc({ ...labels, status: "500" });
      httpRequestsInFlight.dec();
      throw error;
    },
  );
}

function handleBotRequest(
  request: Request,
  responseStatusCode: number,
  responseHeaders: Headers,
  routerContext: EntryContext,
  nonce: string,
) {
  return new Promise((resolve, reject) => {
    let shellRendered = false;
    const { pipe, abort } = renderToPipeableStream(
      <NonceContext.Provider value={nonce}>
        <ServerRouter context={routerContext} url={request.url} nonce={nonce} />
      </NonceContext.Provider>,
      {
        nonce,
        onAllReady() {
          shellRendered = true;
          const body = new PassThrough();
          const stream = createReadableStreamFromReadable(body);
          responseHeaders.set("Content-Type", "text/html");
          setSecurityHeaders(responseHeaders, nonce);
          resolve(
            new Response(stream, {
              headers: responseHeaders,
              status: responseStatusCode,
            }),
          );
          pipe(body);
        },
        onShellError(error: unknown) {
          reject(error);
        },
        onError(error: unknown) {
          responseStatusCode = 500;
          if (shellRendered) console.error(error);
        },
      },
    );
    setTimeout(abort, ABORT_DELAY);
  });
}

function handleBrowserRequest(
  request: Request,
  responseStatusCode: number,
  responseHeaders: Headers,
  routerContext: EntryContext,
  nonce: string,
) {
  return new Promise((resolve, reject) => {
    let shellRendered = false;
    const { pipe, abort } = renderToPipeableStream(
      <NonceContext.Provider value={nonce}>
        <ServerRouter context={routerContext} url={request.url} nonce={nonce} />
      </NonceContext.Provider>,
      {
        nonce,
        onShellReady() {
          shellRendered = true;
          const body = new PassThrough();
          const stream = createReadableStreamFromReadable(body);
          responseHeaders.set("Content-Type", "text/html");
          setSecurityHeaders(responseHeaders, nonce);
          resolve(
            new Response(stream, {
              headers: responseHeaders,
              status: responseStatusCode,
            }),
          );
          pipe(body);
        },
        onShellError(error: unknown) {
          reject(error);
        },
        onError(error: unknown) {
          responseStatusCode = 500;
          if (shellRendered) console.error(error);
        },
      },
    );
    setTimeout(abort, ABORT_DELAY);
  });
}
