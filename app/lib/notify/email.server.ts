// Email transport seam.
//
// Better Auth hands US the job of actually sending magic-link / OTP / reset
// emails (see app/auth/auth.server.ts). This module decides HOW, based on
// NOTIFY_EMAIL_TRANSPORT, falling back to the shared NOTIFY_TRANSPORT (sms.server.ts
// reads NOTIFY_SMS_TRANSPORT the same way, so an app can send both for real):
//
//   - "console" (default in dev/test): log the message via the logger AND push
//     it to an in-memory `sentEmails` array. This is what makes email-based auth
//     flows FULLY TESTABLE LOCALLY with zero external services — a test triggers
//     an OTP, then reads the code straight out of `sentEmails`.
//   - "maileroo": send for real via the Maileroo HTTP API in production.
//
// Any other value throws on send (never silently falls back to console), and
// "console" refuses to boot in production — both guard against a misconfigured
// prod env quietly dropping mail. Adding a provider = add a case; callers never
// change.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { logger } from "~/lib/logger.server";
import { recordOutbound, zeroOutbound, type OutboundType } from "~/lib/metrics.server";

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  // Bounded message category for the outbound_duration_seconds `type` label — set
  // by the caller (the Better Auth send hook), never derived from user input.
  // Omitted => recorded as "other".
  type?: OutboundType;
  // Optional HTML body. When present, providers send a multipart text+HTML email;
  // `text` is always sent too (plain-text fallback for clients that block HTML).
  html?: string;
  // Optional per-message open/click tracking override. Omitted => provider's
  // account default. Set false for security links (reset/verify): link-wrapping
  // rewrites the href to a redirect domain — which breaks the "the visible URL
  // is the real destination" guarantee and reads as phishing — and open-tracking
  // injects a pixel we don't want in transactional auth mail.
  tracking?: boolean;
}

// In-memory sink for the console transport. Tests import `sentEmails` to read
// the most recent message (e.g. to extract an OTP). Never used in production.
export const sentEmails: EmailMessage[] = [];

/** How long one provider call may take before the send fails. */
const SEND_TIMEOUT_MS = 10_000;

// Blank counts as unset (`||`, not `??`): an env file copied from .env.example
// can carry `NOTIFY_EMAIL_TRANSPORT=` and must not mean "no transport".
function transport(): string {
  return process.env.NOTIFY_EMAIL_TRANSPORT || process.env.NOTIFY_TRANSPORT || "console";
}

// Fail fast in production on the console transport. It logs each email and
// reports success WITHOUT actually sending — a silent drop that leaves prod with
// no signup/reset mail going out and nothing in the provider dashboard. In prod
// that is always a misconfiguration, so refuse to boot instead of discarding
// mail. Dev and test keep the `console` default (they never set
// NODE_ENV=production), and `react-router build` only bundles this module
// without evaluating it, so the build is unaffected.
if (process.env.NODE_ENV === "production" && transport() === "console") {
  throw new Error(
    "The console email transport in production drops all mail silently; set NOTIFY_EMAIL_TRANSPORT (or NOTIFY_TRANSPORT) to maileroo, or to demo to keep mail in the database for the merchant dashboard.",
  );
}

// Make the first email of each kind visible to increase()/rate() — see zeroOutbound.
// Every OutboundType is reachable from an email send hook, so zero them all.
zeroOutbound("email", transport());

// Dev convenience: write the rendered HTML of each console-transport email to a
// gitignored file so you can open the ACTUAL sent email (real link/code) in a
// browser, instead of only reading the plain text in the console. Skipped during
// tests (would litter files) and only meaningful for html emails. The console
// transport never runs in production, so this never touches prod.
function writeDevPreview(message: EmailMessage): void {
  if (!message.html) return;
  if (process.env.VITEST || process.env.NODE_ENV === "test") return;
  try {
    const dir = join(process.cwd(), ".email-preview", "sent");
    mkdirSync(dir, { recursive: true });
    const slug =
      message.subject
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "") || "email";
    const file = join(dir, `${Date.now()}-${slug}.html`);
    writeFileSync(file, message.html, "utf8");
    logger.info("email preview written", { file });
  } catch (err) {
    // Best-effort: a preview-write failure must never break the send path.
    logger.warn("failed to write email preview", { error: String(err) });
  }
}

