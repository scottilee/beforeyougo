import type { Route } from "./+types/[.]well-known.security[.]txt";

// RFC 9116 security.txt, served at /.well-known/security.txt.

// RFC 9116 wants Expires to say when THIS file should be re-checked; computing
// "a year from now" on every request made it a moving target that never expired.
// A fixed date: review the contact details and bump it before it passes.
export const SECURITY_TXT_EXPIRES = "2027-10-01T00:00:00.000Z";
export function loader({ request }: Route.LoaderArgs) {
  const url = new URL(request.url);

  const body = [
    // TODO: per app, hardcode your real security mailbox, e.g.
    // "Contact: mailto:security@yourapp.com". The dynamic host fallback below
    // works out of the box but only resolves if security@<host> is deliverable.
    `Contact: mailto:security@${url.hostname}`,
    `Expires: ${SECURITY_TXT_EXPIRES}`,
    "Preferred-Languages: en",
    `Canonical: ${url.origin}/.well-known/security.txt`,
    "",
  ].join("\n");

  return new Response(body, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "public, max-age=86400",
    },
  });
}
