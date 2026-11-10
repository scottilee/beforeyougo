// The demo store: Summit Yoga's two plans. Subscribing creates a real PayPal
// subscription server-side and sends the subscriber to PayPal to approve it;
// /paypal/return verifies the result. Logged-out visitors go to sign up first.
import { data, redirect, type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";
import { Form, Link, useLoaderData, useNavigation } from "react-router";
import { Check } from "lucide-react";

import { Button } from "~/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card";
import { getAuthFromRequest } from "~/auth/auth";
import { createSubscription, paypalConfigured } from "~/lib/paypal.server";
import { MERCHANT, PLANS, paypalPlanId, type PlanKey } from "~/lib/retention/plans";
import { getSubscriptionForUser } from "~/lib/retention/queries.server";
import { siteConfig } from "~/lib/site-config";

export async function loader({ request }: LoaderFunctionArgs) {
  const userId = await getAuthFromRequest(request);
  const existing = userId ? await getSubscriptionForUser(userId) : null;
  return data({
    loggedIn: Boolean(userId),
    hasSubscription: Boolean(
      existing && existing.status !== "CANCELLED" && existing.status !== "EXPIRED",
    ),
    plans: Object.values(PLANS),
    configured: paypalConfigured(),
  });
}

export async function action({ request }: ActionFunctionArgs) {
  const userId = await getAuthFromRequest(request);
  if (!userId) return redirect("/signup?next=/pricing");
  const form = await request.formData();
  const key = String(form.get("plan")) as PlanKey;
  if (!(key in PLANS)) return data({ error: "Unknown plan" }, { status: 400 });
  const origin = new URL(request.url).origin;
  const sub = await createSubscription({
    planId: paypalPlanId(key),
    customId: userId, // lets webhooks map PayPal events to our user
    returnUrl: `${origin}/paypal/return`,
    cancelUrl: `${origin}/pricing?cancelled=1`,
    brandName: MERCHANT.name,
  });
  if (!sub.approveUrl)
    return data({ error: "PayPal did not return an approval link" }, { status: 502 });
  return redirect(sub.approveUrl);
}

export default function Pricing() {
  const { loggedIn, hasSubscription, plans, configured } = useLoaderData<typeof loader>();
  const nav = useNavigation();
  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-12">
      <div className="mb-10 text-center">
        <p className="text-sm font-semibold uppercase tracking-widest text-primary">
          {MERCHANT.name}
        </p>
        <h1 className="mt-2 text-4xl font-extrabold tracking-tight">{MERCHANT.tagline}</h1>
        <p className="mt-3 text-muted-foreground">
          Pick a plan. Change or cancel any time — our assistant, powered by {siteConfig.name},
          makes leaving as easy as joining.
        </p>
      </div>
      <div className="grid gap-6 sm:grid-cols-2">
        {plans.map((p) => (
          <Card key={p.key} className={p.key === "premium" ? "border-primary" : ""}>
            <CardHeader>
              <CardTitle className="flex items-baseline justify-between">
                {p.name}
                <span className="text-2xl font-extrabold">
                  ${p.price.toFixed(0)}
                  <span className="text-sm font-medium text-muted-foreground">/mo</span>
                </span>
              </CardTitle>
              <CardDescription>{p.blurb}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <ul className="space-y-2 text-sm">
                {p.features.map((f) => (
                  <li key={f} className="flex items-start gap-2">
                    <Check className="mt-0.5 size-4 text-emerald-600" /> {f}
                  </li>
                ))}
              </ul>
              {hasSubscription ? (
                <Button asChild variant="outline" className="w-full">
                  <Link to="/home">Manage my subscription</Link>
                </Button>
              ) : (
                <Form method="post">
                  <input type="hidden" name="plan" value={p.key} />
                  <Button
                    type="submit"
                    className="w-full"
                    disabled={!configured || nav.state !== "idle"}
                  >
                    {loggedIn ? "Subscribe with PayPal" : "Sign up to subscribe"}
                  </Button>
                </Form>
              )}
            </CardContent>
          </Card>
        ))}
      </div>
      {!configured && (
        <p className="mt-6 text-center text-sm text-muted-foreground">
          PayPal is not configured in this environment.
        </p>
      )}
    </div>
  );
}
