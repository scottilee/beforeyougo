// PayPal sends the buyer back here after approving a subscription. We never
// trust the query string alone: we fetch the subscription from PayPal, check it
// belongs to this user (custom_id) and is approved, then record it.
import { redirect, type LoaderFunctionArgs } from "react-router";

import { requireAuth } from "~/auth/auth";
import { getSubscription } from "~/lib/paypal.server";
import { planKeyForPaypalId } from "~/lib/retention/plans";
import { upsertSubscription } from "~/lib/retention/queries.server";
import { logger } from "~/lib/logger.server";
import { claimableWinback, redeemWinback } from "~/lib/retention/winback.server";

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

  // A win-back rejoin: apply the reminder's fixed offer to this new subscription
  // (a real PayPal price override), then clear the cookie.
  const cookie = request.headers.get("cookie") ?? "";
  const offerId = /(?:^|;\s*)winback_offer=([0-9a-f-]{36})/.exec(cookie)?.[1] ?? null;
  const reminder = await claimableWinback(offerId, userId);
  let applied: { newPrice: number; cycles: number } | null = null;
  if (reminder && (sub.status === "ACTIVE" || sub.status === "APPROVED")) {
    applied = await redeemWinback(reminder, sub, planKey).catch((e) => {
      logger.error("win-back redemption failed", { reminder: reminder.id, error: e });
      return null;
    });
  }
  return redirect(applied ? "/home?welcome=1&offer=1" : "/home?welcome=1", {
    headers: offerId
      ? { "Set-Cookie": "winback_offer=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0" }
      : undefined,
  });
}
