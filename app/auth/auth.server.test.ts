import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sentEmails } from "~/lib/notify/email.server";
import { resetRateLimits } from "~/lib/rate-limit.server";
import { getLimit } from "~/lib/statsig.server";
import { PASSWORD_MAX } from "~/lib/validation";
import { auth } from "./auth.server";

// Config-level checks — no DB connection (the pool connects lazily on first
// query, which these tests never trigger). Asserts the enabled auth methods
// (the starter's "profile": email+password) are actually wired.
describe("auth.server config", () => {
  it("exposes email+password endpoints", () => {
    const api = auth.api as Record<string, unknown>;
    expect(typeof api.signInEmail).toBe("function");
    expect(typeof api.signUpEmail).toBe("function");
    expect(typeof api.requestPasswordReset).toBe("function");
    expect(typeof api.resetPassword).toBe("function");
    expect(typeof api.signOut).toBe("function");
  });
});

// Account-takeover guards that are pure config. Better Auth ignores option names
// it doesn't know, so pin the exact names it calls.
describe("account security options", () => {
  it("asks the CURRENT address to approve an email change", async () => {
    const changeEmail = auth.options.user?.changeEmail;
    expect(changeEmail?.enabled).toBe(true);
    // The deprecated name is never invoked by Better Auth 1.7.
    expect(changeEmail).not.toHaveProperty("sendChangeEmailVerification");
    sentEmails.length = 0;
    await changeEmail!.sendChangeEmailConfirmation!({
      user: { email: "current@example.com" } as never,
      newEmail: "new@example.com",
      url: "https://app.example/api/auth/verify-email?token=t",
      token: "t",
    });
    expect(sentEmails.at(-1)).toMatchObject({
      to: "current@example.com",
      subject: "Approve your email change",
    });
  });

  it("signs out every other session when the password is reset", () => {
    expect(auth.options.emailAndPassword?.revokeSessionsOnPasswordReset).toBe(true);
  });
});

// A .env copied from .env.example carries `BETTER_AUTH_SECRET=` (blank). Outside
// production that must mean "use the dev fallback", not "missing".
describe("auth secret", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("treats a blank BETTER_AUTH_SECRET as unset outside production", async () => {
    vi.resetModules();
    vi.stubEnv("BETTER_AUTH_SECRET", "");
    await expect(import("./auth.server")).resolves.toHaveProperty("auth");
  });
});

// Better Auth rejects requests whose Origin is not trusted. Dev must accept any
// loopback port (Vite moves to 5174+ when 5173 is busy); production must trust
// exactly the configured base URL — the test env is non-production.
describe("trustedOrigins", () => {
  it("trusts any loopback port outside production", () => {
    const origins = auth.options.trustedOrigins as string[];
    expect(origins).toContain("http://localhost:*");
    expect(origins).toContain("http://127.0.0.1:*");
  });
});

// Better Auth calls sendVerificationEmail on sign-up, on every sign-in attempt
// by an unverified user, and from the public /send-verification-email endpoint.
// The actual send is throttled per address (LIMITS["verify:email"]) so none of
// those paths can be used to spray a victim's inbox.
describe("verification email throttle", () => {
  const send = auth.options.emailVerification!.sendVerificationEmail!;
  const user = {
    id: "u1",
    email: "throttle@example.com",
    name: "",
    emailVerified: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const args = { user, url: "http://localhost/verify?token=t", token: "t" };

  beforeEach(() => {
    resetRateLimits();
    sentEmails.length = 0;
  });

  it("sends the first email and swallows an immediate resend for the same address", async () => {
    await send(args);
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]!.to).toBe(user.email);
    // Second call inside the window: no-op (the first link is still valid).
    await send(args);
    expect(sentEmails).toHaveLength(1);
  });

  it("throttles per address, not globally", async () => {
    await send(args);
    await send({ ...args, user: { ...user, id: "u2", email: "other@example.com" } });
    expect(sentEmails.map((m) => m.to)).toEqual([user.email, "other@example.com"]);
  });

  it("records the verification success hook for the auth funnel", () => {
    expect(typeof auth.options.emailVerification!.afterEmailVerification).toBe("function");
  });
});

// The route actions in app/routes/{login,signup,forgot-password,reset-password}
// are NOT the only way in: anyone can POST straight to the native /api/auth/*
// endpoints and skip them. These tests cover that second path.
describe("native /api/auth/* rate limits", () => {
  type Rule = { window: number; max: number };
  const rules = (auth.options.rateLimit?.customRules ?? {}) as Record<
    string,
    ((req: Request) => Rule) | Rule
  >;
  const req = new Request("http://localhost/api/auth/x");
  const resolve = (path: string) => {
    const rule = rules[path];
    return typeof rule === "function" ? rule(req) : rule;
  };

  // Each native path must resolve to the SAME budget its route action enforces.
  it.each([
    ["/sign-in/email", "signin"],
    ["/sign-up/email", "signup"],
    ["/request-password-reset", "forgot"],
    ["/reset-password", "reset"],
  ] as const)("pins %s to the %s budget", (path, limitName) => {
    const limit = getLimit(limitName);
    expect(resolve(path)).toEqual({ window: limit.windowSec, max: limit.max });
  });

  // Resolved per request, so a Statsig-tuned limit reaches the native path too —
  // a literal snapshot of LIMITS at module load would silently diverge from the
  // route actions the moment a budget is changed at runtime.
  it("resolves the password budgets per request rather than snapshotting them", () => {
    for (const path of [
      "/sign-in/email",
      "/sign-up/email",
      "/request-password-reset",
      "/reset-password",
    ]) {
      expect(typeof rules[path]).toBe("function");
    }
  });

  // Regression guard for the original defect: /reset-password matched none of
  // Better Auth's built-in special rules, so it inherited the global budget
  // (100/60s) — far looser than the 10/600s the reset route action enforces.
  it("does not leave /reset-password on the loose global budget", () => {
    const global = auth.options.rateLimit;
    const perSecond = (r: Rule) => r.max / r.window;
    expect(perSecond(resolve("/reset-password"))).toBeLessThan(
      perSecond({ window: global?.window ?? 60, max: global?.max ?? 100 }),
    );
  });
});

// scrypt cost scales with input length and Node runs it on the libuv threadpool,
// so an uncapped password is a process-wide stall, not just a slow request. The
// zod caps guard only the route actions — these assert the hasher itself refuses.
describe("password length cap at the hasher", () => {
  const password = auth.options.emailAndPassword?.password;
  const tooLong = "a".repeat(PASSWORD_MAX + 1);

  it("wires the custom hasher", () => {
    expect(typeof password?.hash).toBe("function");
    expect(typeof password?.verify).toBe("function");
  });

  it("rejects an over-length password instead of hashing it", async () => {
    await expect(password!.hash!(tooLong)).rejects.toThrow(/too long/i);
  });

  it("still hashes a password at exactly the cap", async () => {
    const hash = await password!.hash!("a".repeat(PASSWORD_MAX));
    expect(hash).toMatch(/^[0-9a-f]+:[0-9a-f]+$/);
  });

  it("returns false for an over-length password without calling scrypt", async () => {
    const hash = await password!.hash!("correct-horse-battery-staple");
    await expect(password!.verify!({ hash, password: tooLong })).resolves.toBe(false);
  });

  it("still verifies a correct password round-trip", async () => {
    const hash = await password!.hash!("correct-horse-battery-staple");
    await expect(
      password!.verify!({ hash, password: "correct-horse-battery-staple" }),
    ).resolves.toBe(true);
    await expect(password!.verify!({ hash, password: "wrong-password" })).resolves.toBe(false);
  });
});
