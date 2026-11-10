// Checkout: the two plans, styled like the landing's plan band. Subscribing
// creates a real PayPal subscription server-side and sends the subscriber to
// PayPal to approve it; /paypal/return verifies the result. Logged-out visitors
// go to sign up first.
import { data, redirect, type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";
import { useLoaderData, useNavigation, useSearchParams } from "react-router";

import { getAuthFromRequest } from "~/auth/auth";
import { createSubscription, paypalConfigured } from "~/lib/paypal.server";
import { MERCHANT, PLANS, paypalPlanId, type PlanKey } from "~/lib/retention/plans";
import { getSubscriptionForUser } from "~/lib/retention/queries.server";
import { claimableWinback } from "~/lib/retention/winback.server";
import { getWinback } from "~/lib/retention/queries.server";
import { siteConfig } from "~/lib/site-config";
import { PlanCard } from "~/components/PlanCard";

export async function loader({ request }: LoaderFunctionArgs) {
  const userId = await getAuthFromRequest(request);
  const existing = userId ? await getSubscriptionForUser(userId) : null;
  // A win-back email links here with ?offer=<reminder id>. Validate it for the
  // signed-in subscriber and remember it in a cookie so /paypal/return can apply
  // the fixed rejoin price to the new subscription.
  const offerId = new URL(request.url).searchParams.get("offer");
  const headers = new Headers();
  let offer: { pct: number; cycles: number } | null = null;
  if (offerId) {
    const row = userId ? await claimableWinback(offerId, userId) : await getWinback(offerId);
    if (row?.offer && row.status === "sent") {
      offer = row.offer;
      headers.append(
        "Set-Cookie",
        `winback_offer=${row.id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 24 * 3600}`,
      );
    }
  }
  return data(
    {
      offer,
      loggedIn: Boolean(userId),
      hasSubscription: Boolean(
        existing && existing.status !== "CANCELLED" && existing.status !== "EXPIRED",
      ),
      configured: paypalConfigured(),
    },
    { headers },
  );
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

const next = [
  [
    "Approve on PayPal",
    "You'll be sent to PayPal to confirm the monthly amount. The first bag is charged right away.",
  ],
  ["Your account page", "See your plan, next charge and last payment, live from PayPal."],
  [
    "Leaving is one button",
    "Pause, downgrade, a refund or a cancel — the assistant does it on PayPal while you watch.",
  ],
] as const;

export default function Pricing() {
  const { loggedIn, hasSubscription, configured, offer } = useLoaderData<typeof loader>();
  const [params] = useSearchParams();
  const nav = useNavigation();
  const cancelled = params.get("cancelled") === "1";
  const error = params.get("error");
  return (
    <div className="mx-auto w-full max-w-[1120px] px-6 pb-24 pt-10 sm:px-8">
      <div className="flex max-w-[700px] flex-col gap-3.5">
        <p className="text-[13px] font-medium uppercase tracking-[0.14em] text-brand">Pricing</p>
        <h1 className="text-[44px] font-normal leading-[1.1] tracking-[-0.02em]">
          Two plans, both monthly
        </h1>
        <p className="text-[17px] leading-relaxed text-ink-soft">
          Free shipping on both. Downgrade, pause or leave from your account page.
        </p>
      </div>

      {offer && !hasSubscription && (
        <p className="mt-6 rounded-[18px] border-[1.5px] border-brand bg-card p-4 text-ink-soft">
          Welcome back. Your first {offer.cycles === 1 ? "cycle is" : `${offer.cycles} cycles are`}{" "}
          {Math.round(offer.pct * 100)}% off; it applies automatically after you subscribe.
          {!loggedIn && " Sign in with the account you had before so we can match it."}
        </p>
      )}
      {cancelled && (
        <p className="mt-6 rounded-[18px] bg-card p-4 text-sm text-ink-soft">
          No problem — nothing was charged. Pick a plan whenever you&apos;re ready.
        </p>
      )}
      {error && (
        <p className="mt-6 rounded-[18px] border border-destructive/40 bg-card p-4 text-sm text-destructive">
          We couldn&apos;t match that PayPal approval to your account. Please try again.
        </p>
      )}

      <div className="mt-10 grid gap-6 md:grid-cols-2">
        <PlanCard
          plan={PLANS.basic}
          cta={loggedIn ? "Subscribe with PayPal" : "Sign up to subscribe"}
          disabled={!configured || nav.state !== "idle"}
          manageHref={hasSubscription ? "/home" : undefined}
        />
        <PlanCard
          plan={PLANS.premium}
          featured
          cta={loggedIn ? "Subscribe with PayPal" : "Sign up to subscribe"}
          disabled={!configured || nav.state !== "idle"}
          manageHref={hasSubscription ? "/home" : undefined}
        />
      </div>

      <ol className="mt-16 grid gap-4 md:grid-cols-3">
        {next.map(([title, text], i) => (
          <li key={title} className="flex flex-col gap-2.5 rounded-[18px] bg-card p-6">
            <span className="text-sm text-muted-foreground">Step {i + 1}</span>
            <strong className="text-xl font-medium">{title}</strong>
            <span className="leading-relaxed text-ink-soft">{text}</span>
          </li>
        ))}
      </ol>

      <p className="mt-10 text-sm text-muted-foreground">
        Cancellation and retention are handled by {siteConfig.name}; every change runs on
        PayPal&apos;s subscription API and is confirmed from PayPal&apos;s state.
        {!configured && " PayPal is not configured in this environment."}
      </p>
    </div>
  );
}
