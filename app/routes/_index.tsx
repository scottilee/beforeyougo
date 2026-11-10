import type { MetaFunction, LoaderFunctionArgs } from "react-router";
import { Link } from "react-router";
import { ArrowRight, ShieldCheck, Sparkles, Wallet } from "lucide-react";

import { Button } from "~/components/ui/button";
import { redirectIfLoggedIn } from "~/auth/auth";
import { MERCHANT } from "~/lib/retention/plans";
import { siteConfig } from "~/lib/site-config";

export const meta: MetaFunction = () => {
  return [
    { title: `${siteConfig.name} — a fair exit for subscribers` },
    {
      name: "description",
      content:
        "An AI agent that asks why a subscriber is leaving, fixes the reason on PayPal when it can, and never blocks the door.",
    },
  ];
};

export async function loader({ request }: LoaderFunctionArgs) {
  await redirectIfLoggedIn(request);
  return null;
}

const points = [
  {
    icon: Sparkles,
    title: "Fixes the reason, not the price",
    text: "Too expensive, not using it, something broke — each gets a different remedy: pause, discount, downgrade or refund, executed on PayPal.",
  },
  {
    icon: ShieldCheck,
    title: "Can't be gamed",
    text: "A deterministic policy computes what can be offered from real billing history. One offer a year. Repeat start-and-abandon gets nothing.",
  },
  {
    icon: Wallet,
    title: "Shows the money",
    text: "Every session lands on the merchant dashboard with the reason, the remedy and the net revenue saved.",
  },
];

export default function Index() {
  return (
    <div className="mx-auto w-full max-w-5xl px-6 py-16">
      <div className="text-center">
        <p className="text-sm font-semibold uppercase tracking-widest text-primary">
          {siteConfig.name}
        </p>
        <h1 className="mt-3 text-5xl font-extrabold leading-tight tracking-tight sm:text-6xl">
          Before you go,
          <br />
          let&apos;s fix what&apos;s wrong.
        </h1>
        <p className="mx-auto mt-5 max-w-2xl text-xl text-muted-foreground">
          A retention agent for PayPal subscriptions. It asks why, offers one fair remedy, and
          executes it — or cancels in one step. Demoed on{" "}
          <span className="font-medium text-foreground">{MERCHANT.name}</span>.
        </p>
        <div className="mt-8 flex flex-wrap justify-center gap-3">
          <Button asChild size="lg">
            <Link to="/pricing">
              Try the demo store <ArrowRight />
            </Link>
          </Button>
          <Button asChild size="lg" variant="outline">
            <Link to="/login">Sign in</Link>
          </Button>
        </div>
      </div>
      <div className="mt-20 grid gap-8 sm:grid-cols-3">
        {points.map((p) => (
          <div key={p.title}>
            <span className="grid size-10 place-items-center rounded-lg bg-accent text-primary">
              <p.icon className="size-5" />
            </span>
            <h2 className="mt-4 text-lg font-bold">{p.title}</h2>
            <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{p.text}</p>
          </div>
        ))}
      </div>
    </div>
  );
}
