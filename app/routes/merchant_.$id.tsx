// One retention session, end to end: transcript, the policy engine's snapshot
// (allowed and blocked remedies with the rule that blocked each), and the PayPal
// state before and after the remedy ran.
import { data, type LoaderFunctionArgs } from "react-router";
import { Link, useLoaderData } from "react-router";
import { ArrowLeft, Ban, CheckCircle2, MessageSquareText, Tag, Zap } from "lucide-react";

import { Button } from "~/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card";
import { requireMerchant } from "~/auth/auth";
import { agentTrace, visibleTranscript } from "~/lib/retention/agent.server";
import { money as fmtMoney } from "~/lib/retention/policy";
import { getSessionForDashboard } from "~/lib/retention/queries.server";
import { paypalMerchantSubscriptionUrl } from "~/lib/paypal.server";

export async function loader({ request, params }: LoaderFunctionArgs) {
  await requireMerchant(request);
  const s = await getSessionForDashboard(String(params.id));
  if (!s) throw new Response("Not found", { status: 404 });
  return data({
    session: {
      id: s.id,
      kind: s.kind,
      status: s.status,
      subscriber: s.subscriber,
      email: s.email,
      paypalId: s.paypal_subscription_id,
      paypalUrl: paypalMerchantSubscriptionUrl(s.paypal_subscription_id),
      reason: s.reason,
      remedy: s.remedy,
      remedyParams: s.remedy_params,
      revenueKept: s.revenue_kept,
      offerCost: s.offer_cost,
      netSaved: s.net_saved,
      startedAt: s.started_at,
      endedAt: s.ended_at,
      simulated: s.simulated,
    },
    policy: s.policy,
    before: s.paypal_before,
    after: s.paypal_after,
    transcript: visibleTranscript(s.transcript),
    trace: agentTrace(s.transcript),
  });
}

