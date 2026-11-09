import type { Route } from "./+types/robots[.]txt";

// Served at /robots.txt. Public landing ("/") is crawlable; everything behind
// auth is disallowed. TODO: per app, add a `Disallow:` line for each auth-gated
// path and keep it in sync with the auth guards in your loaders.
export function loader({ request }: Route.LoaderArgs) {
  const origin = new URL(request.url).origin;
  const body = [
    "User-agent: *",
    "Allow: /$",
    "Disallow: /home",
    "Disallow: /profile",
    "Disallow: /login",
    "Disallow: /signup",
    "Disallow: /forgot-password",
    "Disallow: /reset-password",
    `Host: ${origin}`,
    `Sitemap: ${origin}/sitemap.xml`,
    "",
  ].join("\n");
  return new Response(body, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "public, max-age=86400",
    },
  });
}
