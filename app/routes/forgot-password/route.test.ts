import { beforeEach, describe, expect, it } from "vitest";

import { recordChallengeAttempt, resetAltchaState } from "~/lib/altcha.server";
import { resetRateLimits } from "~/lib/rate-limit.server";
import { action } from "./route";

type ActionArgs = Parameters<typeof action>[0];

// The armed + missing-token path returns before auth.api / email send — Docker-free.
describe("/forgot-password action — adaptive ALTCHA gate", () => {
  beforeEach(() => {
    resetAltchaState();
    resetRateLimits();
  });

  it("blocks with 400 when the reset challenge is armed and no token is supplied", async () => {
    // Arm the "reset" scope; the "signup" scope must stay independent.
    for (let i = 0; i < 6; i++) recordChallengeAttempt("reset");

    const request = new Request("http://x/forgot-password", {
      method: "POST",
      body: new URLSearchParams({ email: "jane@example.com" }),
    });
    const result = await action({ request } as ActionArgs);
    const { data, init } = result as {
      data: { ok: boolean; sent: boolean; error: string | null; altchaRequired: boolean };
      init?: { status?: number };
    };

    expect(init?.status).toBe(400);
    expect(data.altchaRequired).toBe(true);
    expect(data.error).toMatch(/challenge/i);
  });
});
