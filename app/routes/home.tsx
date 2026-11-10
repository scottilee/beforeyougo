// The subscriber's account page: live subscription state from PayPal, the
// recovery banner after a failed payment, and the two ways out — talk to the
// agent, or the one-step "Cancel now" that is always visible.
import { data, redirect, type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";
import { Form, Link, useLoaderData, useNavigation } from "react-router";
import { AlertTriangle, MessageSquareText, PauseCircle, Play } from "lucide-react";

import { Button } from "~/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card";
import { requireProfile } from "~/auth/auth";
import { paypalConfigured, activateSubscription, getSubscription } from "~/lib/paypal.server";
import { MERCHANT, PLANS } from "~/lib/retention/plans";
import {
  abandonOpenSessions,
  createSession,
  getOpenSession,
  updateSubscriptionStatus,
} from "~/lib/retention/queries.server";
import {
  executeRemedy,
  loadSubscriberState,
  resumeDuePauses,
  snapshot,
} from "~/lib/retention/subscriber.server";
import { recordDomainAction } from "~/lib/metrics.server";

export async function loader({ request }: LoaderFunctionArgs) {
  const { userId, name } = await requireProfile(request);
  if (!paypalConfigured())
    return data({ name, configured: false as const, state: null, recovery: null });
  await resumeDuePauses().catch(() => 0);
  const state = await loadSubscriberState(userId);
  const recovery = state ? await getOpenSession(userId, "recovery") : null;
  return data({
    name,
    configured: true as const,
    recovery: recovery ? { id: recovery.id, startedAt: recovery.started_at } : null,
    state: state && {
      plan: PLANS[state.input.planKey],
      price: state.price,
      status: state.paypal.status,
      nextBilling: state.paypal.billing_info?.next_billing_time ?? null,
      lastPayment: state.paypal.billing_info?.last_payment ?? null,
      failedPayments: state.paypal.billing_info?.failed_payments_count ?? 0,
      pauseUntil: state.row.pause_until,
      tenureDays: state.input.tenureDays,
      totalPaid: state.input.totalPaid,
      paypalId: state.row.paypal_subscription_id,
    },
  });
}

export async function action({ request }: ActionFunctionArgs) {
  const { userId } = await requireProfile(request);
  const form = await request.formData();
  const intent = form.get("intent");
  const state = await loadSubscriberState(userId);
  if (!state) return redirect("/pricing");

  if (intent === "cancel_now") {
    // One-step cancel: no agent, no offer. Still a session, so the dashboard sees it.
    await abandonOpenSessions(userId);
    const session = await createSession({
      userId,
      subscriptionId: state.row.id,
      kind: "cancel",
      policy: state.decision,
      paypalBefore: snapshot(state.paypal, state.price),
      transcript: [{ role: "user", content: "[One-step cancel from the account page]" }],
    });
    recordDomainAction("retention_start", "success");
    await executeRemedy(session, state.row, "cancel");
    return redirect("/home?cancelled=1");
  }
  if (intent === "resume") {
    await activateSubscription(state.row.paypal_subscription_id, "subscriber resumed");
    const paypal = await getSubscription(state.row.paypal_subscription_id);
    await updateSubscriptionStatus(state.row.id, paypal.status, null);
    return redirect("/home");
  }
  return data({ error: "unknown intent" }, { status: 400 });
}

const fmtDate = (iso: string | Date | null) =>
  iso
    ? new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
    : "—";

export default function Home() {
  const { name, configured, state, recovery } = useLoaderData<typeof loader>();
  const nav = useNavigation();
  const busy = nav.state !== "idle";

  if (!configured) {
    return (
      <div className="mx-auto w-full max-w-3xl px-4 py-8">
        <Card>
          <CardHeader>
            <CardTitle>PayPal is not configured</CardTitle>
            <CardDescription>
              Set PAYPAL_BASIC_AUTH (or client id + secret) and run the seed.
            </CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }

  if (!state) {
    return (
      <div className="mx-auto w-full max-w-3xl px-4 py-8 space-y-6">
        <Card>
          <CardHeader>
            <CardTitle className="text-2xl font-extrabold tracking-tight">
              Welcome, {name}
            </CardTitle>
            <CardDescription>
              You don&apos;t have a {MERCHANT.name} subscription yet.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button asChild>
              <Link to="/pricing">Choose a plan</Link>
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  const active = state.status === "ACTIVE";
  const suspended = state.status === "SUSPENDED";
  const cancelled = state.status === "CANCELLED" || state.status === "EXPIRED";

  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-8 space-y-6">
      {recovery && (
        <div className="flex items-start gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-4">
          <AlertTriangle className="mt-0.5 size-5 shrink-0 text-amber-600" />
          <div className="flex-1">
            <p className="font-semibold">Your last payment didn&apos;t go through</p>
            <p className="text-sm text-muted-foreground">
              PayPal reported a failed charge on {fmtDate(recovery.startedAt)}. Let&apos;s sort it
              out so you keep your access.
            </p>
          </div>
          <Button asChild size="sm">
            <Link to={`/cancel?session=${recovery.id}`}>Fix it</Link>
          </Button>
        </div>
      )}

      <Card>
        <CardHeader>
          <CardDescription>{MERCHANT.name} subscription</CardDescription>
          <CardTitle className="flex flex-wrap items-baseline gap-x-3 text-3xl font-extrabold tracking-tight">
            {state.plan.name}
            <span className="text-xl font-semibold text-muted-foreground">
              ${state.price.toFixed(2)}/month
            </span>
            <StatusPill status={state.status} />
          </CardTitle>
        </CardHeader>
        <CardContent className="grid gap-6 sm:grid-cols-2">
          <dl className="grid grid-cols-2 gap-y-2 text-sm">
            <dt className="text-muted-foreground">Next billing</dt>
            <dd>
              {suspended
                ? `Paused until ${fmtDate(state.pauseUntil)}`
                : cancelled
                  ? "—"
                  : fmtDate(state.nextBilling)}
            </dd>
            <dt className="text-muted-foreground">Last payment</dt>
            <dd>
              {state.lastPayment
                ? `$${Number(state.lastPayment.amount.value).toFixed(2)} on ${fmtDate(state.lastPayment.time)}`
                : "—"}
            </dd>
            <dt className="text-muted-foreground">Member for</dt>
            <dd>{state.tenureDays} days</dd>
            <dt className="text-muted-foreground">Total paid</dt>
            <dd>${state.totalPaid.toFixed(2)}</dd>
            <dt className="text-muted-foreground">PayPal id</dt>
            <dd className="font-mono text-xs">{state.paypalId}</dd>
          </dl>
          <ul className="space-y-1 text-sm text-muted-foreground">
            {state.plan.features.map((f) => (
              <li key={f}>• {f}</li>
            ))}
          </ul>
        </CardContent>
      </Card>

      {active && (
        <Card>
          <CardHeader>
            <CardTitle className="text-lg">Thinking of leaving?</CardTitle>
            <CardDescription>
              Tell us why and we&apos;ll try to fix it, or cancel in one step. Either way it&apos;s
              your call.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-3">
            <Button asChild>
              <Link to="/cancel">
                <MessageSquareText /> Cancel subscription
              </Link>
            </Button>
            <Form method="post">
              <input type="hidden" name="intent" value="cancel_now" />
              <Button type="submit" variant="outline" disabled={busy}>
                {busy && nav.formData?.get("intent") === "cancel_now"
                  ? "Cancelling…"
                  : "Just cancel now"}
              </Button>
            </Form>
          </CardContent>
        </Card>
      )}

      {suspended && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-lg">
              <PauseCircle className="size-5" /> Your subscription is paused
            </CardTitle>
            <CardDescription>
              Billing resumes automatically on {fmtDate(state.pauseUntil)}. You can come back
              sooner.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-3">
            <Form method="post">
              <input type="hidden" name="intent" value="resume" />
              <Button type="submit" disabled={busy}>
                <Play /> Resume now
              </Button>
            </Form>
            <Form method="post">
              <input type="hidden" name="intent" value="cancel_now" />
              <Button type="submit" variant="outline" disabled={busy}>
                Cancel instead
              </Button>
            </Form>
          </CardContent>
        </Card>
      )}

      {cancelled && (
        <Card>
          <CardHeader>
            <CardTitle className="text-lg">This subscription is cancelled</CardTitle>
            <CardDescription>
              Thanks for practicing with us. You can start again any time.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button asChild variant="outline">
              <Link to="/pricing">See plans</Link>
            </Button>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

export function StatusPill({ status }: { status: string }) {
  const tone =
    status === "ACTIVE"
      ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
      : status === "SUSPENDED"
        ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
        : "bg-muted text-muted-foreground";
  return (
    <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold tracking-wide ${tone}`}>
      {status}
    </span>
  );
}
