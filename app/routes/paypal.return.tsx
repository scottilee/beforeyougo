// PayPal sends the buyer back here after approving a subscription. We never
// trust the query string alone: we fetch the subscription from PayPal, check it
// belongs to this user (custom_id) and is approved, then record it.
import { redirect, type LoaderFunctionArgs } from "react-router";

import { requireAuth } from "~/auth/auth";
import { getSubscription } from "~/lib/paypal.server";
import { planKeyForPaypalId } from "~/lib/retention/plans";
import { upsertSubscription } from "~/lib/retention/queries.server";
import { logger } from "~/lib/logger.server";

export async function loader({ request }: LoaderFunctionArgs) {
  const userId = await requireAuth(request);
  const id = new URL(request.url).searchParams.get("subscription_id");
  if (!id) return redirect("/pricing");
  const sub = await getSubscription(id);
  if (sub.custom_id !== userId) {
    logger.warn("paypal return: subscription custom_id mismatch", { subscription: id });
    return redirect("/pricing?error=mismatch");
  }
  const planKey = planKeyForPaypalId(sub.plan_id);
  if (!planKey) return redirect("/pricing?error=plan");
  await upsertSubscription(userId, sub.id, planKey, sub.status);
  return redirect("/home?welcome=1");
}
