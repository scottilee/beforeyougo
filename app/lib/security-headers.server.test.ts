import { describe, expect, it } from "vitest";
import {
  contentSecurityPolicy,
  resourceHeaders,
  setBaselineSecurityHeaders,
  setSecurityHeaders,
} from "./security-headers.server";

const NONCE = "dGVzdC1ub25jZQ==";
const PROD = { NODE_ENV: "production" } as NodeJS.ProcessEnv;

// Split a policy into { directive: "sources" } for readable assertions.
function directives(csp: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of csp.split(";")) {
    const [name, ...rest] = part.trim().split(/\s+/);
    if (name) out[name] = rest.join(" ");
  }
  return out;
}

describe("contentSecurityPolicy", () => {
  it("only admits same-origin scripts and the request nonce", () => {
    const d = directives(contentSecurityPolicy(NONCE, PROD));
    expect(d["script-src"]).toBe(`'self' 'nonce-${NONCE}'`);
    // No 'unsafe-inline' / 'unsafe-eval' anywhere in the policy.
    expect(d["script-src"]).not.toMatch(/unsafe/);
    expect(d["default-src"]).toBe("'self'");
    expect(d["object-src"]).toBe("'none'");
    expect(d["base-uri"]).toBe("'none'");
    expect(d["frame-ancestors"]).toBe("'none'");
    expect(d["form-action"]).toBe("'self'");
  });

  it("lets ALTCHA's blob: worker run without widening script-src", () => {
    const d = directives(contentSecurityPolicy(NONCE, PROD));
    expect(d["worker-src"]).toBe("'self' blob:");
    expect(d["script-src"]).not.toMatch(/blob:/);
  });

  it("keeps connect-src to self when no third party is configured", () => {
    const d = directives(contentSecurityPolicy(NONCE, PROD));
    expect(d["connect-src"]).toBe("'self'");
  });

  it("adds the Sentry ingest origin to connect-src when a DSN is set", () => {
    const env = { ...PROD, SENTRY_DSN: "https://abc@o123.ingest.sentry.io/456" };
    const d = directives(contentSecurityPolicy(NONCE, env));
    expect(d["connect-src"]).toBe("'self' https://o123.ingest.sentry.io");
    // A DSN never widens script-src.
    expect(d["script-src"]).toBe(`'self' 'nonce-${NONCE}'`);
  });

  it("leaves the policy alone for the default same-origin PostHog proxy", () => {
    const env = { ...PROD, POSTHOG_HOST: "/ingest" };
    const d = directives(contentSecurityPolicy(NONCE, env));
    expect(d["connect-src"]).toBe("'self'");
    expect(d["script-src"]).toBe(`'self' 'nonce-${NONCE}'`);
  });

  it("allows an absolute PostHog host for both connect and lazy-loaded scripts", () => {
    const env = { ...PROD, POSTHOG_HOST: "https://us.i.posthog.com" };
    const d = directives(contentSecurityPolicy(NONCE, env));
    expect(d["connect-src"]).toBe("'self' https://us.i.posthog.com");
    expect(d["script-src"]).toBe(`'self' 'nonce-${NONCE}' https://us.i.posthog.com`);
  });

  it("allows the HMR websocket only outside production", () => {
    const dev = directives(contentSecurityPolicy(NONCE, { NODE_ENV: "development" }));
    expect(dev["connect-src"]).toBe("'self' ws:");
    expect(directives(contentSecurityPolicy(NONCE, PROD))["connect-src"]).not.toContain("ws:");
    // Dev relaxes nothing else — script-src is identical.
    expect(dev["script-src"]).toBe(`'self' 'nonce-${NONCE}'`);
  });

  it("ignores a malformed DSN rather than throwing at request time", () => {
    const env = { ...PROD, SENTRY_DSN: "not a url" };
    expect(() => contentSecurityPolicy(NONCE, env)).not.toThrow();
    expect(directives(contentSecurityPolicy(NONCE, env))["connect-src"]).toBe("'self'");
  });
});

describe("setSecurityHeaders", () => {
  it("sets the baseline, the nonce CSP and the Permissions-Policy", () => {
    const h = setSecurityHeaders(new Headers({ "Content-Type": "text/html" }), NONCE);
    expect(h.get("Content-Type")).toBe("text/html"); // existing headers survive
    expect(h.get("Strict-Transport-Security")).toBe("max-age=31536000; includeSubDomains");
    expect(h.get("X-Content-Type-Options")).toBe("nosniff");
    expect(h.get("X-Frame-Options")).toBe("DENY");
    expect(h.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    expect(h.get("Content-Security-Policy")).toContain(`'nonce-${NONCE}'`);
    expect(h.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(h.get("Permissions-Policy")).toBe("camera=(), microphone=(), geolocation=()");
  });
});

describe("baseline helpers for resource routes", () => {
  it("resourceHeaders merges own headers with the baseline and no CSP", () => {
    const h = resourceHeaders({ "Content-Type": "text/plain" });
    expect(h.get("Content-Type")).toBe("text/plain");
    expect(h.get("X-Content-Type-Options")).toBe("nosniff");
    expect(h.get("Content-Security-Policy")).toBeNull();
  });

  it("setBaselineSecurityHeaders returns the same Headers instance", () => {
    const h = new Headers();
    expect(setBaselineSecurityHeaders(h)).toBe(h);
    expect(h.get("X-Frame-Options")).toBe("DENY");
  });
});
