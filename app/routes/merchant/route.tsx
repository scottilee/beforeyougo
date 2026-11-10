// Merchant dashboard: every retention session (reason, remedy, net revenue
// saved) and the raw webhook log, in AG Grid. Merchant role only.
import { useEffect, useState } from "react";
import { data, redirect, type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";
import { Form, useLoaderData, useNavigate, useNavigation } from "react-router";

import { Button } from "~/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card";
import { requireMerchant } from "~/auth/auth";
import { HORIZON_CYCLES } from "~/lib/retention/policy";
import {
  getWinback,
  listSentEmails,
  listSessionsForDashboard,
  listWebhookEvents,
  listWinbacks,
} from "~/lib/retention/queries.server";
import { sendDueWinbacks, sendWhatsNew, sendWinback } from "~/lib/retention/winback.server";
import { resumeDuePauses } from "~/lib/retention/subscriber.server";
import { paypalConfigured } from "~/lib/paypal.server";
import { MERCHANT } from "~/lib/retention/plans";
import { SessionsGrid, WebhooksGrid } from "~/components/SessionsGrid";

export async function loader({ request }: LoaderFunctionArgs) {
  await requireMerchant(request);
  if (paypalConfigured()) await resumeDuePauses().catch(() => 0);
  // Due win-back reminders go out whenever the dashboard loads (no separate cron).
  await sendDueWinbacks(new URL(request.url).origin).catch(() => 0);
  const demoMail = (process.env.NOTIFY_EMAIL_TRANSPORT || process.env.NOTIFY_TRANSPORT) === "demo";
  const [sessions, webhooks, outbox, reminders] = await Promise.all([
    listSessionsForDashboard(),
    listWebhookEvents(),
    demoMail ? listSentEmails() : Promise.resolve([]),
    listWinbacks(),
  ]);
  const real = sessions.filter((s) => !s.simulated);
  const completed = real.filter((s) => s.status === "completed");
  const stats = {
    sessions: real.length,
    retained: completed.filter((s) => s.remedy && !/cancel$/.test(s.remedy)).length,
    cancelled: completed.filter((s) => s.remedy && /cancel$/.test(s.remedy)).length,
    abandoned: real.filter((s) => s.status === "abandoned").length,
    noOffer: real.filter((s) => !s.offer_eligible).length,
    netSaved: completed.reduce((sum, s) => sum + Number(s.net_saved ?? 0), 0),
    offerCost: completed.reduce((sum, s) => sum + Number(s.offer_cost ?? 0), 0),
  };
  return data({ sessions, webhooks, stats, outbox, demoMail, reminders });
}

/** Merchant actions: send a scheduled win-back reminder now (ahead of its date). */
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
  return redirect("/merchant");
}

