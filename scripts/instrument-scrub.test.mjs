// The server Sentry hook (instrument.server.mjs) can't import app/lib/privacy.ts,
// so it carries its own copy of the URL scrubbing: test that copy directly.
import { describe, expect, it } from "vitest";

import { scrubBreadcrumb, scrubPii, urlShape } from "../instrument.server.mjs";

describe("server Sentry scrubbing", () => {
  it("sends request URLs as shapes and drops query strings, bodies and headers", () => {
    const event = scrubPii({
      request: {
        url: "http://app.test/approvals/0b8a6f9e-1f2a-4c3d-9e8f-0a1b2c3d4e5f?t=secret",
        query_string: "t=secret",
        data: "body",
        headers: { cookie: "c" },
        cookies: { a: "b" },
      },
      breadcrumbs: [
        { category: "http", data: { url: "https://hooks.slack.com/services/T0/B0/secretpath" } },
      ],
    });
    expect(event.request).toEqual({ url: "/approvals/:id?t" });
    expect(event.breadcrumbs[0].data.url).toBe("https://hooks.slack.com");
    expect(JSON.stringify(event)).not.toMatch(/secret/);
  });

  it("keeps the shape of a navigation and never throws", () => {
    expect(scrubBreadcrumb({ category: "navigation", data: { to: "/claim?code=c1" } })).toEqual({
      category: "navigation",
      data: { to: "/claim?code" },
    });
    expect(urlShape("http://x/items/42")).toBe("/items/:id");
    expect(scrubBreadcrumb({ category: "http", data: { url: "nope" } }).data.url).toBe("unknown");
  });
});
