import type { Route } from "./+types/sitemap[.]xml";

// Served at /sitemap.xml. List ONLY publicly-crawlable paths (no auth guard).
// TODO: per app, extend PUBLIC_PATHS with your public static routes. For public
// dynamic routes (e.g. "/post/:slug") enumerate them from your data source here.
const PUBLIC_PATHS = ["/", "/pricing"];

export function loader({ request }: Route.LoaderArgs) {
  const origin = new URL(request.url).origin;
  const urls = PUBLIC_PATHS.map(
    (path) =>
      `  <url>\n    <loc>${origin}${path}</loc>\n    <changefreq>weekly</changefreq>\n  </url>`,
  ).join("\n");
  const body = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
  return new Response(body, {
    headers: {
      "content-type": "application/xml; charset=utf-8",
      "cache-control": "public, max-age=86400",
    },
  });
}
