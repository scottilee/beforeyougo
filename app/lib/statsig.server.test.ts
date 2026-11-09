import { describe, expect, it } from "vitest";
import { LIMITS } from "./rate-limit.server";
import { pickLimit } from "./statsig.server";

// pickLimit is the pure core of getLimit(): given the raw `rate_limits` config
// object (or null when Statsig is unavailable), it validates and falls back to
// the hardcoded LIMITS per key. These tests exercise the fail-open contract
// without a live Statsig client.
describe("pickLimit — fallback + validation", () => {
  it("returns the hardcoded limit when Statsig is unavailable (raw = null)", () => {
    expect(pickLimit("signin", null)).toEqual(LIMITS.signin);
    expect(pickLimit("password", null)).toEqual(LIMITS.password);
  });

  it("returns the hardcoded limit when the key is absent from the config", () => {
    // Config present but overrides only an unrelated key.
    const raw = { forgot: { max: 2, windowSec: 300 } };
    expect(pickLimit("signin", raw)).toEqual(LIMITS.signin);
  });

  it("applies a valid override", () => {
    const raw = { signin: { max: 3, windowSec: 30 } };
    expect(pickLimit("signin", raw)).toEqual({ max: 3, windowSec: 30 });
  });

  it("applies overrides per key independently", () => {
    const raw = {
      signin: { max: 5, windowSec: 120 },
      // password entry is invalid → that key falls back, signin still overridden.
      password: { max: 0, windowSec: 600 },
    };
    expect(pickLimit("signin", raw)).toEqual({ max: 5, windowSec: 120 });
    expect(pickLimit("password", raw)).toEqual(LIMITS.password);
  });

  it("rejects out-of-bounds / zero / negative values (can't disable throttling)", () => {
    // max below 1, windowSec zero/negative, and an absurdly large max that would
    // effectively remove the cap — all must fall back to the hardcoded limit.
    expect(pickLimit("signin", { signin: { max: 0, windowSec: 60 } })).toEqual(LIMITS.signin);
    expect(pickLimit("signin", { signin: { max: 10, windowSec: 0 } })).toEqual(LIMITS.signin);
    expect(pickLimit("reset", { reset: { max: 10, windowSec: -5 } })).toEqual(LIMITS.reset);
    expect(pickLimit("signup", { signup: { max: 10_000_000, windowSec: 60 } })).toEqual(
      LIMITS.signup,
    );
  });

  it("rejects non-integer and wrong-typed values", () => {
    expect(pickLimit("signin", { signin: { max: 3.5, windowSec: 60 } })).toEqual(LIMITS.signin);
    expect(pickLimit("signin", { signin: { max: "3", windowSec: 60 } })).toEqual(LIMITS.signin);
    expect(pickLimit("signin", { signin: "nonsense" })).toEqual(LIMITS.signin);
    expect(pickLimit("signin", { signin: { max: 3 } })).toEqual(LIMITS.signin); // missing windowSec
  });

  it("accepts the documented boundary values", () => {
    expect(pickLimit("signin", { signin: { max: 1, windowSec: 1 } })).toEqual({
      max: 1,
      windowSec: 1,
    });
    expect(pickLimit("signin", { signin: { max: 1000, windowSec: 86_400 } })).toEqual({
      max: 1000,
      windowSec: 86_400,
    });
  });
});