export async function sendEmail(message: EmailMessage): Promise<void> {
  const provider = transport();
  const start = performance.now();
  let outcome: "success" | "error" = "error";
  try {
    switch (provider) {
      case "maileroo":
        await sendViaMaileroo(message);
        break;
      case "demo":
        // Demo deployments: nothing leaves the building. The message is stored
        // and shown on the merchant dashboard's outbox, so a sandbox demo with
        // example.com addresses still lets you read what the subscriber got.
        await storeDemoEmail(message);
        break;
      case "console":
        sentEmails.push(message);
        // Local dev: keep a copy in the database too, so the merchant dashboard's
        // Outbox can show it. Never during tests (no database there).
        if (!process.env.VITEST && process.env.NODE_ENV !== "test") {
          await storeDemoEmail(message).catch((err) =>
            logger.warn("could not store console email for the outbox", { error: String(err) }),
          );
        }
        logger.info("email (console transport)", {
          to: message.to,
          subject: message.subject,
          text: message.text,
        });
        writeDevPreview(message);
        break;
      default:
        // Unknown transport: fail loud so a typo in a prod env (e.g. "mailero")
        // surfaces as an error instead of silently logging mail to stdout.
        throw new Error(`Unsupported email transport: ${provider}`);
    }
    outcome = "success";
  } finally {
    // Every send — real or console — lands in outbound_duration_seconds so the
    // Email Overview dashboard sees latency + error rate per provider and type.
    recordOutbound("email", provider, outcome, (performance.now() - start) / 1000, message.type);
  }
}

async function storeDemoEmail(message: EmailMessage): Promise<void> {
  const { pool } = await import("~/db/db.server");
  await pool.query(
    `INSERT INTO sent_email (to_email, subject, text, html, type) VALUES ($1, $2, $3, $4, $5)`,
    [message.to, message.subject, message.text, message.html ?? null, message.type ?? "other"],
  );
}

async function sendViaMaileroo(message: EmailMessage): Promise<void> {
  const apiKey = process.env.MAILEROO_API_KEY;
  const from = process.env.EMAIL_FROM;
  if (!apiKey || !from) {
    throw new Error(
      "MAILEROO_API_KEY and EMAIL_FROM are required for the maileroo email transport",
    );
  }
  // Maileroo's v2 API takes from/to as objects ({ address }), and the plain-text
  // body field is `plain` (not `text`). The from address's domain must be a
  // verified sending domain in the Maileroo account.
  const res = await fetch("https://smtp.maileroo.com/api/v2/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: { address: from },
      to: { address: message.to },
      subject: message.subject,
      // `plain` is always sent (the text/plain fallback). Include `html` only
      // when the caller supplied it — some providers prefer the field absent
      // over an empty string.
      plain: message.text,
      ...(message.html ? { html: message.html } : {}),
      // Maileroo v2 `tracking` toggles open/click tracking per message; when
      // omitted it falls back to the account default. Forward only when the
      // caller made an explicit choice so unrelated callers keep that default.
      ...(message.tracking !== undefined ? { tracking: message.tracking } : {}),
    }),
    // A stalled provider must not hold the request (or the worker) forever.
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  // Maileroo returns 200 with { success: boolean } — a non-2xx OR success:false
  // both mean the send did not happen, so check both.
  if (!res.ok) {
    throw new Error(`Maileroo send failed: ${res.status} ${await res.text()}`);
  }
  const body = (await res.json().catch(() => null)) as {
    success?: boolean;
    message?: string;
  } | null;
  if (!body?.success) {
    throw new Error(`Maileroo send failed: ${body?.message ?? "unknown error"}`);
  }
}