export default function MerchantSession() {
  const { session, policy, before, after, transcript, trace } = useLoaderData<typeof loader>();
  const money = (v: string | null) => (v === null ? "—" : `$${Number(v).toFixed(2)}`);
  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-8 space-y-6">
      <Button asChild variant="ghost" size="sm">
        <Link to="/merchant">
          <ArrowLeft /> All sessions
        </Link>
      </Button>
      <div className="grid gap-6 lg:grid-cols-[1fr_380px]">
        <div className="space-y-6">
          <Card>
            <CardHeader>
              <CardTitle className="text-xl">
                {session.subscriber}{" "}
                <span className="text-base font-normal text-muted-foreground">
                  · {session.email}
                </span>
              </CardTitle>
              <CardDescription>
                {session.kind === "recovery" ? "Failed-payment recovery" : "Cancel attempt"} ·{" "}
                {session.status} · {new Date(session.startedAt).toLocaleString()} · PayPal{" "}
                <a
                  href={session.paypalUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="font-mono underline underline-offset-4 hover:text-brand"
                  title="Open this subscription in PayPal's own dashboard"
                >
                  {session.paypalId}
                </a>
                {session.simulated && " · SIMULATED"}
              </CardDescription>
            </CardHeader>
            <CardContent className="grid gap-4 text-sm sm:grid-cols-4">
              <Stat label="Reason" value={session.reason?.replaceAll("_", " ") ?? "—"} />
              <Stat label="Remedy" value={session.remedy?.replaceAll("_", " ") ?? "—"} />
              <Stat label="Revenue kept" value={money(session.revenueKept)} />
              <Stat label="Net saved" value={money(session.netSaved)} strong />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Agent trace</CardTitle>
              <CardDescription>
                Every tool call the model made and what the code answered. The model can only name a
                remedy id; amounts, dates and PayPal calls come from the policy and the executor.
              </CardDescription>
            </CardHeader>
            <CardContent>
              {trace.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No tool calls: this session was a one-step cancel from the account page.
                </p>
              ) : (
                <ol className="relative space-y-4 border-l border-border pl-6">
                  {trace.map((t) => (
                    <TraceItem key={t.n} step={t} />
                  ))}
                </ol>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Transcript</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              {transcript.length === 0 && (
                <p className="text-sm text-muted-foreground">No messages.</p>
              )}
              {transcript.map((m, i) => (
                <div
                  key={i}
                  className={`flex ${m.role === "user" ? "justify-end" : "justify-start"}`}
                >
                  <div
                    className={`max-w-[80%] rounded-2xl px-4 py-2 text-sm ${
                      m.role === "user"
                        ? "bg-primary text-primary-foreground"
                        : "border border-border bg-muted/40"
                    }`}
                  >
                    {m.text}
                  </div>
                </div>
              ))}
            </CardContent>
          </Card>
        </div>

        <div className="space-y-6">
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Policy snapshot</CardTitle>
              <CardDescription>
                Computed when the session opened. The model could only choose from “allowed”.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3 text-sm">
              {policy.input && typeof policy.input.currentPrice === "number" ? (
                <dl className="grid grid-cols-2 gap-y-1">
                  <dt className="text-muted-foreground">Tenure</dt>
                  <dd>{policy.input.tenureDays} days</dd>
                  <dt className="text-muted-foreground">Total paid</dt>
                  <dd>{fmtMoney(policy.input.totalPaid, policy.input.currency ?? "USD")}</dd>
                  <dt className="text-muted-foreground">Price</dt>
                  <dd>
                    {fmtMoney(policy.input.currentPrice, policy.input.currency ?? "USD")} per cycle
                    ({policy.input.planKey})
                  </dd>
                  <dt className="text-muted-foreground">Offers (365d)</dt>
                  <dd>{policy.input.offersLast365}</dd>
                  <dt className="text-muted-foreground">Abandoned (90d)</dt>
                  <dd>{policy.input.abandonedLast90}</dd>
                  <dt className="text-muted-foreground">Refunds (365d)</dt>
                  <dd>{policy.input.refundsLast365}</dd>
                </dl>
              ) : (
                <p className="text-muted-foreground">
                  No snapshot: this row is seeded history (a past attempt recorded for the
                  guardrails), not a live session.
                </p>
              )}
              <div>
                <p className="font-medium">Allowed</p>
                <ul className="mt-1 space-y-1">
                  {policy.allowed.map((r) => (
                    <li key={r.id} className="flex justify-between gap-2">
                      <span>{r.label}</span>
                      <span className="tabular-nums text-muted-foreground">
                        kept ${r.revenueKept.toFixed(2)} · cost ${r.offerCost.toFixed(2)}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
              <div>
                <p className="font-medium">Blocked</p>
                {policy.blocked.length === 0 ? (
                  <p className="text-muted-foreground">nothing</p>
                ) : (
                  <ul className="mt-1 space-y-1 text-muted-foreground">
                    {policy.blocked.map((b) => (
                      <li key={b.id}>
                        <span className="font-mono text-xs text-foreground">{b.id}</span> — {b.rule}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-lg">PayPal state</CardTitle>
              <CardDescription>
                Read back from PayPal after the remedy ran, not inferred.
              </CardDescription>
            </CardHeader>
            <CardContent className="grid grid-cols-2 gap-3 text-xs">
              <pre className="overflow-x-auto rounded-md bg-muted p-2">
                before{"\n"}
                {JSON.stringify(before, null, 1)}
              </pre>
              <pre className="overflow-x-auto rounded-md bg-muted p-2">
                after{"\n"}
                {JSON.stringify(after, null, 1)}
              </pre>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}

function TraceItem({ step }: { step: ReturnType<typeof agentTrace>[number] }) {
  const id = String(step.input.remedy_id ?? step.input.reason ?? "");
  const meta = step.blocked
    ? {
        icon: Ban,
        tone: "bg-destructive text-destructive-foreground",
        title: `Blocked: ${step.tool}`,
      }
    : step.tool === "set_reason"
      ? { icon: Tag, tone: "bg-secondary text-secondary-foreground", title: "Reason recorded" }
      : step.tool === "present_offer"
        ? {
            icon: MessageSquareText,
            tone: "bg-secondary text-secondary-foreground",
            title: "Offer presented",
          }
        : step.tool === "execute_remedy"
          ? { icon: Zap, tone: "bg-brand text-brand-foreground", title: "Executed on PayPal" }
          : {
              icon: CheckCircle2,
              tone: "bg-secondary text-secondary-foreground",
              title: step.tool,
            };
  const Icon = meta.icon;
  return (
    <li className="relative">
      <span
        className={`absolute -left-[31px] top-0 inline-flex size-6 items-center justify-center rounded-full ${meta.tone}`}
      >
        <Icon className="size-3.5" />
      </span>
      <div className="flex flex-wrap items-baseline gap-x-2 text-sm">
        <span className="font-medium">{meta.title}</span>
        <span className="font-mono text-xs text-muted-foreground">
          {step.tool}({id})
        </span>
      </div>
      <p className={`mt-1 text-sm ${step.blocked ? "text-destructive" : "text-ink-soft"}`}>
        {step.result}
      </p>
    </li>
  );
}

function Stat({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div>
      <p className="text-xs uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className={strong ? "text-lg font-extrabold" : "font-medium"}>{value}</p>
    </div>
  );
}
