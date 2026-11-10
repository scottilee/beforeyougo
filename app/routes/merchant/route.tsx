// Merchant dashboard: every retention session (reason, remedy, net revenue
// saved) and the raw webhook log, in AG Grid. Merchant role only.
import { useEffect, useState } from "react";
import { data, type LoaderFunctionArgs } from "react-router";
import { useLoaderData, useNavigate } from "react-router";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card";
import { requireMerchant } from "~/auth/auth";
import { HORIZON_CYCLES } from "~/lib/retention/policy";
import {
  listSentEmails,
  listSessionsForDashboard,
  listWebhookEvents,
} from "~/lib/retention/queries.server";
import { resumeDuePauses } from "~/lib/retention/subscriber.server";
import { paypalConfigured } from "~/lib/paypal.server";
import { MERCHANT } from "~/lib/retention/plans";
import { SessionsGrid, WebhooksGrid } from "~/components/SessionsGrid";

export async function loader({ request }: LoaderFunctionArgs) {
  await requireMerchant(request);
  if (paypalConfigured()) await resumeDuePauses().catch(() => 0);
  const demoMail = (process.env.NOTIFY_EMAIL_TRANSPORT || process.env.NOTIFY_TRANSPORT) === "demo";
  const [sessions, webhooks, outbox] = await Promise.all([
    listSessionsForDashboard(),
    listWebhookEvents(),
    demoMail ? listSentEmails() : Promise.resolve([]),
  ]);
  const real = sessions.filter((s) => !s.simulated);
  const completed = real.filter((s) => s.status === "completed");
  const stats = {
    sessions: real.length,
    retained: completed.filter((s) => s.remedy && s.remedy !== "cancel").length,
    cancelled: completed.filter((s) => s.remedy === "cancel").length,
    abandoned: real.filter((s) => s.status === "abandoned").length,
    noOffer: real.filter((s) => !s.offer_eligible).length,
    netSaved: completed.reduce((sum, s) => sum + Number(s.net_saved ?? 0), 0),
    offerCost: completed.reduce((sum, s) => sum + Number(s.offer_cost ?? 0), 0),
  };
  return data({ sessions, webhooks, stats, outbox, demoMail });
}

export default function Merchant() {
  const { sessions, webhooks, stats, outbox, demoMail } = useLoaderData<typeof loader>();
  const navigate = useNavigate();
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
