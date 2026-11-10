#!/usr/bin/env node
// Webhook verification spike: receives PayPal webhook POSTs and verifies each one
// with PayPal's verify-webhook-signature endpoint (the only method PayPal
// documents for REST webhooks). Prints the event type, whether the signature
// verified, and the subscription id in the payload — so we learn, with real
// deliveries, whether sandbox + simulated events verify.
//
//   PAYPAL_WEBHOOK_ID=... node scripts/paypal/webhook-spike.mjs [port]
import http from "node:http";

const BASE = "https://api-m.sandbox.paypal.com";
const PORT = Number(process.argv[2] ?? 8787);

async function token() {
  const r = await fetch(`${BASE}/v1/oauth2/token`, {
    method: "POST",
    headers: { Authorization: `Basic ${process.env.PAYPAL_BASIC_AUTH}` },
    body: "grant_type=client_credentials",
  });
  return (await r.json()).access_token;
}

async function verify(headers, rawBody) {
  const body = {
    auth_algo: headers["paypal-auth-algo"],
    cert_url: headers["paypal-cert-url"],
    transmission_id: headers["paypal-transmission-id"],
    transmission_sig: headers["paypal-transmission-sig"],
    transmission_time: headers["paypal-transmission-time"],
    webhook_id: process.env.PAYPAL_WEBHOOK_ID,
    webhook_event: JSON.parse(rawBody),
  };
  const r = await fetch(`${BASE}/v1/notifications/verify-webhook-signature`, {
    method: "POST",
    headers: { Authorization: `Bearer ${await token()}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: r.status, ...(await r.json()) };
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

http
  .createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    res.writeHead(200).end("ok"); // ack fast; PayPal retries on non-2xx
    if (req.method !== "POST") return;
    const evt = parseJson(raw);
    if (!evt) {
      console.log("non-JSON body", raw.slice(0, 200));
      return;
    }
    const v = process.env.PAYPAL_WEBHOOK_ID
      ? await verify(req.headers, raw)
      : { verification_status: "SKIPPED (no PAYPAL_WEBHOOK_ID)" };
    console.log(
      JSON.stringify({
        at: new Date().toISOString(),
        event_type: evt.event_type,
        event_id: evt.id,
        resource_type: evt.resource_type,
        subscription_id: evt.resource?.billing_agreement_id ?? evt.resource?.id,
        custom_id: evt.resource?.custom_id,
        verification: v,
        transmission_id: req.headers["paypal-transmission-id"],
      }),
    );
  })
  .listen(PORT, "0.0.0.0", () =>
    console.log(`webhook spike listening on http://127.0.0.1:${PORT}`),
  );
