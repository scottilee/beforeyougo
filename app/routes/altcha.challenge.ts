// Resource route: GET /altcha/challenge — issues a fresh ALTCHA challenge for the
// signup/forgot widget to solve. The widget's `challenge` attribute points here.
// No default export (this route renders nothing; it only serves JSON).

import type { LoaderFunctionArgs } from "react-router";

import { issueChallenge } from "~/lib/altcha.server";
import { clientIp, consume } from "~/lib/rate-limit.server";
import { getLimit } from "~/lib/statsig.server";

export async function loader({ request }: LoaderFunctionArgs) {
  const rl = consume("altcha:challenge", clientIp(request), getLimit("altcha:challenge"));
  if (!rl.ok) {
    return new Response("Too many requests", { status: 429 });
  }

  const challenge = await issueChallenge();
  // no-store: every challenge must be fresh and single-use — never cache it.
  return Response.json(challenge, { headers: { "Cache-Control": "no-store" } });
}
