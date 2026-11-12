// Merchant dashboard: every retention session (reason, remedy, net revenue
// saved), the win-back reminders, the raw webhook log and the demo outbox, in
// AG Grid, plus a reasons-by-outcome chart. Merchant role only.
import { useEffect, useState } from "react";
import { useRevalidator, useSearchParams } from "react-router";
import { Radio } from "lucide-react";
import { data, redirect, type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";
import { Form, useLoaderData, useNavigate, useNavigation, useSubmit } from "react-router";

import { Button } from "~/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card";
import { requireMerchant } from "~/auth/auth";
import { CANCEL_REASONS, HORIZON_CYCLES, type CancelReason } from "~/lib/retention/policy";
import {
  getWinback,
  listSentEmails,
  listSessionsForDashboard,
  listWebhookEvents,
  listWinbacks,
} from "~/lib/retention/queries.server";
import { sendDueWinbacks, sendWhatsNew, sendWinback } from "~/lib/retention/winback.server";
import { restoreDueDiscounts, resumeDuePauses } from "~/lib/retention/subscriber.server";
import {
  SIMULATABLE_EVENTS,
  paypalConfigured,
  simulateWebhookEvent,
  type SimulatableEvent,
} from "~/lib/paypal.server";
import { logger } from "~/lib/logger.server";
import { MERCHANT } from "~/lib/retention/plans";
import { OutboxGrid, SessionsGrid, WebhooksGrid, WinbackGrid } from "~/components/SessionsGrid";
import { ReasonsChart, type ReasonRow } from "~/components/ReasonsChart";
import { getRules } from "~/lib/retention/policy-settings.server";
import { Link } from "react-router";

export async function loader({ request }: LoaderFunctionArgs) {
  await requireMerchant(request);
  if (paypalConfigured()) {
    await resumeDuePauses().catch(() => 0);
    await restoreDueDiscounts().catch(() => 0);
  }
  // Due win-back reminders go out whenever the dashboard loads (no separate cron).
  await sendDueWinbacks(new URL(request.url).origin).catch(() => 0);
  // The Outbox shows stored mail: the demo transport in hosted demos, and the
  // console transport locally (it stores a copy too), so no email ever has to be
  // delivered for the recovery and win-back messages to be seen.
  const demoMail = ["demo", "console"].includes(
    process.env.NOTIFY_EMAIL_TRANSPORT || process.env.NOTIFY_TRANSPORT || "console",
  );
  const [sessions, webhooks, outbox, reminders, rules] = await Promise.all([
    listSessionsForDashboard(),
    listWebhookEvents(),
    demoMail ? listSentEmails() : Promise.resolve([]),
    listWinbacks(),
    getRules(),
  ]);
  const policy = [
    `One retention offer per ${rules.offers.cooldownDays} days`,
    `No offers after ${rules.offers.abandonLimit} abandoned attempts in ${rules.offers.abandonWindowDays} days`,
    `Discount ${Math.round(rules.discount.shortPct * 100)}% (${Math.round(rules.discount.longPct * 100)}% after ${rules.discount.longTenureDays} days) for ${rules.discount.cycles} cycles`,
    `Pause ${rules.pause.shortCycles} cycle (${rules.pause.longCycles} after ${rules.pause.longTenureDays} days of tenure)`,
    `Full refund within ${rules.refund.fullWindowDays} days, ${Math.round(rules.refund.partialRatio * 100)}% after; none past ${rules.refund.maxAgeDays} days or within ${rules.refund.cooldownDays} days of another`,
    `Net saved is measured over ${rules.horizonCycles} billing cycles`,
  ];
  const real = sessions.filter((s) => !s.simulated);
  const completed = real.filter((s) => s.status === "completed");
  const isExit = (remedy: string | null) => Boolean(remedy && /cancel$/.test(remedy));
  const stats = {
    sessions: real.length,
    retained: completed.filter((s) => s.remedy && !isExit(s.remedy)).length,
    cancelled: completed.filter((s) => isExit(s.remedy)).length,
    abandoned: real.filter((s) => s.status === "abandoned").length,
    noOffer: real.filter((s) => !s.offer_eligible).length,
    netSaved: completed.reduce((sum, s) => sum + Number(s.net_saved ?? 0), 0),
    offerCost: completed.reduce((sum, s) => sum + Number(s.offer_cost ?? 0), 0),
  };
  // The two numbers a merchant asks for first.
  const decided = stats.retained + stats.cancelled;
  const retentionRate = decided ? stats.retained / decided : null;
  const avgSaved = real.length ? stats.netSaved / real.length : null;
  // Chart rows: one per reason (plus "no reason given" for one-step cancels), in a
  // fixed order so the chart never reshuffles as data arrives.
  const order: (CancelReason | "none")[] = [
    "too_expensive",
    "not_using",
    "missing_content",
    "bad_experience",
    "switching",
    "other",
    "none",
  ];
  const chart: ReasonRow[] = order.map((key) => {
    const rows = real.filter((s) => (s.reason ?? "none") === key && s.status !== "open");
    return {
      label: key === "none" ? "No reason given" : CANCEL_REASONS[key],
      retained: rows.filter((s) => s.status === "completed" && !isExit(s.remedy)).length,
      cancelled: rows.filter((s) => s.status === "completed" && isExit(s.remedy)).length,
      abandoned: rows.filter((s) => s.status === "abandoned").length,
    };
  });
  return data({
    sessions,
    webhooks,
    stats: { ...stats, retentionRate, avgSaved },
    outbox,
    demoMail,
    reminders,
    chart,
    policy,
  });
}

/** Merchant actions: send a reminder early, or fire "what's new" to the waiting ones. */
export async function action({ request }: ActionFunctionArgs) {
  await requireMerchant(request);
  const form = await request.formData();
  if (form.get("intent") === "send_reminder") {
    const row = await getWinback(String(form.get("id") ?? ""));
    if (row) await sendWinback(row, new URL(request.url).origin);
  }
  if (form.get("intent") === "whats_new") {
    const note = String(form.get("note") ?? "")
      .trim()
      .slice(0, 300);
    if (note) await sendWhatsNew(new URL(request.url).origin, note);
  }
  if (form.get("intent") === "simulate_event") {
    // A real PayPal API call: PayPal signs and delivers a sample event to our
    // webhook. The dashboard then watches for it to arrive.
    const type = String(form.get("event_type") ?? "") as SimulatableEvent;
    if (!SIMULATABLE_EVENTS.includes(type)) return redirect("/merchant");
    try {
      const ev = await simulateWebhookEvent(type);
      // `at` lets the page wait for a delivery NEWER than this click (the simulator
      // reuses one event id per type, so the id alone proves nothing).
      return redirect(`/merchant?simulated=${encodeURIComponent(ev.id)}&at=${Date.now()}#webhooks`);
    } catch (e) {
      logger.warn("webhook simulation failed", { error: String(e) });
      return redirect("/merchant?simulated=failed#webhooks");
    }
  }
  return redirect("/merchant");
}

export default function Merchant() {
  const { sessions, webhooks, stats, outbox, demoMail, reminders, chart, policy } =
    useLoaderData<typeof loader>();
  const navigate = useNavigate();
  const nav = useNavigation();
  const submit = useSubmit();
  const [params] = useSearchParams();
  const revalidator = useRevalidator();
  // After "Send test event": poll every 2s (up to 60s) until PayPal's delivery lands.
  const simulatedId = params.get("simulated");
  const sentAt = Number(params.get("at") ?? 0);
  const arrived = simulatedId
    ? webhooks.some((w) => w.id === simulatedId && new Date(w.received_at).getTime() >= sentAt)
    : false;
  const [waitedSec, setWaitedSec] = useState(0);
  useEffect(() => {
    if (!simulatedId || simulatedId === "failed" || arrived || waitedSec >= 60) return;
    const t = setTimeout(() => {
      setWaitedSec((s) => s + 2);
      if (revalidator.state === "idle") revalidator.revalidate();
    }, 2000);
    return () => clearTimeout(t);
  }, [simulatedId, arrived, waitedSec, revalidator]);
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const tiles = [
    {
      label: "Retention rate",
      value: stats.retentionRate === null ? "—" : `${Math.round(stats.retentionRate * 100)}%`,
      hint: `${stats.retained} kept of ${stats.retained + stats.cancelled} decided`,
    },
    {
      label: "Net revenue saved",
      value: `$${stats.netSaved.toFixed(2)}`,
      hint: `offers cost $${stats.offerCost.toFixed(2)}`,
    },
    {
      label: "Saved per attempt",
      value: stats.avgSaved === null ? "—" : `$${stats.avgSaved.toFixed(2)}`,
      hint: `across ${stats.sessions} cancel attempts`,
    },
    { label: "Retained", value: String(stats.retained), hint: "left with a remedy, not a cancel" },
    { label: "Cancelled", value: String(stats.cancelled) },
    { label: "No offer (policy)", value: String(stats.noOffer), hint: "cool-down or abuse rules" },
    { label: "Abandoned", value: String(stats.abandoned), hint: "opened, never finished" },
  ];
  const waitingForNews = reminders.filter(
    (r) => r.kind === "feature_update" && r.status === "scheduled",
  ).length;

  return (
    <div className="mx-auto w-full max-w-[85rem] px-4 py-8 space-y-6 sm:px-10">
      <div>
        <p className="text-[13px] font-medium uppercase tracking-[0.14em] text-brand">
          {MERCHANT.name}
        </p>
        <h1 className="text-[44px] font-light leading-none">Retention dashboard</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Every cancel attempt and failed-payment recovery, with what the agent did on PayPal and
          what it was worth.
        </p>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
        {tiles.map((t) => (
          <Card key={t.label}>
            <CardContent className="p-4">
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {t.label}
              </p>
              <p className="mt-1 text-[28px] font-light tabular-nums">{t.value}</p>
              {t.hint && <p className="text-xs text-muted-foreground">{t.hint}</p>}
            </CardContent>
          </Card>
        ))}
      </div>

      <div className="grid gap-6 lg:grid-cols-[1fr_360px]">
        <Card>
          <CardHeader>
            <CardTitle>Why people tried to leave</CardTitle>
            <CardDescription>
              Cancel attempts by the reason the subscriber gave, and how each ended. Hover a segment
              for the count; the sessions table below is the full detail.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <ReasonsChart rows={chart} />
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Policy</CardTitle>
            <CardDescription>
              Deterministic rules, enforced in code. The assistant can only pick from what they
              allow.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <ul className="space-y-1.5 text-ink-soft">
              {policy.map((line) => (
                <li key={line}>· {line}</li>
              ))}
            </ul>
            <Button asChild variant="outline-soft" size="sm">
              <Link to="/merchant/policy">Edit policy</Link>
            </Button>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Sessions</CardTitle>
          <CardDescription>
            Click a row for the transcript, the agent trace, the policy snapshot and PayPal&apos;s
            before/after state. Net saved = revenue kept over the next {HORIZON_CYCLES} billing
            cycles on the new terms minus what the offer gave away; a cancel saves $0. Rows marked
            simulated came from PayPal&apos;s webhook simulator and are excluded from the totals.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {mounted ? (
            <SessionsGrid
              rows={sessions.map((s) => ({ ...s, started_at: String(s.started_at) }))}
              onOpen={(id) => navigate(`/merchant/${id}`)}
            />
          ) : (
            <FallbackTable
              head={["Started", "Subscriber", "Plan", "Reason", "Remedy", "Outcome", "Net saved"]}
              rows={sessions
                .slice(0, 10)
                .map((r) => [
                  new Date(r.started_at).toLocaleString(),
                  r.subscriber,
                  r.plan_key,
                  r.reason ?? "—",
                  r.remedy ?? "—",
                  r.status,
                  r.net_saved === null ? "" : `$${Number(r.net_saved).toFixed(2)}`,
                ])}
            />
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Win-back reminders</CardTitle>
          <CardDescription>
            Subscribers who left and asked to hear from us once. The reason fixed the timing and the
            offer; the email carries a link that applies the offer to a new subscription. Due
            reminders go out when this page loads; “Send now” sends one early.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {waitingForNews > 0 && (
            <Form
              method="post"
              className="mb-4 flex flex-wrap items-end gap-3 rounded-xl border border-border bg-muted p-4"
            >
              <input type="hidden" name="intent" value="whats_new" />
              <label className="flex min-w-[260px] flex-1 flex-col gap-1 text-sm">
                <span className="font-medium">Shipped something?</span>
                <span className="text-muted-foreground">
                  One line, sent now to everyone who left because something was missing and asked to
                  hear about it ({waitingForNews} waiting).
                </span>
                <input
                  name="note"
                  required
                  maxLength={300}
                  placeholder="Decaf is here: a Peruvian Swiss-water decaf joins every plan this month."
                  className="mt-1 h-11 rounded-xl border border-input bg-card px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                />
              </label>
              <Button type="submit" variant="brand" disabled={nav.state !== "idle"}>
                Send what&apos;s new
              </Button>
            </Form>
          )}
          {reminders.length === 0 ? (
            <p className="text-sm text-muted-foreground">None scheduled.</p>
          ) : mounted ? (
            <WinbackGrid
              rows={reminders.map((r) => ({
                id: r.id,
                subscriber: r.subscriber,
                email: r.email,
                kind: r.kind,
                reason: r.reason,
                offer: r.offer,
                due_at: String(r.due_at),
                status: r.status,
                sent_at: r.sent_at ? String(r.sent_at) : null,
              }))}
              onSend={(id) => submit({ intent: "send_reminder", id }, { method: "post" })}
            />
          ) : (
            <FallbackTable
              head={["Subscriber", "Reminder", "Left because", "Offer", "Due", "Status"]}
              rows={reminders.map((r) => [
                r.subscriber,
                r.kind.replaceAll("_", " "),
                r.reason?.replaceAll("_", " ") ?? "—",
                r.offer ? `${Math.round(r.offer.pct * 100)}% off ${r.offer.cycles}` : "none",
                new Date(r.due_at).toLocaleDateString(),
                r.status,
              ])}
            />
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle id="webhooks">PayPal webhooks</CardTitle>
          <CardDescription>
            Every delivery, verified with PayPal&apos;s verify-webhook-signature API before anything
            acts on it.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Form
            method="post"
            className="mb-4 flex flex-wrap items-end gap-3 rounded-xl border border-border bg-muted p-4"
          >
            <input type="hidden" name="intent" value="simulate_event" />
            <label className="flex min-w-[240px] flex-1 flex-col gap-1 text-sm">
              <span className="font-medium">Send a test event from PayPal</span>
              <span className="text-muted-foreground">
                PayPal signs and delivers its own sample event. It&apos;s verified like any other
                and, because the sample subscription isn&apos;t ours, filed as simulated without
                touching a subscriber.
              </span>
              <select
                name="event_type"
                defaultValue="BILLING.SUBSCRIPTION.PAYMENT.FAILED"
                className="mt-1 h-11 rounded-xl border border-input bg-card px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
              >
                {[
                  "BILLING.SUBSCRIPTION.PAYMENT.FAILED",
                  "BILLING.SUBSCRIPTION.SUSPENDED",
                  "BILLING.SUBSCRIPTION.CANCELLED",
                  "PAYMENT.SALE.COMPLETED",
                ].map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </label>
            <Button type="submit" variant="brand" disabled={nav.state !== "idle"}>
              <Radio /> Send test event
            </Button>
          </Form>
          {simulatedId && (
            <p className="mb-3 text-sm" aria-live="polite">
              {simulatedId === "failed"
                ? "PayPal didn't accept the simulation request; check PAYPAL_WEBHOOK_ID and the logs."
                : arrived
                  ? `Delivered and signature-verified ${Math.max(1, waitedSec)}s after the click: ${simulatedId} is at the top of the grid.`
                  : waitedSec >= 60
                    ? `PayPal accepted ${simulatedId} but it hasn't arrived after a minute. Is the tunnel up? PayPal will keep retrying.`
                    : `PayPal accepted ${simulatedId}; waiting for the signed delivery… ${waitedSec}s`}
            </p>
          )}
          {mounted ? (
            <WebhooksGrid
              rows={webhooks.map((w) => ({ ...w, received_at: String(w.received_at) }))}
            />
          ) : (
            <FallbackTable
              head={["Received", "Event", "Signature", "Simulated", "Subscription"]}
              rows={webhooks
                .slice(0, 8)
                .map((w) => [
                  new Date(w.received_at).toLocaleString(),
                  w.event_type,
                  w.verified ? "verified" : "REJECTED",
                  w.simulated ? "yes" : "",
                  w.resource_id ?? "",
                ])}
            />
          )}
        </CardContent>
      </Card>

      {demoMail && (
        <Card>
          <CardHeader>
            <CardTitle>Outbox</CardTitle>
            <CardDescription>
              This demo delivers no real email. Everything the app would have sent to a subscriber
              lands here; click a subject to read it.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {outbox.length === 0 ? (
              <p className="text-sm text-muted-foreground">Nothing sent yet.</p>
            ) : mounted ? (
              <OutboxGrid
                rows={outbox.map((m) => ({
                  id: m.id,
                  created_at: String(m.created_at),
                  subject: m.subject,
                  to_email: m.to_email,
                  type: m.type,
                }))}
              />
            ) : (
              <FallbackTable
                head={["Sent", "Subject", "To"]}
                rows={outbox.map((m) => [
                  new Date(m.created_at).toLocaleString(),
                  m.subject,
                  m.to_email,
                ])}
              />
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}

/** Server-rendered stand-in for a grid until it mounts (and for no-JS readers). */
function FallbackTable({ head, rows }: { head: string[]; rows: string[][] }) {
  return (
    <div className="overflow-x-auto rounded-xl border border-border text-sm">
      <table className="w-full">
        <thead className="bg-muted text-left text-xs uppercase tracking-wide text-muted-foreground">
          <tr>
            {head.map((h) => (
              <th key={h} className="px-3 py-2 font-medium">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && (
            <tr>
              <td className="px-3 py-3 text-muted-foreground" colSpan={head.length}>
                Nothing yet.
              </td>
            </tr>
          )}
          {rows.map((r, i) => (
            <tr key={i} className="border-t border-border">
              {r.map((c, j) => (
                <td key={j} className="px-3 py-2">
                  {c}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
