// Security headers for every response the app sends.
//
// Two layers:
//   - BASELINE (HSTS, nosniff, frame options, referrer policy) — safe on any
//     response, including resource routes (robots.txt, security.txt, JSON).
//   - Document-only: a per-request NONCE Content-Security-Policy plus the
//     Permissions-Policy. entry.server.tsx applies these to HTML responses.
//
// The CSP is strict: only same-origin scripts and inline scripts carrying this
// request's nonce may run, so an injected <script> cannot execute. Inline STYLES
// stay allowed ('unsafe-inline') — Tailwind and a few inline style attributes
// rely on it and style injection is far lower risk than script injection.

const BASELINE: Record<string, string> = {
  // Ignored by browsers over plain HTTP, so always safe to send.
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
};

// Google Fonts, as loaded by root.tsx links(): the stylesheet comes from
// fonts.googleapis.com and the font files from fonts.gstatic.com. Remove both if
// an app self-hosts its fonts.
const FONT_STYLE_ORIGIN = "https://fonts.googleapis.com";
const FONT_FILE_ORIGIN = "https://fonts.gstatic.com";

/** Origin of a URL-ish env value, or "" when unset/relative/invalid. */
function originOf(value: string | undefined): string {
  if (!value) return "";
  try {
    return new URL(value).origin;
  } catch {
    return "";
  }
}

/**
 * Third-party origins the browser must be allowed to talk to, derived from env
 * so the policy tracks what root.tsx actually bridges to the client:
 *   - Sentry: the browser SDK POSTs events to the DSN's origin (connect-src).
 *   - PostHog: same-origin via /ingest by default (covered by 'self'); only an
 *     absolute POSTHOG_HOST adds an origin (connect-src + script-src, since
 *     posthog-js lazy-loads extra bundles from its host).
 */
function externalOrigins(env: NodeJS.ProcessEnv): { connect: string[]; script: string[] } {
  const sentry = originOf(env.SENTRY_DSN);
  const posthog = originOf(env.POSTHOG_HOST);
  return {
    connect: [sentry, posthog].filter(Boolean),
    script: [posthog].filter(Boolean),
  };
}

/**
 * Build the Content-Security-Policy for an HTML document. `nonce` is the
 * per-request value entry.server.tsx also hands to React (its bootstrap scripts)
 * and to root.tsx (its inline scripts).
 *
 * In dev Vite's HMR client talks over a same-host websocket; 'self' already
 * matches ws:// on modern browsers, but `ws:` is added explicitly so an older
 * engine doesn't lose HMR. Nothing else is relaxed in dev — the policy is
 * otherwise identical, so a CSP violation shows up long before production.
 */
export function contentSecurityPolicy(nonce: string, env: NodeJS.ProcessEnv = process.env): string {
  const ext = externalOrigins(env);
  const dev = env.NODE_ENV !== "production";
  const join = (...parts: string[]) => parts.filter(Boolean).join(" ");
  return [
    "default-src 'self'",
    join("script-src 'self'", `'nonce-${nonce}'`, ...ext.script),
    join("style-src 'self' 'unsafe-inline'", FONT_STYLE_ORIGIN),
    "img-src 'self' data:",
    join("font-src 'self' data:", FONT_FILE_ORIGIN),
    join("connect-src 'self'", ...ext.connect, dev ? "ws:" : ""),
    // ALTCHA's widget solves its proof-of-work in a Web Worker built from a blob:
    // URL. Without worker-src the browser falls back to script-src, which has no
    // blob:, so the challenge could never solve and signup/reset would fail
    // exactly when the adaptive challenge switches on.
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join("; ");
}

/** Set the baseline security headers on a Headers object in place. */
export function setBaselineSecurityHeaders(headers: Headers): Headers {
  for (const [k, v] of Object.entries(BASELINE)) headers.set(k, v);
  return headers;
}

/**
 * Full header set for an HTML document response: baseline + nonce CSP +
 * Permissions-Policy. Called on BOTH render paths (bot and browser) in
 * entry.server.tsx.
 */
export function setSecurityHeaders(headers: Headers, nonce: string): Headers {
  setBaselineSecurityHeaders(headers);
  headers.set("Content-Security-Policy", contentSecurityPolicy(nonce));
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  return headers;
}

/**
 * A Headers object for a resource route: its own headers (content-type, cache
 * control, …) plus the baseline, so text/JSON bodies are never served bare.
 * `new Response(body, { headers: resourceHeaders({ "Content-Type": "text/plain" }) })`
 */
export function resourceHeaders(own: Record<string, string> = {}): Headers {
  return setBaselineSecurityHeaders(new Headers(own));
}
