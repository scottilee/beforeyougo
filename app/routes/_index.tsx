// Kettle & Crumb landing page (from the design mockup): hero, this month's roast,
// how it works, the two plans with real PayPal subscribe buttons, how cancelling
// works, and a closing call to action.
import type { MetaFunction, LoaderFunctionArgs } from "react-router";
import { Link } from "react-router";

import { Button } from "~/components/ui/button";
import { BeanIcon } from "~/components/BrandMark";
import { PlanCard } from "~/components/PlanCard";
import { redirectIfLoggedIn } from "~/auth/auth";
import { MERCHANT, PLANS } from "~/lib/retention/plans";

export const meta: MetaFunction = () => {
  return [
    { title: `${MERCHANT.name} — Coffee subscription` },
    { name: "description", content: MERCHANT.description },
  ];
};

export async function loader({ request }: LoaderFunctionArgs) {
  await redirectIfLoggedIn(request);
  return null;
}

const how = [
  { title: "Roasted to order", text: "Roasted Monday, shipped Tuesday, at your door by Thursday." },
  {
    title: "Whole bean or ground",
    text: "Tell us your brewer once and every bag arrives ready for it.",
  },
  {
    title: "Reminder emails before every charge",
    text: "Three days ahead, with the amount and a link to change it.",
  },
];

const steps = [
  { title: "Press Cancel", text: "A short chat opens. “Just cancel” sits right there in it." },
  { title: "Tell us why", text: "Bags piling up, too pricey, a bad bag. Whatever it is." },
  {
    title: "Get one fair option",
    text: `Pause, drop to ${PLANS.basic.name}, refund your last charge, or cancel now.`,
  },
  {
    title: "See it happen",
    text: "PayPal applies it right away and we show your new plan and next charge.",
  },
];

export default function Index() {
  return (
    <div>
      {/* Hero */}
      <section className="mx-auto flex w-full max-w-[1120px] flex-col items-center gap-7 px-6 pb-10 pt-12 text-center sm:px-8 sm:pt-16">
        <h1 className="max-w-[900px] text-balance text-[clamp(44px,6.5vw,84px)] font-light leading-[1.02] tracking-[-0.03em]">
          Fresh coffee every month. <span className="font-medium text-brand">Nothing</span> sneaky
          after.
        </h1>
        <p className="max-w-[620px] text-xl leading-relaxed text-ink-soft">
          {MERCHANT.description}
        </p>
        <div className="flex flex-wrap justify-center gap-3.5">
          <Button asChild size="lg" variant="brand">
            <Link to="/pricing">Subscribe with PayPal</Link>
          </Button>
          <Button
            asChild
            size="lg"
            variant="outline-soft"
            className="border-[#B8C4D4] bg-transparent dark:border-border"
          >
            <a href="#exit">How cancelling works</a>
          </Button>
        </div>
      </section>

      {/* This month's roast */}
      <section className="mx-auto w-full max-w-[1120px] px-6 pb-20 pt-6 sm:px-8">
        <div className="grid gap-6 rounded-[32px] bg-[#12264A] p-7 text-[#E4EBF5] sm:p-14 md:grid-cols-3">
          <div className="flex flex-col gap-3.5">
            <span className="text-[13px] uppercase tracking-[0.14em] text-[#9FB3D1]">
              {MERCHANT.roast.label}
            </span>
            <span className="text-3xl font-medium leading-tight">{MERCHANT.roast.name}</span>
            <span className="text-[#B9C7DD]">{MERCHANT.roast.notes}</span>
          </div>
          <div className="flex min-h-[180px] items-center justify-center">
            <div className="flex size-[168px] items-center justify-center rounded-full border-[1.5px] border-[#3D5A86]">
              <div className="flex size-[116px] items-center justify-center rounded-full bg-[#1E3A66] text-[#EEF2F6]">
                <BeanIcon />
              </div>
            </div>
          </div>
          <dl className="flex flex-col justify-center gap-2.5">
            {MERCHANT.roast.brews.map(([brew, ratio], i) => (
              <div
                key={brew}
                className={`flex justify-between py-2.5 ${i < MERCHANT.roast.brews.length - 1 ? "border-b border-[#2C4673]" : ""}`}
              >
                <dt>{brew}</dt>
                <dd className="text-[#9FB3D1]">{ratio}</dd>
              </div>
            ))}
          </dl>
        </div>
      </section>

      {/* How it works */}
      <section
        id="how"
        className="mx-auto grid w-full max-w-[1120px] gap-10 px-6 pb-20 sm:px-8 md:grid-cols-3"
      >
        {how.map((h) => (
          <div key={h.title} className="flex flex-col gap-2.5">
            <h3 className="text-[22px] font-medium">{h.title}</h3>
            <p className="leading-relaxed text-ink-soft">{h.text}</p>
          </div>
        ))}
      </section>

      {/* Plans */}
      <section id="plans" className="border-y border-border bg-card">
        <div className="mx-auto grid w-full max-w-[1120px] items-stretch gap-6 px-6 py-20 sm:px-8 md:grid-cols-3">
          <div className="flex flex-col justify-center gap-3.5">
            <h2 className="text-[44px] font-normal leading-[1.1] tracking-[-0.02em]">
              Two plans, both monthly
            </h2>
            <p className="text-[17px] leading-relaxed text-ink-soft">
              Free shipping on both. Downgrade, pause or leave from your account page.
            </p>
          </div>
          <PlanCard plan={PLANS.basic} />
          <PlanCard plan={PLANS.premium} featured />
        </div>
      </section>

      {/* Cancelling */}
      <section
        id="exit"
        className="mx-auto flex w-full max-w-[1120px] flex-col gap-10 px-6 py-24 sm:px-8"
      >
        <div className="flex max-w-[700px] flex-col gap-3.5">
          <p className="text-[13px] font-medium uppercase tracking-[0.14em] text-brand">
            Cancelling
          </p>
          <h2 className="text-[44px] font-normal leading-[1.1] tracking-[-0.02em]">
            We ask why once. Then we do what fits.
          </h2>
        </div>
        <ol className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {steps.map((s, i) => (
            <li key={s.title} className="flex flex-col gap-2.5 rounded-[18px] bg-card p-6">
              <span className="text-sm text-muted-foreground">Step {i + 1}</span>
              <strong className="text-xl font-medium">{s.title}</strong>
              <span className="leading-relaxed text-ink-soft">{s.text}</span>
            </li>
          ))}
        </ol>
      </section>

      {/* Closing CTA (sits directly above the global footer, same navy) */}
      <section className="bg-[#12264A] text-[#E4EBF5]">
        <div className="mx-auto flex w-full max-w-[1120px] flex-wrap items-center justify-between gap-6 px-6 py-16 sm:px-8">
          <h2 className="text-4xl font-light">Next roast ships Tuesday.</h2>
          <Button
            asChild
            size="lg"
            className="bg-background text-foreground hover:bg-background/90"
          >
            <Link to="/pricing">Subscribe with PayPal</Link>
          </Button>
        </div>
      </section>
    </div>
  );
}
