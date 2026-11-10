// One plan, as a card, with a real subscribe form (handled by /pricing's action).
// Used on the landing page's plan band and on the checkout page.
import { Form, Link } from "react-router";

import { Button } from "~/components/ui/button";
import type { Plan } from "~/lib/retention/plans";

export function PlanCard({
  plan,
  featured = false,
  cta = "Subscribe with PayPal",
  disabled = false,
  manageHref,
}: {
  plan: Plan;
  featured?: boolean;
  cta?: string;
  disabled?: boolean;
  /** When set, the card links here instead of subscribing (already subscribed). */
  manageHref?: string;
}) {
  return (
    <div
      className={`flex flex-col gap-4 rounded-[20px] border bg-card p-8 ${featured ? "border-2 border-brand" : "border-border"}`}
    >
      <span className={`text-sm ${featured ? "font-medium text-brand" : "text-muted-foreground"}`}>
        {plan.tier}
      </span>
      <h3 className="text-[26px] font-medium">{plan.name}</h3>
      <div className="text-5xl font-light">
        ${plan.price}
        <span className="text-[17px] text-muted-foreground">/month</span>
      </div>
      <p className="leading-relaxed text-ink-soft">{plan.blurb}</p>
      {manageHref ? (
        <Button asChild variant="outline" className="mt-auto w-full">
          <Link to={manageHref}>Manage my subscription</Link>
        </Button>
      ) : (
        <Form method="post" action="/pricing" className="mt-auto">
          <input type="hidden" name="plan" value={plan.key} />
          <Button
            type="submit"
            variant={featured ? "brand" : "outline"}
            className="w-full"
            disabled={disabled}
          >
            {cta}
          </Button>
        </Form>
      )}
    </div>
  );
}