export default function Merchant() {
  const { sessions, webhooks, stats, outbox, demoMail, reminders } = useLoaderData<typeof loader>();
  const navigate = useNavigate();
  const nav = useNavigation();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const tiles = [
    { label: "Cancel attempts", value: String(stats.sessions) },
    { label: "Retained", value: String(stats.retained), hint: "left with a remedy, not a cancel" },
    { label: "Cancelled", value: String(stats.cancelled) },
    {
      label: "Net revenue saved",
      value: `$${stats.netSaved.toFixed(2)}`,
      hint: `offers cost $${stats.offerCost.toFixed(2)}`,
    },
    { label: "No offer (policy)", value: String(stats.noOffer), hint: "cool-down or abuse rules" },
    { label: "Abandoned", value: String(stats.abandoned), hint: "opened, never finished" },
  ];

  return (
    <div className="mx-auto w-full max-w-[85rem] px-4 py-8 space-y-6 sm:px-10">
      <div>
        <p className="text-sm font-semibold uppercase tracking-widest text-primary">
          {MERCHANT.name}
        </p>
        <h1 className="text-3xl font-extrabold tracking-tight">Retention dashboard</h1>
        <p className="text-sm text-muted-foreground">
          Every cancel attempt and failed-payment recovery, with what the agent did on PayPal and
          what it was worth.
        </p>
      </div>

      <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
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

      <Card>
        <CardHeader>
          <CardTitle>Sessions</CardTitle>
          <CardDescription>
            Click a row for the transcript, the policy snapshot and PayPal&apos;s before/after
            state. Net saved = revenue kept over the next {HORIZON_CYCLES} billing cycles on the new
            terms minus what the offer gave away; a cancel saves $0. Rows marked simulated came from
            PayPal&apos;s webhook simulator and are excluded from the totals.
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
          <CardTitle>PayPal webhooks</CardTitle>
          <CardDescription>
            Every delivery, verified with PayPal&apos;s verify-webhook-signature API before anything
            acts on it.
          </CardDescription>
        </CardHeader>
        <CardContent>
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
          {reminders.some((r) => r.kind === "feature_update" && r.status === "scheduled") && (
            <Form
              method="post"
              className="mb-4 flex flex-wrap items-end gap-3 rounded-xl border border-border bg-muted p-4"
            >
              <input type="hidden" name="intent" value="whats_new" />
              <label className="flex min-w-[260px] flex-1 flex-col gap-1 text-sm">
                <span className="font-medium">Shipped something?</span>
                <span className="text-muted-foreground">
                  One line, sent now to everyone who left because something was missing and asked to
                  hear about it (
                  {
                    reminders.filter((r) => r.kind === "feature_update" && r.status === "scheduled")
                      .length
                  }{" "}
                  waiting).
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
          ) : (
            <ul className="divide-y divide-border text-sm">
              {reminders.map((r) => (
                <li key={r.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
                  <span>
                    <span className="font-medium">{r.subscriber}</span>{" "}
                    <span className="text-muted-foreground">
                      · {r.kind.replaceAll("_", " ")} · reason{" "}
                      {r.reason?.replaceAll("_", " ") ?? "—"} ·{" "}
                      {r.offer
                        ? `${Math.round(r.offer.pct * 100)}% off ${r.offer.cycles} cycle${r.offer.cycles === 1 ? "" : "s"}`
                        : "no offer"}
                    </span>
                  </span>
                  <span className="flex items-center gap-3">
                    <span className="text-muted-foreground">
                      {r.status === "scheduled"
                        ? `due ${new Date(r.due_at).toLocaleDateString()}`
                        : r.status === "sent"
                          ? `sent ${new Date(r.sent_at!).toLocaleDateString()}`
                          : r.status}
                    </span>
                    {r.status === "scheduled" && (
                      <Form method="post">
                        <input type="hidden" name="intent" value="send_reminder" />
                        <input type="hidden" name="id" value={r.id} />
                        <Button
                          type="submit"
                          variant="outline-soft"
                          size="sm"
                          disabled={nav.state !== "idle"}
                        >
                          Send now
                        </Button>
                      </Form>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      {demoMail && (
        <Card>
          <CardHeader>
            <CardTitle>Outbox</CardTitle>
            <CardDescription>
              This demo delivers no real email. Everything the app would have sent to a subscriber
              lands here.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {outbox.length === 0 ? (
              <p className="text-sm text-muted-foreground">Nothing sent yet.</p>
            ) : (
              <ul className="divide-y divide-border text-sm">
                {outbox.map((m) => (
                  <li
                    key={m.id}
                    className="flex flex-wrap items-baseline justify-between gap-2 py-2.5"
                  >
                    <span>
                      <a
                        href={`/merchant/mail/${m.id}`}
                        target="_blank"
                        rel="noreferrer"
                        className="font-medium hover:text-brand"
                      >
                        {m.subject}
                      </a>{" "}
                      <span className="text-muted-foreground">to {m.to_email}</span>
                    </span>
                    <span className="text-muted-foreground">
                      {new Date(m.created_at).toLocaleString()}
                    </span>
                  </li>
                ))}
              </ul>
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
