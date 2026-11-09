import { describe, expect, it } from "vitest";
import {
  countBucket,
  originOf,
  redact,
  scrubBreadcrumb,
  scrubEventUrls,
  scrubPath,
  scrubUrl,
} from "./privacy";

describe("redact", () => {
  it("redacts values whose key looks sensitive, leaves the rest", () => {
    expect(redact({ email: "a@b.com", token: "t", color: "red" })).toEqual({
      email: "[redacted]",
      token: "[redacted]",
      color: "red",
    });
  });

  it("does NOT redact non-PII keys that only collide with SENSITIVE by substring (SAFE_KEYS)", () => {
    // `email_verified` is a boolean, not PII, but its key contains "email".
    expect(redact({ email_verified: true })).toEqual({ email_verified: true });
    // ...while the bare PII key `email` is still blanked.
    expect(redact({ email: "a@b.com" })).toEqual({ email: "[redacted]" });
  });

  it("does not throw on a circular reference (a throw here can drop the whole event)", () => {
    const a: Record<string, unknown> = { ok: 1 };
    a.self = a;
    let out: Record<string, unknown> = {};
    expect(() => {
      out = redact(a);
    }).not.toThrow();
    expect(out.self).toBe("[circular]");
  });
});

describe("scrubUrl", () => {
  it("redacts sensitive query params but keeps the path", () => {
    const out = scrubUrl("https://example.com/reset-password?token=abc123&utm_source=news");
    expect(out).toBe("https://example.com/reset-password?token=%5Bredacted%5D&utm_source=news");
  });

  it("preserves utm_* params used for acquisition attribution", () => {
    const out = scrubUrl("https://example.com/?utm_source=hn&utm_campaign=launch");
    expect(out).toBe("https://example.com/?utm_source=hn&utm_campaign=launch");
  });

  it("drops the hash, which can carry ad-hoc state", () => {
    expect(scrubUrl("https://example.com/page#access_token=xyz")).toBe("https://example.com/page");
  });

  it("returns non-strings and non-URLs unchanged", () => {
    expect(scrubUrl(42)).toBe(42);
    expect(scrubUrl(undefined)).toBe(undefined);
    expect(scrubUrl("not a url")).toBe("not a url");
  });
});

describe("scrubPath", () => {
  it("keeps the route shape and replaces uuid / numeric segments with :id", () => {
    expect(
      scrubPath("https://example.com/items/0f8fad5b-d9cb-469f-a165-70867728950e/comments/42"),
    ).toBe("/items/:id/comments/:id");
  });

  it("keeps query KEYS (sorted, deduped) but drops their values", () => {
    expect(scrubPath("https://example.com/search?q=metformin&page=2&q=other")).toBe(
      "/search?page&q",
    );
  });

  it("drops the origin and the hash", () => {
    expect(scrubPath("https://example.com/reset-password#token=xyz")).toBe("/reset-password");
    expect(scrubPath("https://example.com/")).toBe("/");
  });

  it("never throws: non-strings and non-URLs become 'unknown'", () => {
    expect(scrubPath(42)).toBe("unknown");
    expect(scrubPath(undefined)).toBe("unknown");
    expect(scrubPath("not a url")).toBe("unknown");
  });
});

describe("countBucket", () => {
  it("buckets counts into coarse ranges", () => {
    expect(countBucket(0)).toBe("0");
    expect(countBucket(1)).toBe("1-9");
    expect(countBucket(9)).toBe("1-9");
    expect(countBucket(10)).toBe("10-99");
    expect(countBucket(999)).toBe("100-999");
    expect(countBucket(10_000)).toBe("10000+");
  });

  it("returns 'unknown' for negative or non-finite input rather than throwing", () => {
    expect(countBucket(-1)).toBe("unknown");
    expect(countBucket(NaN)).toBe("unknown");
  });
});

describe("URLs leaving for third parties", () => {
  it("scrubUrl also redacts short secret params (one-tap t, OAuth code/state, otp)", () => {
    const out = scrubUrl("https://app.test/approvals/1?t=abc&code=xyz&state=s&otp=1&tab=x");
    expect(out).toBe(
      "https://app.test/approvals/1?t=%5Bredacted%5D&code=%5Bredacted%5D&state=%5Bredacted%5D&otp=%5Bredacted%5D&tab=x",
    );
  });

  it("scrubEventUrls sends the request URL as a shape and drops the query string and body", () => {
    const event = scrubEventUrls({
      request: {
        url: "https://app.test/approvals/0b8a6f9e-1f2a-4c3d-9e8f-0a1b2c3d4e5f?t=secret",
        query_string: "t=secret",
        data: { password: "x" },
      },
      breadcrumbs: [
        { category: "navigation", data: { from: "/claim?code=c1", to: "/home" } },
        { category: "fetch", data: { url: "https://hooks.slack.com/services/T0/B0/secretpath" } },
      ],
    });
    expect(event.request).toEqual({ url: "/approvals/:id?t" });
    expect(event.breadcrumbs).toEqual([
      { category: "navigation", data: { from: "/claim?code", to: "/home" } },
      { category: "fetch", data: { url: "https://hooks.slack.com" } },
    ]);
    expect(JSON.stringify(event)).not.toMatch(/secret|c1/);
  });

  it("never throws on odd input", () => {
    expect(scrubBreadcrumb({ category: "fetch", data: { url: "not a url" } })).toEqual({
      category: "fetch",
      data: { url: "unknown" },
    });
    expect(scrubEventUrls({})).toEqual({});
    expect(originOf(42)).toBe("unknown");
  });
});
