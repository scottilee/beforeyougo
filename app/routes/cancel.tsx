// The agent chat. Opening it creates a retention session with a frozen policy
// snapshot; leaving without finishing marks it abandoned (which the guardrails
// count). "Cancel now" is always on screen and bypasses the model entirely.
import { useEffect, useRef, useState } from "react";
import { data, redirect, type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";
import { Link, useFetcher, useLoaderData } from "react-router";
import { ArrowLeft, Send, ShieldCheck } from "lucide-react";

import { Button } from "~/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "~/components/ui/card";
import { requireProfile } from "~/auth/auth";
import { agentConfigured, runAgentTurn, visibleTranscript } from "~/lib/retention/agent.server";
import { CANCEL_REASONS, type PolicyDecision } from "~/lib/retention/policy";
import { abandonOpenSessions, createSession, getSession } from "~/lib/retention/queries.server";
import { executeRemedy, loadSubscriberState, snapshot } from "~/lib/retention/subscriber.server";
import { recordDomainAction } from "~/lib/metrics.server";

export async function loader({ request }: LoaderFunctionArgs) {
  const { userId } = await requireProfile(request);
  const state = await loadSubscriberState(userId);
  if (!state) return redirect("/pricing");

  const url = new URL(request.url);
  const requested = url.searchParams.get("session");
  // A recovery session (from the failed-payment webhook) is resumed by id;
  // otherwise this is a cancel attempt: close any stale one and start fresh.
  let session = requested ? await getSession(requested, userId) : null;
  if (session && session.status !== "open") session = null;
  let opening: string[] = [];
  if (!session) {
    if (state.paypal.status !== "ACTIVE" && state.paypal.status !== "SUSPENDED")
      return redirect("/home");
    const stale = await abandonOpenSessions(userId);
    // Re-read the policy AFTER marking stale sessions abandoned so the
    // start-and-abandon counter reflects this very behaviour.
    const fresh = stale > 0 ? await loadSubscriberState(userId) : state;
    session = await createSession({
      userId,
      subscriptionId: fresh!.row.id,
      kind: "cancel",
      policy: fresh!.decision,
      paypalBefore: snapshot(fresh!.paypal, fresh!.price),
    });
    recordDomainAction("retention_start", "success");
    if (agentConfigured()) {
      const turn = await runAgentTurn({ session, state: fresh!, userText: null });
      opening = turn.texts;
      session.transcript = turn.transcript;
    }
  } else if (session.transcript.length === 0 && agentConfigured()) {
    const turn = await runAgentTurn({ session, state, userText: null });
    opening = turn.texts;
    session.transcript = turn.transcript;
  }

  return data({
    sessionId: session.id,
    kind: session.kind,
    agent: agentConfigured(),
    messages: opening.length
      ? opening.map((t) => ({ role: "assistant" as const, text: t }))
      : visibleTranscript(session.transcript),
    policy: publicPolicy(session.policy),
    done: session.status !== "open",
  });
}

/** What the subscriber may see of the policy: the options and why some are off. */
function publicPolicy(d: PolicyDecision) {
  return {
    offerEligible: d.offerEligible,
    blockers: d.eligibilityBlockers,
    allowed: d.allowed.map((r) => ({ id: r.id, label: r.label, kind: r.kind })),
    blocked: d.blocked.map((b) => ({ id: b.id, rule: b.rule })),
    reasons: Object.values(CANCEL_REASONS),
  };
}

export async function action({ request }: ActionFunctionArgs) {
  const { userId } = await requireProfile(request);
  const form = await request.formData();
  const sessionId = String(form.get("session") ?? "");
  const intent = String(form.get("intent") ?? "message");
  const session = await getSession(sessionId, userId);
  if (!session || session.status !== "open")
    return data({ error: "This conversation has ended." }, { status: 400 });
  const state = await loadSubscriberState(userId);
  if (!state) return redirect("/pricing");

  if (intent === "cancel_now") {
    const result = await executeRemedy(session, state.row, "cancel");
    return data({ texts: [result.summary], done: true, executed: result.remedy.id, error: null });
  }
  const text = String(form.get("text") ?? "")
    .trim()
    .slice(0, 1000);
  if (!text) return data({ error: "Say something first." }, { status: 400 });
  if (!agentConfigured())
    return data(
      { error: "The assistant is not configured (APP_ANTHROPIC_API_KEY)." },
      { status: 503 },
    );
  const turn = await runAgentTurn({ session, state, userText: text });
  return data({
    texts: turn.texts,
    done: turn.done,
    executed: turn.executed?.remedy.id ?? null,
    offered: turn.offered?.id ?? null,
    error: null,
  });
}

type Msg = { role: "user" | "assistant"; text: string };

export default function Cancel() {
  const {
    sessionId,
    kind,
    agent,
    messages: initial,
    policy,
    done: initiallyDone,
  } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const [messages, setMessages] = useState<Msg[]>(initial);
  const [done, setDone] = useState(initiallyDone);
  const [text, setText] = useState("");
  const [executed, setExecuted] = useState<string | null>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const busy = fetcher.state !== "idle";

  // Append the agent's reply when a turn completes.
  const lastData = useRef<unknown>(null);
  useEffect(() => {
    if (fetcher.state !== "idle" || !fetcher.data || fetcher.data === lastData.current) return;
    lastData.current = fetcher.data;
    const d = fetcher.data as {
      texts?: string[];
      done?: boolean;
      executed?: string | null;
      error?: string | null;
    };
    if (d.texts?.length)
      setMessages((m) => [...m, ...d.texts!.map((t) => ({ role: "assistant" as const, text: t }))]);
    if (d.error) setMessages((m) => [...m, { role: "assistant", text: d.error! }]);
    if (d.done) setDone(true);
    if (d.executed) setExecuted(d.executed);
  }, [fetcher.state, fetcher.data]);

  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, busy]);

  const send = () => {
    const t = text.trim();
    if (!t || busy || done) return;
    setMessages((m) => [...m, { role: "user", text: t }]);
    setText("");
    fetcher.submit({ intent: "message", session: sessionId, text: t }, { method: "post" });
  };

  return (
    <div className="mx-auto w-full max-w-5xl px-4 py-8 grid gap-6 lg:grid-cols-[1fr_320px]">
      <Card className="flex min-h-[560px] flex-col">
        <CardHeader className="flex-row items-center justify-between space-y-0">
          <div>
            <CardTitle className="text-lg">
              {kind === "recovery" ? "Let's fix your payment" : "Before you go"}
            </CardTitle>
            <p className="text-sm text-muted-foreground">
              {agent
                ? "A quick word with our assistant. Or skip it."
                : "Assistant unavailable — you can still cancel below."}
            </p>
          </div>
          <Button asChild variant="ghost" size="sm">
            <Link to="/home">
              <ArrowLeft /> Back
            </Link>
          </Button>
        </CardHeader>
        <CardContent className="flex flex-1 flex-col gap-4">
          <div
            className="flex-1 space-y-3 overflow-y-auto rounded-md border border-border bg-muted/30 p-4"
            aria-live="polite"
          >
            {messages.map((m, i) => (
              <div
                key={i}
                className={`flex ${m.role === "user" ? "justify-end" : "justify-start"}`}
              >
                <div
                  className={`max-w-[80%] rounded-2xl px-4 py-2 text-sm leading-relaxed ${
                    m.role === "user"
                      ? "bg-primary text-primary-foreground"
                      : "bg-background border border-border"
                  }`}
                >
                  {m.text}
                </div>
              </div>
            ))}
            {busy && (
              <div className="flex justify-start">
                <div className="rounded-2xl border border-border bg-background px-4 py-2 text-sm text-muted-foreground">
                  …
                </div>
              </div>
            )}
            <div ref={bottom} />
          </div>

          {done ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border p-3 text-sm">
              <span>
                {executed === "cancel"
                  ? "Your subscription is cancelled."
                  : "All set — your subscription is updated."}
              </span>
              <Button asChild size="sm">
                <Link to="/home">Back to my subscription</Link>
              </Button>
            </div>
          ) : (
            <div className="space-y-3">
              {agent && (
                <form
                  className="flex gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    send();
                  }}
                >
                  <input
                    className="flex-1 rounded-md border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                    placeholder="Type a reply…"
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    disabled={busy}
                    aria-label="Your message"
                  />
                  <Button type="submit" disabled={busy || !text.trim()}>
                    <Send /> Send
                  </Button>
                </form>
              )}
              {/* Always visible, one step, no model. */}
              <fetcher.Form
                method="post"
                className="flex items-center justify-between gap-3 text-sm text-muted-foreground"
              >
                <input type="hidden" name="intent" value="cancel_now" />
                <input type="hidden" name="session" value={sessionId} />
                <span>Don&apos;t want to chat?</span>
                <Button type="submit" variant="outline" size="sm" disabled={busy}>
                  Just cancel now
                </Button>
              </fetcher.Form>
            </div>
          )}
        </CardContent>
      </Card>

      <aside className="space-y-4">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-base">
              <ShieldCheck className="size-4" /> How this works
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3 text-sm text-muted-foreground">
            <p>
              A fixed policy decides what we can offer you based on your billing history. The
              assistant can only pick from this list and can&apos;t change the terms.
            </p>
            <div>
              <p className="mb-1 font-medium text-foreground">Available to you</p>
              <ul className="space-y-1">
                {policy.allowed.map((r) => (
                  <li key={r.id} className="flex items-center gap-2">
                    <span className="size-1.5 rounded-full bg-emerald-500" /> {r.label}
                  </li>
                ))}
              </ul>
            </div>
            {policy.blocked.length > 0 && (
              <details>
                <summary className="cursor-pointer font-medium text-foreground">
                  Not available ({policy.blocked.length})
                </summary>
                <ul className="mt-1 space-y-1">
                  {policy.blocked.map((b) => (
                    <li key={b.id}>
                      <span className="font-mono text-xs">{b.id}</span>: {b.rule}
                    </li>
                  ))}
                </ul>
              </details>
            )}
            {!policy.offerEligible && (
              <p className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-amber-800 dark:text-amber-200">
                No retention offer this time: {policy.blockers.join("; ")}.
              </p>
            )}
          </CardContent>
        </Card>
      </aside>
    </div>
  );
}
