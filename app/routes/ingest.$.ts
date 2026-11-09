// PostHog reverse proxy. The browser talks to /ingest/* on our own domain and we
// forward to PostHog, so ad/tracking blockers (which block *.posthog.com by
// hostname) can't drop analytics. See PostHogProvider api_host: "/ingest".
//
// PostHog serves ingestion (events, flags, replay) from the regional INGEST host
// and the recorder/array static assets from a separate ASSETS host, so route
// /ingest/static/* to assets and everything else to ingest. Works in dev too:
// the Vite dev server runs this loader/action, so no CDN config is needed locally.
//
// Override the region via env if not on US cloud.

import type { LoaderFunctionArgs, ActionFunctionArgs } from "react-router";

const INGEST_HOST = process.env.POSTHOG_UPSTREAM_HOST ?? "https://us.i.posthog.com";

// Largest request body we will buffer for upstream. posthog-js sends events in
// small batches and splits session recordings into chunks well under 1 MiB, so
// anything near this is not analytics. The cap is enforced while READING, not
// from Content-Length: a chunked request carries no length header, and before
// this an unauthenticated POST could make us buffer an arbitrary body.
export const MAX_BODY_BYTES = 4 * 1024 * 1024;

/**
 * Buffer a request body up to `limit` bytes; null when the body is larger
 * (declared or actual), in which case the caller answers 413 without reading
 * the rest. Exported for tests.
 */
export async function readBodyCapped(
  request: Request,
  limit = MAX_BODY_BYTES,
): Promise<ArrayBuffer | null> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > limit) return null;
  const reader = request.body?.getReader();
  if (!reader) return new ArrayBuffer(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out.buffer;
}
const ASSETS_HOST = process.env.POSTHOG_ASSETS_HOST ?? "https://us-assets.i.posthog.com";

// Hop-by-hop headers (RFC 9110 §7.6.1) describe the single client<->us connection
// and must never be copied onto the us<->upstream one. Node's undici enforces this
// by throwing on four of them (transfer-encoding, keep-alive, upgrade, expect), so
// forwarding them didn't just violate the spec — it failed the whole request with
// "TypeError: fetch failed" / "InvalidArgumentError: invalid transfer-encoding
// header" and dropped the payload. A chunked POST (browser or upstream proxy sends
// `transfer-encoding: chunked` instead of content-length) hit this every time.
const HOP_BY_HOP = [
  "connection",
  "expect",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

// Deletes hop-by-hop headers in place, including any extra ones named by `Connection`
// (e.g. `Connection: keep-alive, X-Custom` also makes X-Custom connection-specific).
// Exported for tests: some suites run in happy-dom, whose `Request` constructor drops
// forbidden headers like `connection`, so this can only be tested via a plain Headers.
export function stripHopByHop(headers: Headers): void {
  for (const named of headers.get("connection")?.split(",") ?? []) {
    const name = named.trim();
    if (name) headers.delete(name);
  }
  for (const name of HOP_BY_HOP) headers.delete(name);
}

async function proxy(request: Request, splat: string): Promise<Response> {
  const isStatic = splat.startsWith("static/");
  const base = isStatic ? ASSETS_HOST : INGEST_HOST;
  const search = new URL(request.url).search;
  const target = `${base}/${splat}${search}`;

  // Forward the body for POSTs; rewrite Host so the upstream CDN routes correctly.
  const headers = new Headers(request.headers);
  headers.set("host", new URL(base).host);
  // Never forward the browser's credentials to the analytics vendor: /ingest is
  // same-origin, so the httpOnly Better Auth session cookie rides on every event
  // and would otherwise reach PostHog, where it can be logged and replayed.
  // PostHog authenticates by the project key in the body, not by cookies.
  headers.delete("cookie");
  headers.delete("authorization");
  headers.delete("accept-encoding"); // let fetch negotiate; avoids double-encoding
  stripHopByHop(headers);
  // Buffer the body instead of streaming it: streaming request.body with
  // duplex:"half" through this Node/undici server sent an empty/truncated body
  // upstream, so PostHog returned 200 but ingested nothing (every POST — /e/
  // events, /s/ recordings — was silently dropped). Buffering forwards the
  // full payload and lets fetch recompute Content-Length.
  headers.delete("content-length");

  let body: ArrayBuffer | undefined;
  if (request.method !== "GET" && request.method !== "HEAD") {
    const read = await readBodyCapped(request);
    if (read === null) return new Response("Payload too large", { status: 413 });
    body = read;
  }

  const upstream = await fetch(target, {
    method: request.method,
    headers,
    body,
    redirect: "manual",
  });

  // Strip hop-by-hop / encoding headers that don't survive proxying. Lengths and
  // encodings describe the upstream body, which fetch has already decoded for us.
  const resHeaders = new Headers(upstream.headers);
  stripHopByHop(resHeaders);
  resHeaders.delete("content-encoding");
  resHeaders.delete("content-length");
  return new Response(upstream.body, { status: upstream.status, headers: resHeaders });
}

export async function loader({ request, params }: LoaderFunctionArgs) {
  return proxy(request, params["*"] ?? "");
}

export async function action({ request, params }: ActionFunctionArgs) {
  return proxy(request, params["*"] ?? "");
}
