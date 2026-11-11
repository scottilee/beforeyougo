import { useState } from "react";
import { data, redirect, type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";
import { Form, Link, useActionData, useLoaderData } from "react-router";

import { AltchaField } from "~/components/AltchaField";
import { Button } from "~/components/ui/button";
import { AuthCard } from "~/components/AuthCard";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { redirectIfLoggedIn } from "~/auth/auth";
import { auth, withAuthCookies } from "~/auth/auth.server";
import { PasswordChecklist } from "~/components/PasswordChecklist";
import { isChallengeArmed, recordChallengeAttempt, verifyChallenge } from "~/lib/altcha.server";
import { logger } from "~/lib/logger.server";
import { clientIp, consume, rateLimitMessage } from "~/lib/rate-limit.server";
import { getLimit } from "~/lib/statsig.server";
import { fieldErrors, signUpSchema } from "~/lib/validation";

export async function loader({ request }: LoaderFunctionArgs) {
  await redirectIfLoggedIn(request);
  // Tell the form whether the adaptive ALTCHA challenge is armed so it can render
  // the widget. Read-only — does not count as a signup attempt.
  return { altchaRequired: isChallengeArmed("signup") };
}

export async function action({ request }: ActionFunctionArgs) {
  // Server-side calls to auth.api bypass Better Auth's built-in limiter, so
  // throttle here. Also caps account-creation + verification-email volume.
  const rl = consume("signup", clientIp(request), getLimit("signup"));
  if (!rl.ok) {
    return data(
      {
        ok: false,
        errors: { email: rateLimitMessage(rl) } as Record<string, string>,
        altchaRequired: isChallengeArmed("signup"),
      },
      { status: 429 },
    );
  }

  // Record this attempt for the adaptive trigger. `altchaRequired` is echoed in
  // EVERY response below so the re-rendered form shows the widget even when the
  // challenge armed after the page first loaded.
  const altchaRequired = recordChallengeAttempt("signup");

  const formData = await request.formData();
  const email = String(formData.get("email") || "");
  const password = String(formData.get("password") || "");
  const confirmPassword = String(formData.get("confirmPassword") || "");

  const parsed = signUpSchema.safeParse({ email, password, confirmPassword });
  if (!parsed.success) {
    return data({ ok: false, errors: fieldErrors(parsed.error), altchaRequired }, { status: 400 });
  }

  // Per-email cap so a botnet rotating IPs can't grind account-creation +
  // verification-email volume against a single address.
  const emailRl = consume(
    "signup:email",
    parsed.data.email.toLowerCase(),
    getLimit("signup:email"),
  );
  if (!emailRl.ok) {
    return data(
      {
        ok: false,
        errors: { email: rateLimitMessage(emailRl) } as Record<string, string>,
        altchaRequired,
      },
      { status: 429 },
    );
  }

  // Global cap across ALL IPs (constant key = one shared counter): a floodgate
  // against distributed bot-signup that stays under the per-IP/per-email limits.
  const globalRl = consume("signup:global", "all", getLimit("signup:global"));
  if (!globalRl.ok) {
    return data(
      {
        ok: false,
        errors: { email: rateLimitMessage(globalRl) } as Record<string, string>,
        altchaRequired,
      },
      { status: 429 },
    );
  }

  // Adaptive challenge: when armed, require a valid, unused ALTCHA solution before
  // any account creation / verification-email work happens.
  if (altchaRequired) {
    const token = String(formData.get("altcha") || "");
    if (!(await verifyChallenge(token))) {
      logger.warn("altcha verification failed", { reason: token ? "invalid" : "missing" });
      return data(
        {
          ok: false,
          errors: {
            altcha: "Please complete the challenge and try again.",
          } as Record<string, string>,
          altchaRequired: true,
        },
        { status: 400 },
      );
    }
  }

  // Name starts empty; the user sets it on /profile (requireProfile gates /home
  // until then). The profile extension row is created lazily on first access.
  //
  // callbackURL is where the emailed verification link lands the user. Point it
  // at the PUBLIC login page (not the auth-gated /home): on success Better Auth
  // auto-signs-in and /login bounces to /home; otherwise the user stays on
  // /login and sees a clear outcome banner. ?verified=1 flags the success copy;
  // Better Auth appends &error=CODE on a bad/expired token.
  const result = await withAuthCookies(() =>
    auth.api.signUpEmail({
      body: { email, password, name: "", callbackURL: "/login?verified=1" },
      asResponse: true,
    }),
  );

  if (!result.ok) {
    const message = /exist|registered|already/i.test(result.message)
      ? "This email is already in use."
      : result.message;
    return data(
      { ok: false, errors: { email: message } as Record<string, string>, altchaRequired },
      { status: 400 },
    );
  }

  // Hosted demo (DEMO_MODE=1): verification is off and mail is never delivered, so
  // sign-up has ALREADY signed the user in. Send them to pick a name and then on to
  // pricing, not to a "check your email" screen for an email that never comes.
  if (process.env.DEMO_MODE === "1") {
    return redirect("/profile?next=/pricing", { headers: result.headers });
  }

  // requireEmailVerification means sign-up does NOT establish a session; the
  // user clicks the emailed link, which verifies + signs them in.
  return data(
    { ok: true, errors: {} as Record<string, string>, altchaRequired },
    { headers: result.headers },
  );
}

export default function Signup() {
  const { altchaRequired } = useLoaderData<typeof loader>();
  const actionResult = useActionData<typeof action>();
  const [password, setPassword] = useState("");

  // Prefer the action's fresher value (the challenge may have armed since load).
  const showChallenge = actionResult?.altchaRequired ?? altchaRequired;

  // Sign-up succeeded: the account exists but needs email verification before
  // sign-in works, so show the "check your email" step instead of the form.
  if (actionResult?.ok) {
    return (
      <AuthCard
        title="Check your email"
        description="We sent you a verification link. Click it to finish creating your account. The link expires in 1 hour."
      >
        <div className="text-center text-sm">
          Already verified?{" "}
          <Link to="/login" className="underline underline-offset-4">
            Login
          </Link>
        </div>
      </AuthCard>
    );
  }

  return (
    <AuthCard title="Signup" description="Enter your email below to create an account">
      <Form method="post">
        <div className="flex flex-col gap-6">
          <div className="grid gap-2">
            <Label htmlFor="email">Email</Label>
            <Input
              id="email"
              name="email"
              type="email"
              placeholder="m@example.com"
              maxLength={50}
              required
            />
            {actionResult?.errors?.email && (
              <div className="text-sm text-destructive">{actionResult.errors.email}</div>
            )}
          </div>
          <div className="grid gap-2">
            <Label htmlFor="password">Password</Label>
            <Input
              id="password"
              name="password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
            <PasswordChecklist password={password} />
            {actionResult?.errors?.password && (
              <div className="text-sm text-destructive">{actionResult.errors.password}</div>
            )}
          </div>
          <div className="grid gap-2">
            <Label htmlFor="confirmPassword">Confirm Password</Label>
            <Input id="confirmPassword" name="confirmPassword" type="password" required />
            {actionResult?.errors?.confirmPassword && (
              <div className="text-sm text-destructive">{actionResult.errors.confirmPassword}</div>
            )}
          </div>
          {showChallenge && <AltchaField error={actionResult?.errors?.altcha} />}
          <Button type="submit" className="w-full">
            Signup
          </Button>
        </div>
        <div className="mt-4 text-center text-sm">
          Already have an account?{" "}
          <Link to="/login" className="underline underline-offset-4">
            Login
          </Link>
        </div>
      </Form>
    </AuthCard>
  );
}
