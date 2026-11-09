import { createChallenge, solveChallenge } from "altcha-lib";
import { deriveKey } from "altcha-lib/algorithms/pbkdf2";
import { beforeEach, describe, expect, it } from "vitest";

import {
  attemptsHeld,
  isChallengeArmed,
  recordChallengeAttempt,
  resetAltchaState,
  verifyChallenge,
} from "./altcha.server";

// The module's dev/test fallback secret (NODE_ENV !== "production") — the same key
// verifyChallenge() uses, so a challenge signed with it below will verify.
const SECRET = process.env.ALTCHA_HMAC_SECRET || "dev-insecure-altcha-secret-change-me-0000";
const T0 = 1_000_000_000;

// A low-cost challenge so tests solve fast and deterministically. verifyChallenge()
// exercises the same signature/replay/expiry logic regardless of KDF cost; the real
// production difficulty is covered by the browser smoke, not here.
function makeChallenge(expiresAt: Date = new Date(Date.now() + 600_000)) {
  return createChallenge({
    algorithm: "PBKDF2/SHA-256",
    cost: 10_000,
    deriveKey,
    hmacSignatureSecret: SECRET,
    expiresAt,
  });
}

// Solve a challenge and encode the payload exactly as the browser widget would:
// base64(JSON({ challenge: { parameters, signature }, solution })).
async function solvedPayload(
  challenge: Awaited<ReturnType<typeof createChallenge>>,
): Promise<string> {
  const solution = await solveChallenge({ challenge, deriveKey });
  if (!solution) throw new Error("challenge could not be solved");
  const payload = {
    challenge: { parameters: challenge.parameters, signature: challenge.signature },
    solution,
  };
  return Buffer.from(JSON.stringify(payload)).toString("base64");
}

describe("adaptive trigger", () => {
  beforeEach(resetAltchaState);

  it("stays disarmed at or below the trip threshold", () => {
    for (let i = 0; i < 5; i++) expect(recordChallengeAttempt("signup", T0 + i)).toBe(false);
  });

  it("arms once attempts exceed the trip threshold", () => {
    for (let i = 0; i < 5; i++) recordChallengeAttempt("signup", T0 + i);
    expect(recordChallengeAttempt("signup", T0 + 5)).toBe(true); // 6th attempt → armed
    expect(isChallengeArmed("signup", T0 + 6)).toBe(true); // read-only sees it too
  });

  it("disarms after attempts age out of the window and the cooldown passes", () => {
    for (let i = 0; i < 6; i++) recordChallengeAttempt("signup", T0 + i); // armed
    // One full window + past the cooldown later, the burst has aged out.
    expect(isChallengeArmed("signup", T0 + 3_600_000 + 10)).toBe(false);
  });

  it("isChallengeArmed does not itself count as an attempt", () => {
    for (let i = 0; i < 5; i++) recordChallengeAttempt("signup", T0 + i); // 5 → not armed
    // Reading many times must not push the count over the threshold.
    for (let i = 0; i < 20; i++) isChallengeArmed("signup", T0 + 10 + i);
    expect(recordChallengeAttempt("signup", T0 + 40)).toBe(true); // the 6th real attempt arms it
  });

  it("always arms the reset scope (reset requires the challenge every time)", () => {
    expect(isChallengeArmed("reset", T0)).toBe(true); // always-on, no attempts needed
  });

  it("forgets old attempts of an always-on scope too (memory stays bounded)", () => {
    for (let i = 0; i < 50; i++) recordChallengeAttempt("reset", T0 + i);
    // A window later only the newest attempt is held, not all 51.
    expect(recordChallengeAttempt("reset", T0 + 2 * 3_600_000)).toBe(true);
    expect(attemptsHeld("reset")).toBe(1);
  });
});

describe("challenge verification", () => {
  beforeEach(resetAltchaState);

  it("accepts a freshly solved challenge", async () => {
    const payload = await solvedPayload(await makeChallenge());
    expect(await verifyChallenge(payload)).toBe(true);
  });

  it("rejects a replayed solution (single-use)", async () => {
    const payload = await solvedPayload(await makeChallenge());
    expect(await verifyChallenge(payload)).toBe(true);
    expect(await verifyChallenge(payload)).toBe(false); // same payload again
  });

  it("rejects a tampered solution", async () => {
    const payload = await solvedPayload(await makeChallenge());
    const decoded = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
    decoded.challenge.signature = "deadbeef"; // break the signature
    const tampered = Buffer.from(JSON.stringify(decoded)).toString("base64");
    expect(await verifyChallenge(tampered)).toBe(false);
  });

  it("rejects an expired challenge", async () => {
    const payload = await solvedPayload(await makeChallenge(new Date(Date.now() - 1000)));
    expect(await verifyChallenge(payload)).toBe(false);
  });

  it("rejects empty and malformed payloads", async () => {
    expect(await verifyChallenge("")).toBe(false);
    expect(await verifyChallenge("not-base64-json")).toBe(false);
  });
});
