import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearLimit,
  clientIp,
  consume,
  LIMITS,
  peek,
  rateLimitMessage,
  resetRateLimits,
} from "./rate-limit.server";

const OPTS = { max: 3, windowSec: 60 };
const T0 = 1_000_000;

describe("consume", () => {
  beforeEach(() => resetRateLimits());

  it("allows up to max attempts in a window", () => {
    expect(consume("login", "1.2.3.4", OPTS, T0).ok).toBe(true);
    expect(consume("login", "1.2.3.4", OPTS, T0 + 1).ok).toBe(true);
    expect(consume("login", "1.2.3.4", OPTS, T0 + 2).ok).toBe(true);
  });

  it("rejects the attempt after max within the window", () => {
    for (let i = 0; i < OPTS.max; i++) consume("login", "1.2.3.4", OPTS, T0 + i);
    const result = consume("login", "1.2.3.4", OPTS, T0 + 10);
    expect(result.ok).toBe(false);
    expect(result.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("resets after the window expires", () => {
    for (let i = 0; i <= OPTS.max; i++) consume("login", "1.2.3.4", OPTS, T0);
    const later = T0 + OPTS.windowSec * 1000 + 1;
    expect(consume("login", "1.2.3.4", OPTS, later).ok).toBe(true);
  });

  it("tracks names and keys independently", () => {
    for (let i = 0; i <= OPTS.max; i++) consume("login", "1.2.3.4", OPTS, T0);
    expect(consume("login", "5.6.7.8", OPTS, T0).ok).toBe(true);
    expect(consume("signup", "1.2.3.4", OPTS, T0).ok).toBe(true);
  });
});

describe("peek", () => {
  beforeEach(() => resetRateLimits());

  it("does not increment the counter", () => {
    // Peeking any number of times must not consume attempts.
    expect(peek("password", "a@x", OPTS, T0).ok).toBe(true);
    expect(peek("password", "a@x", OPTS, T0).ok).toBe(true);
    // A fresh key still has its full budget: max consumes stay within limit.
    for (let i = 0; i < OPTS.max; i++) {
      expect(consume("password", "a@x", OPTS, T0).ok).toBe(true);
    }
  });

  it("reports locked once max attempts have been consumed", () => {
    for (let i = 0; i < OPTS.max; i++) consume("password", "a@x", OPTS, T0);
    const p = peek("password", "a@x", OPTS, T0);
    expect(p.ok).toBe(false);
    expect(p.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("matches what the next consume would return (ok iff count < max)", () => {
    // After max-1 consumes, one more is still allowed → peek says ok.
    for (let i = 0; i < OPTS.max - 1; i++) consume("password", "a@x", OPTS, T0);
    expect(peek("password", "a@x", OPTS, T0).ok).toBe(true);
    expect(consume("password", "a@x", OPTS, T0).ok).toBe(true);
    // Now at max → peek says locked.
    expect(peek("password", "a@x", OPTS, T0).ok).toBe(false);
  });

  it("unlocks after the window expires", () => {
    for (let i = 0; i < OPTS.max; i++) consume("password", "a@x", OPTS, T0);
    const later = T0 + OPTS.windowSec * 1000 + 1;
    expect(peek("password", "a@x", OPTS, later).ok).toBe(true);
  });
});

describe("clearLimit", () => {
  beforeEach(() => resetRateLimits());

  it("drops the counter so a locked key is usable again (good-login reset)", () => {
    for (let i = 0; i < OPTS.max; i++) consume("password", "a@x", OPTS, T0);
    expect(peek("password", "a@x", OPTS, T0).ok).toBe(false);
    clearLimit("password", "a@x");
    expect(peek("password", "a@x", OPTS, T0).ok).toBe(true);
  });

  it("only clears the targeted key", () => {
    for (let i = 0; i < OPTS.max; i++) consume("password", "a@x", OPTS, T0);
    for (let i = 0; i < OPTS.max; i++) consume("password", "b@x", OPTS, T0);
    clearLimit("password", "a@x");
    expect(peek("password", "a@x", OPTS, T0).ok).toBe(true);
    expect(peek("password", "b@x", OPTS, T0).ok).toBe(false);
  });
});

describe("LIMITS — standardized auth thresholds", () => {
  it("carries the canonical values", () => {
    expect(LIMITS.signin).toEqual({ max: 10, windowSec: 60 });
    expect(LIMITS.signup).toEqual({ max: 10, windowSec: 600 });
    expect(LIMITS["signup:email"]).toEqual({ max: 3, windowSec: 600 });
    expect(LIMITS["signup:global"]).toEqual({ max: 50, windowSec: 3600 });
    expect(LIMITS.forgot).toEqual({ max: 5, windowSec: 600 });
    expect(LIMITS["forgot:email"]).toEqual({ max: 5, windowSec: 300 });
    expect(LIMITS.reset).toEqual({ max: 10, windowSec: 600 });
    expect(LIMITS.password).toEqual({ max: 3, windowSec: 600 });
    expect(LIMITS["verify:email"]).toEqual({ max: 1, windowSec: 7200 });
  });
});

describe("clientIp", () => {
  const withXff = (xff: string) => new Request("http://x", { headers: { "x-forwarded-for": xff } });

  afterEach(() => {
    delete process.env.TRUSTED_PROXY_HOPS;
  });

  it("takes the RIGHTMOST X-Forwarded-For entry by default (one trusted proxy)", () => {
    // The left entry is whatever the client sent; the right one was appended by
    // our proxy from the real connection.
    expect(clientIp(withXff("9.9.9.9, 10.0.0.1"))).toBe("10.0.0.1");
    expect(clientIp(withXff("10.0.0.1"))).toBe("10.0.0.1");
  });

  it("cannot be moved to a fresh bucket by a client-supplied XFF prefix", () => {
    // Regression for the first-entry bug: spoofed prefixes must not change the key.
    const a = clientIp(withXff("1.1.1.1, 10.0.0.1"));
    const b = clientIp(withXff("2.2.2.2, 10.0.0.1"));
    expect(a).toBe(b);
  });

  it("honours TRUSTED_PROXY_HOPS for a deeper proxy chain", () => {
    process.env.TRUSTED_PROXY_HOPS = "2";
    // client, our-cdn-saw-this, our-edge-saw-cdn → the 2nd-from-right is the client
    // as observed by the first trusted hop.
    expect(clientIp(withXff("9.9.9.9, 203.0.113.7, 10.0.0.1"))).toBe("203.0.113.7");
  });

  it("falls back to the shared bucket when there are fewer entries than hops", () => {
    process.env.TRUSTED_PROXY_HOPS = "2";
    expect(clientIp(withXff("10.0.0.1"))).toBe("direct");
  });

  it("treats a bad TRUSTED_PROXY_HOPS as 1 — never 0, which would trust the client", () => {
    for (const bad of ["0", "-1", "abc", ""]) {
      process.env.TRUSTED_PROXY_HOPS = bad;
      expect(clientIp(withXff("9.9.9.9, 10.0.0.1"))).toBe("10.0.0.1");
    }
  });

  it("ignores empty XFF entries from sloppy proxies", () => {
    expect(clientIp(withXff("9.9.9.9, 10.0.0.1, "))).toBe("10.0.0.1");
  });

  it("falls back to X-Real-Ip, then to a shared bucket without proxy headers", () => {
    expect(clientIp(new Request("http://x", { headers: { "x-real-ip": "7.7.7.7" } }))).toBe(
      "7.7.7.7",
    );
    expect(clientIp(new Request("http://x", { headers: { "x-real-ip": "  " } }))).toBe("direct");
    expect(clientIp(new Request("http://x"))).toBe("direct");
  });
});

describe("rateLimitMessage", () => {
  it("mentions the retry delay", () => {
    expect(rateLimitMessage({ ok: false, retryAfterSeconds: 42 })).toContain("42");
  });
});
