import { useEffect, useState } from "react";
import { data, type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData, useNavigation } from "react-router";

import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { Separator } from "~/components/ui/separator";
import { redirect } from "react-router";
import { requireAuth } from "~/auth/auth";
import { auth, withAuthCookies } from "~/auth/auth.server";
import { safeNext } from "~/lib/safe-next";

export async function action({ request }: ActionFunctionArgs) {
  await requireAuth(request);

  const formData = await request.formData();
  const intent = String(formData.get("intent") || "");

  if (intent === "update-name") {
    const name = String(formData.get("name") || "").trim();
    if (!name) {
      return data({ ok: false, intent, msg: "Please add a name" }, { status: 400 });
    }
    const result = await withAuthCookies(() =>
      auth.api.updateUser({ body: { name }, headers: request.headers, asResponse: true }),
    );
    if (!result.ok) {
      return data({ ok: false, intent, msg: result.message }, { status: 400 });
    }
    // First visit from the hosted demo's sign-up (?next=/pricing): carry on there.
    const next = safeNext(String(formData.get("next") || ""));
    if (next) return redirect(next, { headers: result.headers });
    return data({ ok: true, intent, msg: "Name updated" }, { headers: result.headers });
  }

  if (intent === "update-email") {
    const email = String(formData.get("email") || "").trim();
    if (!email || !email.includes("@")) {
      return data(
        { ok: false, intent, msg: "Please enter a valid email address" },
        { status: 400 },
      );
    }
    const result = await withAuthCookies(() =>
      auth.api.changeEmail({
        body: { newEmail: email, callbackURL: "/profile" },
        headers: request.headers,
        asResponse: true,
      }),
    );
    if (!result.ok) {
      return data({ ok: false, intent, msg: result.message }, { status: 400 });
    }
    return data(
      { ok: true, intent, msg: "Check your current email address to confirm the change." },
      { headers: result.headers },
    );
  }

  return data({ ok: false, intent, msg: "Unknown action" }, { status: 400 });
}

export async function loader({ request }: LoaderFunctionArgs) {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    throw redirect("/login");
  }

  return data({
    profile: {
      id: session.user.id,
      name: session.user.name ?? "",
      email: session.user.email,
    },
    next: safeNext(new URL(request.url).searchParams.get("next")),
  });
}

export default function ProfilePage() {
  const { profile, next } = useLoaderData<typeof loader>();
  const navigation = useNavigation();
  const actionResult = useActionData<typeof action>();

  const submittingIntent =
    navigation.state === "submitting" ? String(navigation.formData?.get("intent") ?? "") : null;

  const originalName = profile.name || "";
  const [name, setName] = useState(originalName);
  const [email, setEmail] = useState(profile.email);
  const [alertDismissed, setAlertDismissed] = useState(false);

  useEffect(() => {
    setAlertDismissed(false);
  }, [actionResult]);

  const nameChanged = name !== originalName;
  const emailChanged = email !== profile.email;

  return (
    <div className="mx-auto w-full max-w-md px-4 py-8 space-y-8">
      {actionResult && !alertDismissed && (
        <Alert
          variant={actionResult.ok ? "default" : "destructive"}
          onDismiss={() => setAlertDismissed(true)}
        >
          <AlertDescription>{actionResult.msg}</AlertDescription>
        </Alert>
      )}

      {/* Name section */}
      <section>
        <h1 className="text-3xl font-extrabold tracking-tight">Profile</h1>
        <p className="text-sm text-muted-foreground mb-4">Update your profile</p>
        <Form method="post">
          <input type="hidden" name="intent" value="update-name" />
          {next && <input type="hidden" name="next" value={next} />}
          <div className="grid w-full items-center gap-4">
            <div className="flex flex-col space-y-1.5">
              <Label htmlFor="name">Name</Label>
              <Input
                id="name"
                name="name"
                type="text"
                onChange={(e) => setName(e.currentTarget.value)}
                placeholder="Enter your name"
                value={name}
              />
            </div>
          </div>
          <div className="flex justify-end my-4">
            <Button
              type="submit"
              variant="outline"
              disabled={!nameChanged || submittingIntent === "update-name"}
            >
              {submittingIntent === "update-name" ? "Saving..." : "Update"}
            </Button>
          </div>
        </Form>
      </section>

      <Separator />

      {/* Email section */}
      <section>
        <h2 className="text-xl font-semibold tracking-tight">Email</h2>
        <p className="text-sm text-muted-foreground mb-4">
          Update your email address — you&apos;ll receive a confirmation link at the new address.
        </p>
        <Form method="post">
          <input type="hidden" name="intent" value="update-email" />
          <div className="grid w-full items-center gap-4">
            <div className="flex flex-col space-y-1.5">
              <Label htmlFor="email">Email</Label>
              <Input
                id="email"
                name="email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.currentTarget.value)}
              />
            </div>
          </div>
          <div className="flex justify-end my-4">
            <Button
              type="submit"
              variant="outline"
              disabled={!emailChanged || submittingIntent === "update-email"}
            >
              {submittingIntent === "update-email" ? "Sending..." : "Update"}
            </Button>
          </div>
        </Form>
      </section>
    </div>
  );
}
