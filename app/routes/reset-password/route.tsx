import { useState } from "react";
import { data, redirect, type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData } from "react-router";

import { Button } from "~/components/ui/button";
import { AuthCard } from "~/components/AuthCard";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { auth, withAuthCookies } from "~/auth/auth.server";
import { PasswordChecklist } from "~/components/PasswordChecklist";
import { clientIp, consume, rateLimitMessage } from "~/lib/rate-limit.server";
import { getLimit } from "~/lib/statsig.server";
import { fieldErrors, resetPasswordSchema } from "~/lib/validation";

export async function loader({ request }: LoaderFunctionArgs) {
  // Better Auth redirects the emailed link here with the reset token in the query.
  const token = new URL(request.url).searchParams.get("token");
  if (!token) {
    return data({
      error: "Missing reset token. Please use the link from your email.",
      token: null,
    });
  }
  return data({ error: null, token });
}

export async function action({ request }: ActionFunctionArgs) {
  // Throttle reset-token guessing (auth.api is called server-side, which
  // bypasses Better Auth's built-in limiter).
  const rl = consume("reset", clientIp(request), getLimit("reset"));
  if (!rl.ok) {
    return data(
      { ok: false, errors: { password: rateLimitMessage(rl) } as Record<string, string> },
      { status: 429 },
    );
  }

  const formData = await request.formData();
  const password = String(formData.get("password") || "");
  const confirmPassword = String(formData.get("confirmPassword") || "");
  const token = String(formData.get("token") || "");

  const parsed = resetPasswordSchema.safeParse({ password, confirmPassword });
  if (!parsed.success) {
    return data({ ok: false, errors: fieldErrors(parsed.error) }, { status: 400 });
  }

  if (!token) {
    return data(
      {
        ok: false,
        errors: { password: "Invalid or expired reset link." } as Record<string, string>,
      },
      { status: 400 },
    );
  }

  const result = await withAuthCookies(() =>
    auth.api.resetPassword({ body: { newPassword: password, token }, asResponse: true }),
  );

  if (!result.ok) {
    return data(
      {
        ok: false,
        errors: {
          password: "Invalid or expired reset link. Please request a new one.",
        } as Record<string, string>,
      },
      { status: 400 },
    );
  }

  return redirect("/login", { headers: result.headers });
}

export default function ResetPassword() {
  const loaderResult = useLoaderData<typeof loader>();
  const actionResult = useActionData<typeof action>();
  const [password, setPassword] = useState("");

  // Show error if the reset link is invalid
  if (loaderResult?.error) {
    return (
      <AuthCard title="Reset Password">
        <p className="text-sm text-destructive">{loaderResult.error}</p>
      </AuthCard>
    );
  }

  return (
    <AuthCard title="Reset Password" description="Enter your new password below">
      <Form method="post">
        <div className="flex flex-col gap-6">
          <div className="grid gap-2">
            <Label htmlFor="password">New Password</Label>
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
            <Label htmlFor="confirmPassword">Confirm New Password</Label>
            <Input id="confirmPassword" name="confirmPassword" type="password" required />
            {actionResult?.errors?.confirmPassword && (
              <div className="text-sm text-destructive">{actionResult.errors.confirmPassword}</div>
            )}
          </div>
          <Button type="submit" className="w-full">
            Update Password
          </Button>
        </div>
      </Form>
    </AuthCard>
  );
}
