// Renders one demo-outbox email as the HTML document the subscriber would have
// received. Merchant only.
import type { LoaderFunctionArgs } from "react-router";

import { requireMerchant } from "~/auth/auth";
import { getSentEmail } from "~/lib/retention/queries.server";

export async function loader({ request, params }: LoaderFunctionArgs) {
  await requireMerchant(request);
  const mail = await getSentEmail(String(params.id));
  if (!mail) throw new Response("Not found", { status: 404 });
  const body =
    mail.html ??
    `<pre style="font: 15px/1.5 system-ui; padding: 24px; white-space: pre-wrap">${escape(mail.text)}</pre>`;
  return new Response(body, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store" },
  });
}

function escape(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
}
