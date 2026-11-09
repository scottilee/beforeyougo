// SMS transport seam — the phone-auth analog of email.server.ts.
//
// Shipped ready even though the bare starter does not enable the phoneNumber
// plugin: an app that needs phone OTP (e.g. preflightreviews) just adds the
// plugin in auth.server.ts and points its sendOTP at `sendSms` here. Local tests
// read codes from `sentSms` — no Twilio account needed for the suite.
//
// NOTIFY_SMS_TRANSPORT selects the transport, falling back to the shared
// NOTIFY_TRANSPORT (email.server.ts reads NOTIFY_EMAIL_TRANSPORT the same way):
//   - "console" (default): log + push to the in-memory `sentSms` sink.
//   - "twilio": send via Twilio in production.
//
// Same fail-loud rules as email: an unknown value throws on send instead of
// silently falling back to console, and "console" refuses to boot in
// production. An app that sends BOTH for real sets NOTIFY_EMAIL_TRANSPORT=maileroo
// and NOTIFY_SMS_TRANSPORT=twilio: one shared value can't name both providers.

import { logger } from "~/lib/logger.server";
import { recordOutbound, zeroOutbound, type OutboundType } from "~/lib/metrics.server";

export interface SmsMessage {
  to: string;
  body: string;
  // Bounded message category for the outbound_duration_seconds `type` label — set
  // by the caller, never derived from user input. Omitted => recorded as "other".
  type?: OutboundType;
}

// In-memory sink for the console transport (tests read codes from here).
export const sentSms: SmsMessage[] = [];

/** How long one provider call may take before the send fails. */
const SEND_TIMEOUT_MS = 10_000;

// Blank counts as unset, as in email.server.ts.
function transport(): string {
  return process.env.NOTIFY_SMS_TRANSPORT || process.env.NOTIFY_TRANSPORT || "console";
}

// Fail fast in production on the console transport (see email.server.ts for the
// full rationale: it reports success without sending). The build never evaluates
// this module, and dev/test never set NODE_ENV=production.
if (process.env.NODE_ENV === "production" && transport() === "console") {
  throw new Error(
    "The console SMS transport in production drops all SMS silently; set NOTIFY_SMS_TRANSPORT (or NOTIFY_TRANSPORT) to twilio.",
  );
}

// Pre-create the series at zero so the first SMS is visible to increase()/rate()
// (see zeroOutbound). SMS only ever carries a code, so zero just the types a
// phone flow can emit rather than the whole email-oriented enum.
zeroOutbound("sms", transport(), ["otp", "other"]);

export async function sendSms(message: SmsMessage): Promise<void> {
  const provider = transport();
  const start = performance.now();
  let outcome: "success" | "error" = "error";
  try {
    switch (provider) {
      case "twilio":
        await sendViaTwilio(message);
        break;
      case "console":
        sentSms.push(message);
        logger.info("sms (console transport)", { to: message.to, body: message.body });
        break;
      default:
        // Unknown transport: fail loud rather than silently logging the code.
        throw new Error(`Unsupported SMS transport: ${provider}`);
    }
    outcome = "success";
  } finally {
    recordOutbound("sms", provider, outcome, (performance.now() - start) / 1000, message.type);
  }
}

async function sendViaTwilio(message: SmsMessage): Promise<void> {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM;
  if (!sid || !token || !from) {
    throw new Error(
      "TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM are required for the twilio SMS transport",
    );
  }
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ To: message.to, From: from, Body: message.body }),
    // A stalled provider must not hold the request (or the worker) forever.
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Twilio send failed: ${res.status} ${await res.text()}`);
  }
}
