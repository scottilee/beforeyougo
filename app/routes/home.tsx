// The subscriber's account page (from the design mockup): plan, next charge and
// last charge as three cards, a billing row with the red outlined Cancel, and
// the one-step cancel that is always visible. State is live from PayPal.
import { data, redirect, type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";
import { Form, Link, useLoaderData, useNavigation, useSearchParams } from "react-router";
import { AlertTriangle } from "lucide-react";

import { Button } from "~/components/ui/button";
import { requireProfile } from "~/auth/auth";
import {
  paypalConfigured,
  activateSubscription,
  cyclesCompleted,
  getSubscription,
  paypalBuyerAutopayUrl,
} from "~/lib/paypal.server";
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
  restoreDueDiscounts,
  resumeDuePauses,
  snapshot,
} from "~/lib/retention/subscriber.server";
import { recordDomainAction } from "~/lib/metrics.server";
import { offerWinback, scheduleWinback } from "~/lib/retention/winback.server";
import { getSession } from "~/lib/retention/queries.server";

export async function loader({ request }: LoaderFunctionArgs) {
  const { userId, name } = await requireProfile(request);
  if (!paypalConfigured())
    return data({ name, configured: false as const, state: null, recovery: null, winback: null });
  await resumeDuePauses().catch(() => 0);
  await restoreDueDiscounts().catch(() => 0);
  const state = await loadSubscriberState(userId);
  const until = state?.row.discount_until_cycle ?? null;
  const recovery = state ? await getOpenSession(userId, "recovery") : null;
  // After a one-step cancel: the win-back reminder this subscriber may opt into.
  const url = new URL(request.url);
  const exitSession = url.searchParams.get("session");
  const exit = exitSession ? await getSession(exitSession, userId) : null;
  const winback = exit ? offerWinback(exit) : null;
  return data({
    name,
    configured: true as const,
    recovery: recovery ? { id: recovery.id, startedAt: recovery.started_at } : null,
    winback: winback && exit ? { prompt: winback.prompt, sessionId: exit.id } : null,
    state: state && {
      plan: PLANS[state.input.planKey],
      price: state.price,
      status: state.paypal.status,
      nextBilling: state.paypal.billing_info?.next_billing_time ?? null,
      lastPayment: state.paypal.billing_info?.last_payment ?? null,
      pauseUntil: state.row.pause_until,
      // A running discount: how many more charges at this price, then what.
      discount:
        until !== null
          ? {
              chargesLeft: Math.max(0, until - cyclesCompleted(state.paypal)),
              regularPrice: Number(state.row.discount_restore_price),
            }
          : null,
      tenureDays: state.input.tenureDays,
      totalPaid: state.input.totalPaid,
      paypalId: state.row.paypal_subscription_id,
      paypalManageUrl: paypalBuyerAutopayUrl(),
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
    return redirect(`/home?cancelled=1&session=${session.id}`);
  }
  if (intent === "reminder") {
    // Opt-in to the win-back reminder after a one-step cancel.
    const session = await getSession(String(form.get("session") ?? ""), userId);
    if (session) await scheduleWinback(session);
    return redirect("/home?cancelled=1&reminded=1");
  }
  if (intent === "resume") {
    await activateSubscription(state.row.paypal_subscription_id, "subscriber resumed");
    const paypal = await getSubscription(state.row.paypal_subscription_id);
    await updateSubscriptionStatus(state.row.id, paypal.status, null);
    return redirect("/home");
  }
  return data({ error: "unknown intent" }, { status: 400 });
}

export const fmtDate = (iso: string | Date | null | undefined) =>
  iso ? new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : "—";

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="flex flex-col gap-1.5 rounded-[18px] bg-card p-6">
      <span className="text-[13px] text-muted-foreground">{label}</span>
      <strong className="text-[22px] font-medium leading-tight">{value}</strong>
      {sub && <span className="text-sm text-muted-foreground">{sub}</span>}
    </div>
  );
}

