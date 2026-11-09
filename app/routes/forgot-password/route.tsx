import { data, type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";
import { Form, Link, useActionData, useLoaderData } from "react-router";

import { AltchaField } from "~/components/AltchaField";
import { Button } from "~/components/ui/button";
import { AuthCard } from "~/components/AuthCard";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { redirectIfLoggedIn } from "~/auth/auth";
import { auth } from "~/auth/auth.server";
import { isChallengeArmed, recordChallengeAttempt, verifyChallenge } from "~/lib/altcha.server";
import { logger } from "~/lib/logger.server";
import { clientIp, consume, rateLimitMessage } from "~/lib/rate-limit.server";
import { getLimit } from "~/lib/statsig.server";
import { fieldErrors, forgotPasswordSchema } from "~/lib/validation";

export async function loader({ request }: LoaderFunctionArgs) {
  await redirectIfLoggedIn(request);
  // Tell the form whether the adaptive ALTCHA challenge is armed for resets.
  return { altchaRequired: isChallengeArmed("reset") };
}

export async function action({ request }: ActionFunctionArgs) {
  // Record this attempt for the "reset" trigger; echo altchaRequired in every
  // response so the re-rendered form shows the widget when armed.
  const altchaRequired = recordChallengeAttempt("reset");

  const formData = await request.formData();
  const email = String(formData.get("email") || "");

  const parsed = forgotPasswordSchema.safeParse({ email });
  if (!parsed.success) {
    return data(
      {
        ok: false,
        sent: false,
        error: fieldErrors(parsed.error).email ?? "Invalid email.",
        altchaRequired,
      },
      { status: 400 },
    );
  }

  // Each request sends a real email, so throttle both per client IP and per
  // target address (so one IP can't flood a victim's inbox from many forms,
  // and a botnet can't grind one address). auth.api is called server-side,
  // which bypasses Better Auth's built-in limiter.
  const perIp = consume("forgot", clientIp(request), getLimit("forgot"));
  const perEmail = consume(
    "forgot:email",
    parsed.data.email.toLowerCase(),
    getLimit("forgot:email"),
  );
  if (!perIp.ok || !perEmail.ok) {
    const limited = perIp.ok ? perEmail : perIp;
    return data(
      { ok: false, sent: false, error: rateLimitMessage(limited), altchaRequired },
      { status: 429 },
    );
  }

  // Adaptive challenge: when armed, require a valid, unused ALTCHA solution before
  // sending the reset email.
  if (altchaRequired) {
    const token = String(formData.get("altcha") || "");
    if (!(await verifyChallenge(token))) {
      logger.warn("altcha verification failed", {
        reason: token ? "invalid" : "missing",
        scope: "reset",
      });
      return data(
        {
          ok: false,
          sent: false,
          error: "Please complete the challenge and try again.",
          altchaRequired: true,
        },
        { status: 400 },
      );
    }
  }

  // Always show success to avoid leaking whether an email exists. Better Auth
  // emails a link to /reset-password?token=... via the notify seam.
  //
  // redirectTo is RELATIVE on purpose: Better Auth resolves it against baseURL
  // (https) for the callbackURL. Deriving an absolute origin from request.url
  // yields http:// behind the TLS-terminating proxy (react-router-serve doesn't
  // honor X-Forwarded-Proto), which fails Better Auth's trustedOrigins check
  // (INVALID_CALLBACK_URL). Matches the relative callbackURL used at signup.
  try {
    await auth.api.requestPasswordReset({
      body: { email, redirectTo: "/reset-password" },
    });
  } catch {
    // Swallow errors so we never reveal whether the address is registered.
  }

  return data({ ok: true, sent: true, error: null, altchaRequired });
}

export default function ForgotPassword() {
  const { altchaRequired } = useLoaderData<typeof loader>();
  const actionResult = useActionData<typeof action>();

  // Prefer the action's fresher value (the challenge may have armed since load).
  const showChallenge = actionResult?.altchaRequired ?? altchaRequired;

  return (
    <AuthCard
      title="Forgot Password"
      description="Enter your email and we'll send you a reset link"
    >
      {actionResult?.sent ? (
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            If that email exists, we&apos;ve sent a reset link. Check your inbox.
          </p>
          <Link to="/login" className="text-sm underline underline-offset-4">
            Back to login
          </Link>
        </div>
      ) : (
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
              {actionResult?.error && (
                <div className="text-sm text-destructive">{actionResult.error}</div>
              )}
            </div>
            {showChallenge && <AltchaField />}
            <Button type="submit" className="w-full">
              Send Reset Link
            </Button>
          </div>
          <div className="mt-4 text-center text-sm">
            <Link to="/login" className="underline underline-offset-4">
              Back to login
            </Link>
          </div>
        </Form>
      )}
    </AuthCard>
  );
}
