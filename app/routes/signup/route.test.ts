import { beforeEach, describe, expect, it } from "vitest";

import { recordChallengeAttempt, resetAltchaState } from "~/lib/altcha.server";
import { resetRateLimits } from "~/lib/rate-limit.server";
import { action } from "./route";

type ActionArgs = Parameters<typeof action>[0];

const VALID = { email: "jane@example.com", password: "Abcd1234", confirmPassword: "Abcd1234" };

// The armed + missing-token path returns before auth.api / DB, so this is Docker-free.
describe("/signup action — adaptive ALTCHA gate", () => {
  beforeEach(() => {
    resetAltchaState();
    resetRateLimits();
  });

  it("blocks with 400 when the challenge is armed and no token is supplied", async () => {
    // Arm the challenge: 6 attempts pushes the trailing-window count over the trip.
    for (let i = 0; i < 6; i++) recordChallengeAttempt("signup");

    const request = new Request("http://x/signup", {
      method: "POST",
      body: new URLSearchParams(VALID),
    });
    const result = await action({ request } as ActionArgs);
    const { data, init } = result as {
      data: { ok: boolean; errors: Record<string, string>; altchaRequired: boolean };
      init?: { status?: number };
    };

    expect(init?.status).toBe(400);
    expect(data.altchaRequired).toBe(true);
    expect(data.errors.altcha).toBeTruthy();
  });
});