export default function Home() {
  const { name, configured, state, recovery, winback } = useLoaderData<typeof loader>();
  const [params] = useSearchParams();
  const nav = useNavigation();
  const busy = nav.state !== "idle";
  const justCancelled = params.get("cancelled") === "1";
  const reminded = params.get("reminded") === "1";
  const welcome = params.get("welcome") === "1";

  return (
    <div className="mx-auto flex w-full max-w-[1040px] flex-col gap-7 px-6 pb-20 pt-4 sm:px-8">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <h1 className="text-[44px] font-light leading-none">Account</h1>
        <span className="text-[15px] text-muted-foreground">{name}</span>
      </div>

      {!configured && (
        <div className="rounded-[18px] bg-card p-6">
          <strong className="font-medium">PayPal is not configured.</strong>{" "}
          <span className="text-ink-soft">
            Set PAYPAL_BASIC_AUTH (or client id + secret) and run the seed.
          </span>
        </div>
      )}

      {configured && !state && (
        <div className="flex flex-wrap items-center justify-between gap-4 rounded-[18px] bg-card p-6">
          <div>
            <strong className="text-[22px] font-medium">No subscription yet</strong>
            <p className="text-ink-soft">Pick a plan and your first bag ships Tuesday.</p>
          </div>
          <Button asChild variant="brand">
            <Link to="/pricing">See the plans</Link>
          </Button>
        </div>
      )}

      {state && (
        <>
          {welcome && (
            <p className="rounded-[18px] border-[1.5px] border-brand bg-card p-4 text-ink-soft">
              Welcome to {MERCHANT.name}. PayPal confirmed your subscription; the first bag is on
              its way.
            </p>
          )}
          {justCancelled && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-[18px] bg-card p-4 text-ink-soft">
              <span>
                Your subscription is cancelled. Nothing else ships or is charged.
                {reminded && " We'll send one email on the date we agreed, and nothing else."}
              </span>
              {winback && !reminded && (
                <Form method="post" className="flex flex-wrap items-center gap-3">
                  <input type="hidden" name="intent" value="reminder" />
                  <input type="hidden" name="session" value={winback.sessionId} />
                  <span className="text-foreground">{winback.prompt}</span>
                  <Button type="submit" variant="outline" size="sm" disabled={busy}>
                    Yes, remind me
                  </Button>
                </Form>
              )}
            </div>
          )}
          {recovery && (
            <div className="flex flex-wrap items-center gap-4 rounded-[18px] border-[1.5px] border-destructive/60 bg-card p-5">
              <AlertTriangle className="size-5 shrink-0 text-destructive" />
              <div className="flex-1">
                <strong className="font-medium">Your last payment didn&apos;t go through</strong>
                <p className="text-sm text-ink-soft">
                  PayPal reported a failed charge on {fmtDate(recovery.startedAt)}. Nothing is lost
                  yet.
                </p>
              </div>
              <Button asChild>
                <Link to={`/cancel?session=${recovery.id}`}>Sort it out</Link>
              </Button>
            </div>
          )}

          <div className="grid gap-4 md:grid-cols-3">
            <Stat
              label="Plan"
              value={`${state.plan.name} · ${usd(state.price)}/mo`}
              sub={
                state.status === "ACTIVE" && state.discount && state.discount.chargesLeft > 0
                  ? `${state.discount.chargesLeft} more ${state.discount.chargesLeft === 1 ? "charge" : "charges"} at this price, then ${usd(state.discount.regularPrice)}/mo`
                  : statusLine(state.status)
              }
            />
            <Stat
              label={state.status === "SUSPENDED" ? "Paused until" : "Next charge"}
              value={
                state.status === "SUSPENDED"
                  ? fmtDate(state.pauseUntil)
                  : state.status === "ACTIVE"
                    ? fmtDate(state.nextBilling)
                    : "None"
              }
              sub={state.status === "ACTIVE" ? "Reminder email three days before" : undefined}
            />
            <Stat
              label="Last charge"
              value={
                state.lastPayment
                  ? `$${Number(state.lastPayment.amount.value).toFixed(2)} · ${fmtDate(state.lastPayment.time)}`
                  : "—"
              }
              sub={`${state.tenureDays} days with us · $${state.totalPaid.toFixed(2)} total`}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[18px] bg-card p-6">
            <div className="flex flex-col">
              <span>Billing through PayPal</span>
              <span className="text-xs text-muted-foreground">
                <span className="font-mono">{state.paypalId}</span> ·{" "}
                <a
                  href={state.paypalManageUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="underline underline-offset-4 hover:text-brand"
                >
                  View in your PayPal account
                </a>
              </span>
            </div>
            {state.status === "ACTIVE" && (
              <div className="flex flex-wrap items-center gap-3">
                <Form method="post">
                  <input type="hidden" name="intent" value="cancel_now" />
                  <button
                    type="submit"
                    disabled={busy}
                    className="text-sm text-muted-foreground underline-offset-4 hover:underline disabled:opacity-50"
                  >
                    {busy && nav.formData?.get("intent") === "cancel_now"
                      ? "Cancelling…"
                      : "Just cancel, no questions"}
                  </button>
                </Form>
                <Button asChild variant="outline-destructive">
                  <Link to="/cancel">Cancel subscription</Link>
                </Button>
              </div>
            )}
            {state.status === "SUSPENDED" && (
              <div className="flex flex-wrap items-center gap-3">
                <Form method="post">
                  <input type="hidden" name="intent" value="cancel_now" />
                  <Button type="submit" variant="outline-destructive" disabled={busy}>
                    Cancel instead
                  </Button>
                </Form>
                <Form method="post">
                  <input type="hidden" name="intent" value="resume" />
                  <Button type="submit" variant="brand" disabled={busy}>
                    Resume now
                  </Button>
                </Form>
              </div>
            )}
            {(state.status === "CANCELLED" || state.status === "EXPIRED") && (
              <Button asChild variant="outline">
                <Link to="/pricing">Start again</Link>
              </Button>
            )}
            {state.status === "APPROVAL_PENDING" && (
              <span className="text-sm text-ink-soft">Waiting for your approval on PayPal.</span>
            )}
          </div>

          <ul className="grid gap-2 text-sm text-ink-soft sm:grid-cols-2">
            {state.plan.features.map((f) => (
              <li key={f}>· {f}</li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

/** Whole dollars when the price is whole ($29), cents otherwise ($23.20). */
function usd(n: number): string {
  return `$${n.toFixed(n % 1 ? 2 : 0)}`;
}

function statusLine(status: string): string {
  switch (status) {
    case "ACTIVE":
      return "Active";
    case "SUSPENDED":
      return "Paused — billing resumes automatically";
    case "CANCELLED":
      return "Cancelled";
    case "APPROVAL_PENDING":
      return "Awaiting PayPal approval";
    default:
      return status;
  }
}
