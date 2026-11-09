import { data, redirect, type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";
import { Form, Link, useActionData, useLoaderData } from "react-router";

import { Button } from "~/components/ui/button";
import { AuthCard } from "~/components/AuthCard";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { redirectIfLoggedIn } from "~/auth/auth";
import { auth, withAuthCookies } from "~/auth/auth.server";
import { clearLimit, clientIp, consume, peek, rateLimitMessage } from "~/lib/rate-limit.server";
import { getLimit } from "~/lib/statsig.server";
import { fieldErrors, signInSchema } from "~/lib/validation";

// Friendly copy for the verify-email outcome Better Auth signals via query
// params on the post-verification redirect (see signup callbackURL).
function verifyErrorMessage(code: string): string {
  return code === "token_expired"
    ? "That verification link expired — sign in to get a fresh one."
    : "That verification link was invalid — sign in to get a fresh one.";
}

export async function loader({ request }: LoaderFunctionArgs) {
  await redirectIfLoggedIn(request);
  // Surface the email-verification outcome: a successful auto-sign-in never
  // reaches here (redirectIfLoggedIn sends it to /home), so a `verified` flag
  // with no session means "verified, please sign in"; an `error` code means the
  // token was bad/expired.
  const url = new URL(request.url);
  const error = url.searchParams.get("error");
  const verified = url.searchParams.get("verified");
  const notice = error
    ? ({ kind: "error", text: verifyErrorMessage(error) } as const)
    : verified
      ? ({ kind: "success", text: "Your email is verified — please sign in." } as const)
      : null;
  return data({ notice });
}

export async function action({ request }: ActionFunctionArgs) {
  // Server-side calls to auth.api bypass Better Auth's built-in limiter, so
  // throttle password guessing here, per client IP.
  const rl = consume("signin", clientIp(request), getLimit("signin"));
  if (!rl.ok) {
    return data(
      { ok: false, errors: { password: rateLimitMessage(rl) } as Record<string, string> },
      { status: 429 },
    );
  }

  const formData = await request.formData();
  const email = String(formData.get("email") || "");
  const password = String(formData.get("password") || "");

  const parsed = signInSchema.safeParse({ email, password });
  if (!parsed.success) {
    return data({ ok: false, errors: fieldErrors(parsed.error) }, { status: 400 });
  }

  // Per-user failed-login lockout (keyed by email, not IP): after LIMITS.password
  // failed attempts, block further tries even from fresh IPs. peek() rejects
  // BEFORE we call auth.api so a distributed brute force can't keep guessing.
  const emailKey = parsed.data.email.toLowerCase();
  // Resolve the per-user lockout limit once so the peek() below and the consume()
  // on failure use the SAME threshold within this request (a live Statsig config
  // change mid-request can't desync the check from the increment).
  const passwordLimit = getLimit("password");
  const lock = peek("password", emailKey, passwordLimit);
  if (!lock.ok) {
    return data(
      { ok: false, errors: { password: rateLimitMessage(lock) } as Record<string, string> },
      { status: 429 },
    );
  }

  const result = await withAuthCookies(() =>
    auth.api.signInEmail({ body: { email, password }, asResponse: true }),
  );

  if (!result.ok) {
    // Count this failure toward the per-user lockout above.
    consume("password", emailKey, passwordLimit);
    // Distinguish "right password, unverified email" (Better Auth re-sends the
    // verification link on this attempt) from bad credentials.
    const message = /verif/i.test(result.message)
      ? "Please verify your email first — we just sent you a new verification link."
      : "Invalid email or password.";
    return data(
      { ok: false, errors: { password: message } as Record<string, string> },
      { status: 400 },
    );
  }

  // Good sign-in — clear the failed-attempt counter for this account.
  clearLimit("password", emailKey);
  return redirect("/home", { headers: result.headers });
}

export default function Login() {
  const actionResult = useActionData<typeof action>();
  const { notice } = useLoaderData<typeof loader>();

  return (
    <AuthCard title="Login" description="Enter your email below to login to your account">
      {notice && (
        <div
          className={`mb-4 text-sm ${
            notice.kind === "error" ? "text-destructive" : "text-foreground"
          }`}
          role="status"
        >
          {notice.text}
        </div>
      )}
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
            <div className="flex items-center justify-between">
              <Label htmlFor="password">Password</Label>
              <Link to="/forgot-password" className="text-sm underline underline-offset-4">
                Forgot password?
              </Link>
            </div>
            <Input id="password" name="password" type="password" maxLength={50} required />
            {actionResult?.errors?.password && (
              <div className="text-sm text-destructive">{actionResult.errors.password}</div>
            )}
          </div>
          <Button type="submit" className="w-full">
            Login
          </Button>
        </div>
        <div className="mt-4 text-center text-sm">
          Don&apos;t have an account?{" "}
          <Link to="/signup" className="underline underline-offset-4">
            Sign up
          </Link>
        </div>
      </Form>
    </AuthCard>
  );
}
