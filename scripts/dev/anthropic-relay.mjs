#!/usr/bin/env node
// Dev-only relay for the Anthropic API, run on the HOST (your Mac), not in the sandbox.
//
// Why: the Docker Sandbox egress proxy injects its own Anthropic credential on
// every request to api.anthropic.com, so an app inside the sandbox cannot use its
// own key there. This relay listens on the Mac, adds YOUR key, and forwards to
// api.anthropic.com. The sandbox reaches it as host.docker.internal.
//
//   On the Mac:   ANTHROPIC_API_KEY=sk-ant-... node scripts/dev/anthropic-relay.mjs   # port 8790
//   On the Mac:   sbx policy allow network localhost:8790
//   In the sandbox .env:  ANTHROPIC_BASE_URL=http://host.docker.internal:8790
//
// The key never enters the sandbox; the relay accepts connections from the local
// machine only (bind 127.0.0.1 — sbx forwards host.docker.internal there).
import http from "node:http";

const KEY = process.env.ANTHROPIC_API_KEY;
if (!KEY) {
  console.error("ANTHROPIC_API_KEY is required");
  process.exit(1);
}
const PORT = Number(process.env.PORT ?? 8790);
const UPSTREAM = "https://api.anthropic.com";

http
  .createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (["host", "connection", "content-length", "x-api-key", "authorization"].includes(k))
        continue;
      if (typeof v === "string") headers[k] = v;
    }
    headers["x-api-key"] = KEY;
    try {
      const upstream = await fetch(UPSTREAM + req.url, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
      });
      // fetch() already decoded the body, so drop upstream's framing/encoding
      // headers. Streamed responses (SSE) are passed through chunk by chunk so
      // the chat can show words as they arrive; everything else is sent whole
      // with a fresh content-length.
      const outHeaders = {};
      for (const [k, v] of upstream.headers) {
        if (
          [
            "content-encoding",
            "content-length",
            "transfer-encoding",
            "connection",
            "keep-alive",
          ].includes(k)
        )
          continue;
        outHeaders[k] = v;
      }
      const streaming = (upstream.headers.get("content-type") ?? "").includes("text/event-stream");
      if (streaming && upstream.body) {
        res.writeHead(upstream.status, outHeaders);
        let bytes = 0;
        for await (const chunk of upstream.body) {
          bytes += chunk.length;
          res.write(chunk);
        }
        res.end();
        console.log(
          `${new Date().toISOString()} ${req.method} ${req.url} -> ${upstream.status} (streamed ${bytes} bytes)`,
        );
      } else {
        const out = Buffer.from(await upstream.arrayBuffer());
        outHeaders["content-length"] = String(out.length);
        res.writeHead(upstream.status, outHeaders);
        res.end(out);
        console.log(
          `${new Date().toISOString()} ${req.method} ${req.url} -> ${upstream.status} (${out.length} bytes)`,
        );
      }
    } catch (e) {
      res.writeHead(502).end(String(e));
      console.error("relay error", e);
    }
  })
  .listen(PORT, "127.0.0.1", () =>
    console.log(`anthropic relay on http://127.0.0.1:${PORT} -> ${UPSTREAM}`),
  );
