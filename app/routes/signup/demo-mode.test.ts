import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetAltchaState } from "~/lib/altcha.server";
import { resetRateLimits } from "~/lib/rate-limit.server";

// Sign-up's success path calls Better Auth (a DB); stand in for it so this stays
// Docker-free. The route only reads { ok, headers } from withAuthCookies.
vi.mock("~/auth/auth.server", () => ({
  auth: { api: { signUpEmail: vi.fn() } },
  withAuthCookies: vi.fn(async () => ({
    ok: true,
    headers: new Headers({ "Set-Cookie": "session=abc; Path=/" }),
  })),
}));

const { action } = await import("./route");
type ActionArgs = Parameters<typeof action>[0];

function signUp() {
  const request = new Request("http://x/signup", {
    method: "POST",
    body: new URLSearchParams({
      email: "judge@example.com",
      password: "Abcd1234",
      confirmPassword: "Abcd1234",
    }),
  });
  return action({ request } as ActionArgs);
}

describe("/signup action — hosted demo (DEMO_MODE=1)", () => {
  beforeEach(() => {
    resetAltchaState();
    resetRateLimits();
  });
  afterEach(() => {
    delete process.env.DEMO_MODE;
  });

  it("sends the already-signed-in user to name themselves, then pricing", async () => {
    process.env.DEMO_MODE = "1";
    const res = (await signUp()) as Response;
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/profile?next=/pricing");
    expect(res.headers.get("Set-Cookie")).toContain("session=abc");
  });

  it("keeps the check-your-email screen everywhere else", async () => {
    const result = (await signUp()) as { data: { ok: boolean } };
    expect(result.data.ok).toBe(true);
  });
});
