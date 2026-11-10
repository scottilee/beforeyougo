// The merchant edits the retention policy here: every number the engine uses,
// grouped, with the default shown beside each field. Saving stores only the
// values that differ from the defaults; the next cancel attempt uses them.
// Sessions already decided keep the rules they were decided with.
import { data, redirect, type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";
import { Form, Link, useLoaderData, useNavigation } from "react-router";
import { ArrowLeft, RotateCcw } from "lucide-react";

import { Button } from "~/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card";
import { requireMerchant } from "~/auth/auth";
import {
  DEFAULT_RULES,
  RULE_FIELDS,
  mergeRules,
  ruleValue,
  type Rules,
} from "~/lib/retention/policy";
import {
  getOverrides,
  resetOverrides,
  saveOverrides,
} from "~/lib/retention/policy-settings.server";
import { MERCHANT } from "~/lib/retention/plans";

export async function loader({ request }: LoaderFunctionArgs) {
  await requireMerchant(request);
  const overrides = await getOverrides();
  const rules = mergeRules(overrides);
  const defaults = mergeRules(null);
  const groups = [...new Set(RULE_FIELDS.map((f) => f.group))].map((group) => ({
    group,
    fields: RULE_FIELDS.filter((f) => f.group === group).map((f) => ({
      ...f,
      value: ruleValue(rules, f.path),
      defaultValue: ruleValue(defaults, f.path),
      overridden: f.path in overrides,
    })),
  }));
  return data({ groups, overridden: Object.keys(overrides).length });
}

export async function action({ request }: ActionFunctionArgs) {
  await requireMerchant(request);
  const form = await request.formData();
  if (form.get("intent") === "reset") {
    await resetOverrides();
  } else {
    const values: Record<string, string> = {};
    for (const f of RULE_FIELDS) values[f.path] = String(form.get(f.path) ?? "");
    await saveOverrides(values);
  }
  return redirect("/merchant/policy?saved=1");
}

export default function MerchantPolicy() {
  const { groups, overridden } = useLoaderData<typeof loader>();
  const nav = useNavigation();
  const busy = nav.state !== "idle";
  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-8 space-y-6 sm:px-10">
      <Button asChild variant="ghost" size="sm">
        <Link to="/merchant">
          <ArrowLeft /> Dashboard
        </Link>
      </Button>
      <div>
        <p className="text-[13px] font-medium uppercase tracking-[0.14em] text-brand">
          {MERCHANT.name}
        </p>
        <h1 className="text-[44px] font-light leading-none">Retention policy</h1>
        <p className="mt-2 max-w-2xl text-sm text-muted-foreground">
          These numbers are the whole policy. The assistant never sees or changes them; it only
          picks from the remedies they allow. Edits apply to the next cancel attempt; past sessions
          keep the rules they were decided with.{" "}
          {overridden > 0
            ? `${overridden} value${overridden === 1 ? "" : "s"} differ from the defaults.`
            : "Everything is at its default."}
        </p>
      </div>

      <Form method="post" className="space-y-6">
        {groups.map((g) => (
          <Card key={g.group}>
            <CardHeader>
              <CardTitle className="text-lg">{g.group}</CardTitle>
              {g.group === "Guardrails" && (
                <CardDescription>
                  Enforced in code, not in the prompt: one offer per cool-down, and no offers for
                  repeat start-and-abandon.
                </CardDescription>
              )}
            </CardHeader>
            <CardContent className="grid gap-4 sm:grid-cols-2">
              {g.fields.map((f) => (
                <label key={f.path} className="flex flex-col gap-1 text-sm">
                  <span className="font-medium">{f.label}</span>
                  <input
                    name={f.path}
                    type="number"
                    defaultValue={f.value}
                    min={f.min}
                    max={f.max}
                    step={f.step ?? 1}
                    className={`h-11 rounded-xl border bg-card px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring ${
                      f.overridden ? "border-brand" : "border-input"
                    }`}
                  />
                  <span className="text-xs text-muted-foreground">
                    default {f.defaultValue}
                    {f.overridden && " · overridden"}
                  </span>
                </label>
              ))}
            </CardContent>
          </Card>
        ))}
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" name="intent" value="save" variant="brand" disabled={busy}>
            Save policy
          </Button>
          <Button type="submit" name="intent" value="reset" variant="outline-soft" disabled={busy}>
            <RotateCcw /> Reset to defaults
          </Button>
        </div>
      </Form>
    </div>
  );
}

/** Short summary for the dashboard card. */
export function policySummary(rules: Rules = DEFAULT_RULES): string[] {
  return [
    `One retention offer per ${rules.offers.cooldownDays} days`,
    `No offers after ${rules.offers.abandonLimit} abandoned attempts in ${rules.offers.abandonWindowDays} days`,
    `Discount ${Math.round(rules.discount.shortPct * 100)}% (${Math.round(rules.discount.longPct * 100)}% after ${rules.discount.longTenureDays} days) for ${rules.discount.cycles} cycles`,
    `Pause ${rules.pause.shortCycles} cycle (${rules.pause.longCycles} after ${rules.pause.longTenureDays} days)`,
    `Full refund within ${rules.refund.fullWindowDays} days, ${Math.round(rules.refund.partialRatio * 100)}% after; none past ${rules.refund.maxAgeDays} days or within ${rules.refund.cooldownDays} days of another`,
    `Revenue horizon ${rules.horizonCycles} cycles`,
  ];
}
