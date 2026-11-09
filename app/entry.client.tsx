import { startTransition, StrictMode } from "react";
import { hydrateRoot } from "react-dom/client";
import { HydratedRouter } from "react-router/dom";
import * as Sentry from "@sentry/react-router";
import { browserTracingIntegration } from "@sentry/react-router";
import { redact, scrubBreadcrumb, scrubEventUrls } from "~/lib/privacy";

// Polyfill Array.prototype.at for older browsers (Safari < 15.4, older embedded
// WebViews). The web-vitals INP code bundled by posthog-js calls `.at(-1)`;
// without it that throws "undefined is not a function" on every page load.
// `.at` is ES2022; this is a trivial index shim — no dependency. Runs before any
// posthog/web-vitals code (module side effect, ahead of hydration below).
if (!Array.prototype.at) {
  Object.defineProperty(Array.prototype, "at", {
    value: function at(this: unknown[], n: number) {
      n = Math.trunc(n) || 0;
      if (n < 0) n += this.length;
      return n < 0 || n >= this.length ? undefined : this[n];
    },
    writable: true,
    configurable: true,
  });
}

// Browser Sentry — dormant unless SENTRY_DSN was injected into window.__ENV by
// root.tsx (which only happens when the server has SENTRY_DSN set).
const sentryDsn = window.__ENV?.SENTRY_DSN;
if (sentryDsn) {
  Sentry.init({
    dsn: sentryDsn,
    environment: import.meta.env.MODE,
    // Sentry 11 infers the visitor's IP into `user` by default. Users are
    // attributed by id only (set server-side), never by IP.
    dataCollection: { userInfo: false },
    tracesSampleRate: import.meta.env.PROD ? 0.2 : 1.0,
    integrations: [browserTracingIntegration()],
    // Filter browser noise that isn't an app bug.
    ignoreErrors: [
      "ResizeObserver loop limit exceeded",
      "ResizeObserver loop completed with undelivered notifications.",
      "Non-Error promise rejection captured",
      /Failed to fetch/i,
      /NetworkError/i,
      /Load failed/i,
    ],
    // Ignore errors thrown by browser extensions / non-app origins.
    denyUrls: [/extensions\//i, /^chrome:\/\//i, /^moz-extension:\/\//i, /^safari-extension:\/\//i],
    beforeSend(event) {
      if (event.extra) event.extra = redact(event.extra);
      // Drop request headers/cookies entirely — never needed for debugging here.
      if (event.request) {
        delete event.request.cookies;
        delete event.request.headers;
      }
      // Page URLs can carry one-tap tokens and codes (?t=, ?code=): send shapes only.
      return scrubEventUrls(event);
    },
    beforeBreadcrumb: (breadcrumb) => scrubBreadcrumb(breadcrumb),
  });
}

startTransition(() => {
  hydrateRoot(
    document,
    <StrictMode>
      <HydratedRouter />
    </StrictMode>,
  );
});
