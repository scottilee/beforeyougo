// One retention session, end to end: transcript, the policy engine's snapshot
// (allowed and blocked remedies with the rule that blocked each), and the PayPal
// state before and after the remedy ran.
import { data, type LoaderFunctionArgs } from "react-router";
import { Link, useLoaderData } from "react-router";
import { ArrowLeft } from "lucide-react";

import { Button } from "~/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card";
import { requireMerchant } from "~/auth/auth";
import { visibleTranscript } from "~/lib/retention/agent.server";
import { getSessionForDashboard } from "~/lib/retention/queries.server";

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
  });
}

export default function MerchantSession() {
  const { session, policy, before, after, transcript } = useLoaderData<typeof loader>();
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
                {session.paypalId}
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
              <dl className="grid grid-cols-2 gap-y-1">
                <dt className="text-muted-foreground">Tenure</dt>
                <dd>{policy.input.tenureDays} days</dd>
                <dt className="text-muted-foreground">Total paid</dt>
                <dd>${policy.input.totalPaid.toFixed(2)}</dd>
                <dt className="text-muted-foreground">Price</dt>
                <dd>
                  ${policy.input.currentPrice.toFixed(2)}/mo ({policy.input.planKey})
                </dd>
                <dt className="text-muted-foreground">Offers (365d)</dt>
                <dd>{policy.input.offersLast365}</dd>
                <dt className="text-muted-foreground">Abandoned (90d)</dt>
                <dd>{policy.input.abandonedLast90}</dd>
                <dt className="text-muted-foreground">Refunds (365d)</dt>
                <dd>{policy.input.refundsLast365}</dd>
              </dl>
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

function Stat({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div>
      <p className="text-xs uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className={strong ? "text-lg font-extrabold" : "font-medium"}>{value}</p>
    </div>
  );
}
