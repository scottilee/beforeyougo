// The cancel chat, drawn as the design's dialog: the account page dimmed behind,
// a 560px card with the kettle mark, chat bubbles, a "Done" card once PayPal has
// confirmed the change, and "Just cancel" always within reach. Opening the route
// creates a retention session with a frozen policy snapshot; leaving without
// finishing marks it abandoned (which the guardrails count).
import { useEffect, useRef, useState } from "react";
import { data, redirect, type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";
import { Link, useFetcher, useLoaderData, useNavigate } from "react-router";
import { Check, Send, X } from "lucide-react";

import { Button } from "~/components/ui/button";
import { KettleIcon } from "~/components/BrandMark";
import { requireProfile } from "~/auth/auth";
import { agentConfigured, runAgentTurn, visibleTranscript } from "~/lib/retention/agent.server";
import { MERCHANT, PLANS } from "~/lib/retention/plans";
import { money, type PolicyDecision } from "~/lib/retention/policy";
import { scheduleWinback } from "~/lib/retention/winback.server";
import {
  abandonOpenSessions,
  createSession,
  getOpenSession,
  getSession,
} from "~/lib/retention/queries.server";
import {
  executeRemedy,
  loadSubscriberState,
  snapshot,
  type Outcome,
} from "~/lib/retention/subscriber.server";
import { recordDomainAction } from "~/lib/metrics.server";
import { fmtDate } from "~/routes/home";

/** An open cancel chat can be resumed for this long after it started. */
const RESUME_WINDOW_MS = 30 * 60 * 1000;

/** Hide the shared nav + footer: this route is a full-screen dialog surface. */
export const handle = { chrome: false };

export async function loader({ request }: LoaderFunctionArgs) {
  const { userId, name } = await requireProfile(request);
  const state = await loadSubscriberState(userId);
  if (!state) return redirect("/pricing");

  const url = new URL(request.url);
  const requested = url.searchParams.get("session");
  // A recovery session (from the failed-payment webhook) is resumed by id. A
  // cancel attempt resumes the user's open session if it is recent (a reload
  // mid-chat must not cost them their offer); an open session older than
  // RESUME_WINDOW_MS counts as abandoned and a fresh one starts.
  let session = requested
    ? await getSession(requested, userId)
    : await getOpenSession(userId, "cancel");
  if (session && session.status !== "open") session = null;
  if (
    session &&
    !requested &&
    Date.now() - new Date(session.started_at).getTime() > RESUME_WINDOW_MS
  )
    session = null;
  let opening: string[] = [];
  let live = state;
  if (!session) {
    if (state.paypal.status !== "ACTIVE" && state.paypal.status !== "SUSPENDED")
      return redirect("/home");
    const stale = await abandonOpenSessions(userId);
    // Re-read the policy AFTER marking stale sessions abandoned so the
    // start-and-abandon counter reflects this very behaviour.
    if (stale > 0) live = (await loadSubscriberState(userId))!;
    session = await createSession({
      userId,
      subscriptionId: live.row.id,
      kind: "cancel",
      policy: live.decision,
      paypalBefore: snapshot(live.paypal, live.price),
    });
    recordDomainAction("retention_start", "success");
  }
  if (session.transcript.length === 0 && agentConfigured()) {
    const turn = await runAgentTurn({
      session,
      state: live,
      userText: null,
      firstName: name.split(" ")[0],
    });
    opening = turn.texts;
    session.transcript = turn.transcript;
  }

  return data({
    sessionId: session.id,
    kind: session.kind,
    agent: agentConfigured(),
    firstName: name.split(" ")[0],
    messages: opening.length
      ? opening.map((t) => ({ role: "assistant" as const, text: t }))
      : visibleTranscript(session.transcript),
    policy: publicPolicy(session.policy),
    done: session.status !== "open",
    account: {
      planName: PLANS[live.input.planKey].name,
      price: live.price,
      nextBilling: live.paypal.billing_info?.next_billing_time ?? null,
      lastPayment: live.paypal.billing_info?.last_payment ?? null,
    },
  });
}

/**
 * What the subscriber may see of the policy: only whether an offer is possible
 * and, if not, why. The remedy list itself never reaches the browser — a
 * subscriber who can read "refund" before stating a reason has a reason to invent.
 */
function publicPolicy(d: PolicyDecision) {
  return {
    offerEligible: d.offerEligible,
    blockers: d.eligibilityBlockers,
  };
}

export async function action({ request }: ActionFunctionArgs) {
  const { userId, name } = await requireProfile(request);
  const form = await request.formData();
  const sessionId = String(form.get("session") ?? "");
  const intent = String(form.get("intent") ?? "message");
  const session = await getSession(sessionId, userId);
  if (!session) return data({ error: "This conversation has ended." }, { status: 400 });

  // Opt-in to the win-back reminder, after the exit has already executed.
  if (intent === "reminder") {
    const row = await scheduleWinback(session);
    if (!row) return data({ error: "No reminder is available for this session." }, { status: 400 });
    return data({
      texts: [] as string[],
      done: true,
      outcome: null,
      error: null,
      reminder: { dueAt: row.due_at, kind: row.kind },
    });
  }

  if (session.status !== "open")
    return data({ error: "This conversation has ended." }, { status: 400 });
  const state = await loadSubscriberState(userId);
  if (!state) return redirect("/pricing");

  if (intent === "cancel_now") {
    const result = await executeRemedy(session, state.row, "cancel");
    return data({ texts: [] as string[], done: true, outcome: result.outcome, error: null });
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
  const turn = await runAgentTurn({
    session,
    state,
    userText: text,
    firstName: name.split(" ")[0],
  });
  return data({
    texts: turn.texts,
    done: turn.done,
    outcome: turn.executed?.outcome ?? null,
    error: null,
  });
}

type Msg = { role: "user" | "assistant"; text: string };
type Reply = { texts?: string[]; done?: boolean; outcome?: Outcome | null; error?: string | null };

export default function Cancel() {
  const {
    sessionId,
    kind,
    agent,
    firstName,
    messages: initial,
    policy,
    done: initiallyDone,
    account,
  } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const [messages, setMessages] = useState<Msg[]>(initial);
  // The assistant bubble currently being streamed (null when idle).
  const [streaming, setStreaming] = useState<string | null>(null);
  const [done, setDone] = useState(initiallyDone);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [text, setText] = useState("");
  const bottom = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const inputRef = useRef<HTMLInputElement>(null);
  // The dialog is the whole page here, so moving focus to the reply box on open
  // is what a modal would do (no autoFocus attribute: lint flags it, and this
  // runs after mount instead of at parse time).
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Keyboard: Escape closes the dialog (back to the account page), like any modal.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") navigate("/home");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navigate]);
  const busy = fetcher.state !== "idle" || streaming !== null;

  const lastData = useRef<unknown>(null);
  useEffect(() => {
    if (fetcher.state !== "idle" || !fetcher.data || fetcher.data === lastData.current) return;
    lastData.current = fetcher.data;
    const d = fetcher.data as Reply;
    if (d.texts?.length)
      setMessages((m) => [...m, ...d.texts!.map((t) => ({ role: "assistant" as const, text: t }))]);
    if (d.error) setMessages((m) => [...m, { role: "assistant", text: d.error! }]);
    if (d.outcome) setOutcome(d.outcome);
    if (d.done) setDone(true);
  }, [fetcher.state, fetcher.data]);

  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, busy, outcome, streaming]);

  const send = async () => {
    const t = text.trim();
    if (!t || busy || done) return;
    setMessages((m) => [...m, { role: "user", text: t }]);
    setText("");
    // Stream the reply word by word; fall back to the plain action if the stream
    // endpoint is unreachable.
    const body = new FormData();
    body.set("session", sessionId);
    body.set("text", t);
    setStreaming("");
    let current = "";
    const flush = () => {
      const done = current.trim();
      if (done) setMessages((m) => [...m, { role: "assistant", text: done }]);
      current = "";
      setStreaming("");
    };
    try {
      const res = await fetch("/cancel/stream", { method: "post", body });
      if (!res.ok || !res.body) throw new Error(`stream ${res.status}`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { value, done: eof } = await reader.read();
        if (eof) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const ev = JSON.parse(line) as {
            type: string;
            delta?: string;
            message?: string;
            done?: boolean;
            outcome?: Outcome | null;
          };
          if (ev.type === "text") {
            current += ev.delta ?? "";
            setStreaming(current);
          } else if (ev.type === "break") {
            flush();
          } else if (ev.type === "final") {
            flush();
            if (ev.outcome) setOutcome(ev.outcome);
            if (ev.done) setDone(true);
          } else if (ev.type === "error") {
            flush();
            setMessages((m) => [
              ...m,
              { role: "assistant", text: ev.message ?? "Something went wrong." },
            ]);
          }
        }
      }
      flush();
    } catch {
      // Non-streaming fallback through the route action.
      fetcher.submit({ intent: "message", session: sessionId, text: t }, { method: "post" });
    } finally {
      setStreaming(null);
    }
  };

  const price = `$${account.price.toFixed(account.price % 1 ? 2 : 0)}`;

  return (
    <div className="relative min-h-screen bg-background">
      {/* The account page, dimmed behind the dialog (decorative). */}
      <div
        aria-hidden="true"
        className="mx-auto flex w-full max-w-[1040px] flex-col gap-7 px-8 py-7"
      >
        <div className="flex items-center justify-between text-[22px] font-semibold">
          <span className="flex items-center gap-2.5">
            <KettleIcon className="size-6" /> {MERCHANT.name}
          </span>
          <span className="text-[15px] font-normal">{firstName}</span>
        </div>
        <h1 className="text-[44px] font-light leading-none">Account</h1>
        <div className="grid gap-4 md:grid-cols-3">
          <Ghost label="Plan" value={`${account.planName} · ${price}/mo`} />
          <Ghost label="Next charge" value={fmtDate(account.nextBilling)} />
          <Ghost
            label="Last charge"
            value={
              account.lastPayment
                ? `$${Number(account.lastPayment.amount.value).toFixed(2)} · ${fmtDate(account.lastPayment.time)}`
                : "—"
            }
          />
        </div>
        <div className="flex items-center justify-between rounded-[18px] bg-card p-6">
          <span>Billing through PayPal</span>
          <span className="rounded-xl border-[1.5px] border-destructive px-5 py-3 text-destructive">
            Cancel subscription
          </span>
        </div>
      </div>

      {/* Scrim + dialog */}
      <div className="absolute inset-0 flex items-start justify-center bg-[#12264A]/55 px-4 py-8 sm:py-16">
        <div
          role="dialog"
          aria-labelledby="cancel-title"
          className="flex w-full max-w-[560px] flex-col overflow-hidden rounded-3xl bg-card text-card-foreground shadow-[var(--shadow-dialog)]"
        >
          <div className="flex items-center justify-between gap-3 border-b border-[#E1E7EF] px-6 py-5 dark:border-border">
            <div className="flex items-center gap-3">
              <span className="inline-flex size-10 items-center justify-center rounded-xl bg-primary text-primary-foreground">
                <KettleIcon className="size-[22px]" />
              </span>
              <div className="flex flex-col">
                <strong id="cancel-title" className="text-lg font-medium">
                  {kind === "recovery" ? "Fix your payment" : `Cancel ${account.planName}`}
                </strong>
                <span className="text-[13px] text-muted-foreground">Chat with {MERCHANT.name}</span>
              </div>
            </div>
            <Button asChild variant="outline-soft" size="icon" aria-label="Close">
              <Link to="/home">
                <X className="size-4" />
              </Link>
            </Button>
          </div>

          <div
            className="flex max-h-[60vh] flex-col gap-3.5 overflow-y-auto bg-muted px-6 py-5 text-[15px] leading-relaxed"
            aria-live="polite"
          >
            {!agent && (
              <Bubble from="assistant">
                The assistant is offline right now. You can still cancel in one step below.
              </Bubble>
            )}
            {messages.map((m, i) => (
              <Bubble key={i} from={m.role}>
                {m.text}
              </Bubble>
            ))}
            {streaming !== null && <Bubble from="assistant">{streaming || "…"}</Bubble>}
            {streaming === null && fetcher.state !== "idle" && <Bubble from="assistant">…</Bubble>}
            {outcome && <DoneCard outcome={outcome} sessionId={sessionId} />}
            <div ref={bottom} />
          </div>

          {!done && agent && (
            <form
              className="flex gap-2 border-t border-[#E1E7EF] px-6 py-4 dark:border-border"
              onSubmit={(e) => {
                e.preventDefault();
                send();
              }}
            >
              <input
                className="h-11 flex-1 rounded-xl border border-input bg-card px-4 text-[15px] focus:outline-none focus:ring-2 focus:ring-ring"
                placeholder="Type a reply…"
                ref={inputRef}
                value={text}
                onChange={(e) => setText(e.target.value)}
                disabled={busy}
                aria-label="Your message"
              />
              <Button type="submit" disabled={busy || !text.trim()} aria-label="Send">
                <Send />
              </Button>
            </form>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#E1E7EF] px-6 py-4 dark:border-border">
            {done ? (
              <>
                <span className="text-sm text-muted-foreground">
                  {outcome && /cancel$/.test(outcome.remedyId)
                    ? "Your subscription is cancelled."
                    : "A confirmation is on its way to your email."}
                </span>
                <Button asChild>
                  <Link to="/home">Close</Link>
                </Button>
              </>
            ) : (
              <>
                {/* No remedy list here: naming a refund before the reason is given invites
                    gaming. The full policy snapshot lives on the merchant's session page. */}
                <details className="text-sm text-muted-foreground">
                  <summary className="cursor-pointer">How this works</summary>
                  <div className="mt-2 space-y-1.5">
                    <p>
                      A fixed policy, based on your billing history, decides what can be offered.
                      The assistant picks from it and can&apos;t change the terms. You can cancel at
                      any point.
                    </p>
                    {!policy.offerEligible && (
                      <p>No retention offer this time: {policy.blockers.join("; ")}.</p>
                    )}
                  </div>
                </details>
                {/* Always visible, one step, no model. */}
                <fetcher.Form method="post">
                  <input type="hidden" name="intent" value="cancel_now" />
                  <input type="hidden" name="session" value={sessionId} />
                  <Button type="submit" variant="outline-destructive" disabled={busy}>
                    Just cancel
                  </Button>
                </fetcher.Form>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function Ghost({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-1.5 rounded-[18px] bg-card p-6">
      <span className="text-[13px] text-muted-foreground">{label}</span>
      <strong className="text-[22px] font-medium">{value}</strong>
    </div>
  );
}

function Bubble({ from, children }: { from: "user" | "assistant"; children: React.ReactNode }) {
  return from === "user" ? (
    <div className="max-w-[85%] self-end rounded-[18px_18px_6px_18px] bg-primary px-4 py-3 text-primary-foreground">
      {children}
    </div>
  ) : (
    <div className="max-w-[90%] rounded-[18px_18px_18px_6px] border border-[#E1E7EF] bg-card px-4 py-3 dark:border-border">
      {children}
    </div>
  );
}

/** The "Done. Here's where things stand." card, from PayPal's post-change state. */
/**
 * After an exit: one opt-in for the policy's win-back reminder. Posts the
 * `reminder` intent; the server fixes the date and offer, the subscriber only
 * says yes. Declining is doing nothing.
 */
function WinbackOptIn({ sessionId, prompt }: { sessionId: string; prompt: string }) {
  const fetcher = useFetcher<{ reminder?: { dueAt: string } }>();
  const scheduled = fetcher.data?.reminder;
  return (
    <div className="border-t border-dashed border-border pt-3 text-[15px]">
      {scheduled ? (
        <p className="text-muted-foreground">
          Noted. One email on {fmtDate(scheduled.dueAt)}, and nothing else.
        </p>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span>{prompt}</span>
          <fetcher.Form method="post">
            <input type="hidden" name="intent" value="reminder" />
            <input type="hidden" name="session" value={sessionId} />
            <Button type="submit" variant="outline" size="sm" disabled={fetcher.state !== "idle"}>
              Yes, remind me
            </Button>
          </fetcher.Form>
        </div>
      )}
    </div>
  );
}

function DoneCard({ outcome, sessionId }: { outcome: Outcome; sessionId: string }) {
  const rows: [string, string][] = [];
  if (outcome.refund)
    rows.push([
      "Refund",
      `${money(outcome.refund.amount, outcome.currency)} to your PayPal · 3–5 days`,
    ]);
  rows.push(["Subscription", humanStatus(outcome)]);
  rows.push([
    "Next charge",
    outcome.status === "ACTIVE" && outcome.nextBilling
      ? `${money(outcome.price, outcome.currency)} on ${fmtDate(outcome.nextBilling)}`
      : outcome.status === "SUSPENDED" && outcome.pauseUntil
        ? `Resumes ${fmtDate(outcome.pauseUntil)}`
        : "None",
  ]);
  return (
    <div className="flex flex-col gap-3.5 rounded-[18px] border-[1.5px] border-brand bg-card p-5">
      <div className="flex items-center gap-2.5 text-[17px] font-medium">
        <span className="inline-flex size-7 items-center justify-center rounded-full bg-brand text-brand-foreground">
          <Check className="size-3.5" strokeWidth={2.6} />
        </span>
        Done. Here&apos;s where things stand.
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-5 gap-y-2.5 text-[15px]">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-muted-foreground">{k}</dt>
            <dd className="font-medium">{v}</dd>
          </div>
        ))}
      </dl>
      <div className="border-t border-dashed border-border pt-2.5 font-mono text-xs text-muted-foreground">
        {outcome.refund ? `PayPal refund ${outcome.refund.id} · ` : ""}subscription{" "}
        {outcome.paypalId} → {outcome.status}
      </div>
      {outcome.winback && <WinbackOptIn sessionId={sessionId} prompt={outcome.winback.prompt} />}
    </div>
  );
}

function humanStatus(o: Outcome): string {
  switch (o.remedyId) {
    case "cancel":
      return `Cancelled ${fmtDate(new Date())}`;
    case "pause_1":
    case "pause_2":
      return `Paused · resumes ${fmtDate(o.pauseUntil)}`;
    case "resume":
      return `Active again · ${money(o.price, o.currency)} per cycle`;
    case "downgrade_basic":
      return `${PLANS.basic.name} · ${money(o.price, o.currency)} per cycle`;
    case "discount_20":
    case "discount_30":
      return `Same plan · now ${money(o.price, o.currency)} per cycle`;
    default:
      return `${o.remedyLabel} · ${o.status}`;
  }
}
