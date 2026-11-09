import { afterEach, describe, expect, it, vi } from "vitest";
import { action, loader, MAX_BODY_BYTES, readBodyCapped, stripHopByHop } from "./ingest.$";

// Regression tests for the PostHog reverse proxy. The bug: streaming request.body
// with duplex:"half" forwarded an EMPTY body upstream, so PostHog returned 200 but
// ingested nothing — every client event (/e/) and recording (/s/) was silently lost
// while only server-side (direct) events appeared. The proxy must forward the FULL
// POST body, buffered, to the correct upstream URL.

// The action/loader only read `request` and `params`; cast to satisfy the fuller
// RR7 arg type without constructing url/pattern we don't use.
function args(request: Request, splat: string) {
  return { request, params: { "*": splat } } as unknown as Parameters<typeof action>[0];
}

function stubFetch(status = 200) {
  const fetchMock = vi.fn(async () => new Response("1", { status }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function lastCall(fetchMock: ReturnType<typeof stubFetch>): [string, RequestInit] {
  return fetchMock.mock.calls[0] as unknown as [string, RequestInit];
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ingest proxy", () => {
  it("forwards the full POST body to the events endpoint (the bug)", async () => {
    const fetchMock = stubFetch();
    const body = "PH_EVENT_PAYLOAD_BYTES";
    const request = new Request("http://app.test/ingest/e/?compression=gzip-js", {
      method: "POST",
      body,
    });

    await action(args(request, "e/"));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = lastCall(fetchMock);
    expect(url).toBe("https://us.i.posthog.com/e/?compression=gzip-js");
    expect(init.method).toBe("POST");
    // The body must be present and contain the original bytes — not empty.
    const forwarded = Buffer.from(init.body as ArrayBuffer).toString("utf8");
    expect(forwarded).toBe(body);
  });

  it("routes static asset GETs to the assets host with no body", async () => {
    const fetchMock = stubFetch();
    const request = new Request("http://app.test/ingest/static/recorder.js", { method: "GET" });

    await loader(args(request, "static/recorder.js"));

    const [url, init] = lastCall(fetchMock);
    expect(url).toBe("https://us-assets.i.posthog.com/static/recorder.js");
    expect(init.body).toBeUndefined();
  });

  // Second bug: forwarding the client's hop-by-hop headers verbatim. undici throws
  // on transfer-encoding/keep-alive/upgrade/expect, so a chunked POST blew up with
  // "TypeError: fetch failed" (cause: InvalidArgumentError: invalid transfer-encoding
  // header) and the event was lost. A proxy must drop these per RFC 9110 §7.6.1.
  it("drops hop-by-hop request headers that undici rejects", async () => {
    const fetchMock = stubFetch();
    const request = new Request("http://app.test/ingest/e/", {
      method: "POST",
      body: "x",
      headers: {
        "transfer-encoding": "chunked",
        "keep-alive": "timeout=5",
        upgrade: "websocket",
        expect: "100-continue",
        te: "trailers",
        "proxy-authorization": "Basic sekrit",
        "content-type": "text/plain",
      },
    });

    await action(args(request, "e/"));

    const [, init] = lastCall(fetchMock);
    const sent = init.headers as Headers;
    for (const name of [
      "transfer-encoding",
      "keep-alive",
      "upgrade",
      "expect",
      "te",
      "proxy-authorization",
    ]) {
      expect(sent.has(name), `${name} must not be forwarded`).toBe(false);
    }
    // End-to-end headers still pass through untouched.
    expect(sent.get("content-type")).toBe("text/plain");
  });

  // Tested against a plain Headers rather than through a Request: happy-dom (used as
  // the vitest environment in some apps) strips forbidden headers like `connection`
  // in the Request constructor, which would make this pass vacuously there.
  it("strips every hop-by-hop header, including those named by Connection", () => {
    const headers = new Headers({
      connection: "keep-alive, X-Hop-Only",
      "x-hop-only": "1",
      "transfer-encoding": "chunked",
      "keep-alive": "timeout=5",
      upgrade: "websocket",
      expect: "100-continue",
      te: "trailers",
      trailer: "X-Checksum",
      "proxy-authorization": "Basic sekrit",
      "proxy-connection": "keep-alive",
      "content-type": "text/plain",
    });

    stripHopByHop(headers);

    for (const name of [
      "connection",
      "x-hop-only",
      "transfer-encoding",
      "keep-alive",
      "upgrade",
      "expect",
      "te",
      "trailer",
      "proxy-authorization",
      "proxy-connection",
    ]) {
      expect(headers.has(name), `${name} must be stripped`).toBe(false);
    }
    // End-to-end headers survive.
    expect(headers.get("content-type")).toBe("text/plain");
  });

  it("strips hop-by-hop headers from the upstream response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("1", {
            headers: { connection: "keep-alive", "content-type": "application/json" },
          }),
      ),
    );
    const request = new Request("http://app.test/ingest/e/", { method: "POST", body: "x" });

    const res = await action(args(request, "e/"));

    expect(res.headers.has("connection")).toBe(false);
    expect(res.headers.get("content-type")).toBe("application/json");
  });

  it("propagates the upstream status code to the browser", async () => {
    stubFetch(503);
    const request = new Request("http://app.test/ingest/e/", { method: "POST", body: "x" });

    const res = await action(args(request, "e/"));

    expect(res.status).toBe(503);
  });
  // Third bug: /ingest is same-origin, so the browser attaches the httpOnly Better
  // Auth session cookie to every analytics beacon, and the proxy forwarded it to
  // PostHog verbatim — a replayable session token handed to a third party.
  it("never forwards the browser's credentials upstream", async () => {
    const fetchMock = stubFetch();
    const request = new Request("http://app.test/ingest/e/", {
      method: "POST",
      body: "x",
      headers: {
        cookie: "better-auth.session_token=s3cret",
        authorization: "Bearer s3cret",
        "content-type": "text/plain",
      },
    });
    // Not a vacuous pass: the request really carries the credentials.
    expect(request.headers.get("cookie")).toContain("s3cret");

    await action(args(request, "e/"));

    const [, init] = lastCall(fetchMock);
    const sent = init.headers as Headers;
    expect(sent.has("cookie")).toBe(false);
    expect(sent.has("authorization")).toBe(false);
    expect(sent.get("content-type")).toBe("text/plain");
  });
  // Fourth bug: the proxy buffered any POST body, so an unauthenticated client
  // could make the server hold an arbitrarily large payload in memory. The cap
  // is enforced while reading, so a chunked body (no Content-Length) counts too.
  it("refuses a body over the cap with 413 and never calls upstream", async () => {
    const fetchMock = stubFetch();
    const request = new Request("http://app.test/ingest/e/", {
      method: "POST",
      body: "x".repeat(MAX_BODY_BYTES + 1),
    });

    const res = await action(args(request, "e/"));

    expect(res.status).toBe(413);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stops reading a streamed body once it passes the cap", async () => {
    let pulls = 0;
    const chunk = new Uint8Array(1024);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(chunk);
      },
    });
    const request = new Request("http://app.test/ingest/e/", {
      method: "POST",
      body: stream,
      // Node's fetch needs this for a streamed request body.
      duplex: "half",
    } as RequestInit);

    expect(await readBodyCapped(request, 4096)).toBeNull();
    // A handful of chunks, not an unbounded read.
    expect(pulls).toBeLessThan(10);
  });

  it("buffers a body under the cap in full", async () => {
    const request = new Request("http://app.test/ingest/e/", { method: "POST", body: "hello" });
    const buf = await readBodyCapped(request, 4096);
    expect(buf && Buffer.from(buf).toString("utf8")).toBe("hello");
  });
});
