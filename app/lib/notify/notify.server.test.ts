import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { metricsRegistry } from "~/lib/metrics.server";
import { sendEmail, sentEmails } from "./email.server";
import { sendSms, sentSms } from "./sms.server";

// Read the observation count of outbound_duration_seconds for one label set, so
// tests can assert that a send was (or was not) recorded without a real scrape.
async function outboundCount(labels: Record<string, string>): Promise<number> {
  const data = await metricsRegistry.getSingleMetric("outbound_duration_seconds")!.get();
  const row = data.values.find(
    // prom-client sets `metricName` on histogram samples at runtime but omits it
    // from MetricValue's type, hence the cast.
    (v) =>
      (v as { metricName?: string }).metricName === "outbound_duration_seconds_count" &&
      Object.entries(labels).every(([k, val]) => v.labels[k] === val),
  );
  return row?.value ?? 0;
}

// These run in the default suite (no DB, no network): the console transport is
// what makes OTP/magic-link flows testable locally — codes land in an in-memory
// sink instead of going to a real provider.
const TRANSPORT_VARS = ["NOTIFY_TRANSPORT", "NOTIFY_EMAIL_TRANSPORT", "NOTIFY_SMS_TRANSPORT"];

describe("notify console transport", () => {
  const prev = Object.fromEntries(TRANSPORT_VARS.map((k) => [k, process.env[k]]));
  beforeEach(() => {
    for (const k of TRANSPORT_VARS) delete process.env[k]; // default => console
    sentEmails.length = 0;
    sentSms.length = 0;
  });
  afterEach(() => {
    for (const k of TRANSPORT_VARS) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  });

  it("captures emails in the in-memory sink", async () => {
    await sendEmail({ to: "a@example.com", subject: "Your code", text: "Your code is 123456" });
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]).toMatchObject({ to: "a@example.com", subject: "Your code" });
    expect(sentEmails[0].text).toContain("123456");
  });

  it("captures sms in the in-memory sink", async () => {
    await sendSms({ to: "+15555550123", body: "Your code is 654321" });
    expect(sentSms).toHaveLength(1);
    expect(sentSms[0].body).toContain("654321");
  });

  it("throws when a real provider is selected without credentials", async () => {
    process.env.NOTIFY_TRANSPORT = "maileroo";
    await expect(sendEmail({ to: "a@example.com", subject: "x", text: "y" })).rejects.toThrow(
      /MAILEROO_API_KEY/,
    );
  });

  it("records each send in outbound_duration_seconds with the caller's type", async () => {
    const labels = { channel: "email", provider: "console", outcome: "success", type: "otp" };
    const before = await outboundCount(labels);
    await sendEmail({ to: "a@example.com", subject: "Code", text: "123456", type: "otp" });
    expect(await outboundCount(labels)).toBe(before + 1);
    // No type => bucketed as "other", never a free-form value.
    const other = { ...labels, type: "other" };
    const beforeOther = await outboundCount(other);
    await sendEmail({ to: "a@example.com", subject: "Hi", text: "hello" });
    expect(await outboundCount(other)).toBe(beforeOther + 1);
  });

  it("lets each channel pick its own transport over the shared one", async () => {
    // The production shape of an app that sends both: one shared value can't
    // name maileroo AND twilio.
    process.env.NOTIFY_TRANSPORT = "maileroo";
    process.env.NOTIFY_SMS_TRANSPORT = "console";
    await sendSms({ to: "+15555550123", body: "Your code is 111111" });
    expect(sentSms).toHaveLength(1);
    // Email still follows the shared value (maileroo, no credentials here).
    await expect(sendEmail({ to: "a@example.com", subject: "x", text: "y" })).rejects.toThrow(
      /MAILEROO_API_KEY/,
    );

    process.env.NOTIFY_TRANSPORT = "twilio";
    process.env.NOTIFY_EMAIL_TRANSPORT = "console";
    await sendEmail({ to: "a@example.com", subject: "Hi", text: "hello" });
    expect(sentEmails).toHaveLength(1);
  });

  it("treats a blank per-channel value as unset", async () => {
    process.env.NOTIFY_SMS_TRANSPORT = "";
    await sendSms({ to: "+15555550123", body: "Your code is 222222" });
    expect(sentSms).toHaveLength(1);
  });

  it("throws on an unknown transport instead of falling back to console", async () => {
    process.env.NOTIFY_TRANSPORT = "carrier-pigeon";
    const emailErr = { channel: "email", provider: "carrier-pigeon", outcome: "error" };
    const smsErr = { channel: "sms", provider: "carrier-pigeon", outcome: "error" };
    const beforeEmail = await outboundCount(emailErr);
    const beforeSms = await outboundCount(smsErr);

    await expect(sendEmail({ to: "a@example.com", subject: "x", text: "y" })).rejects.toThrow(
      /Unsupported email transport: carrier-pigeon/,
    );
    await expect(sendSms({ to: "+15555550123", body: "y" })).rejects.toThrow(
      /Unsupported SMS transport: carrier-pigeon/,
    );

    // Nothing leaked into the console sinks, and the failures were metered.
    expect(sentEmails).toHaveLength(0);
    expect(sentSms).toHaveLength(0);
    expect(await outboundCount(emailErr)).toBe(beforeEmail + 1);
    expect(await outboundCount(smsErr)).toBe(beforeSms + 1);
  });

  it("gives every provider call a timeout, so a stalled provider can't hang a send", async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        signals.push(init?.signal);
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }),
    );
    const creds = {
      MAILEROO_API_KEY: "k",
      EMAIL_FROM: "app@example.com",
      TWILIO_ACCOUNT_SID: "AC1",
      TWILIO_AUTH_TOKEN: "t",
      TWILIO_FROM: "+15555550100",
    };
    const saved = Object.fromEntries(Object.keys(creds).map((k) => [k, process.env[k]]));
    Object.assign(process.env, creds, {
      NOTIFY_EMAIL_TRANSPORT: "maileroo",
      NOTIFY_SMS_TRANSPORT: "twilio",
    });
    try {
      await sendEmail({ to: "a@example.com", subject: "x", text: "y" });
      await sendSms({ to: "+15555550123", body: "y" });
    } finally {
      vi.unstubAllGlobals();
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    expect(signals).toHaveLength(2);
    for (const s of signals) expect(s).toBeInstanceOf(AbortSignal);
  });
});

// The production guard runs at module load, so exercise it by re-importing the
// modules under a stubbed NODE_ENV. resetModules gives each import a fresh copy;
// prom-client's registry is a node_modules singleton, which getOrCreate handles.
describe("notify production guard", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("refuses to load with the console transport in production", async () => {
    vi.resetModules();
    vi.stubEnv("NODE_ENV", "production");
    // Blank counts as unset, so every channel falls back to console. Stub all three:
    // under test:db a .env may set the per-channel ones.
    vi.stubEnv("NOTIFY_TRANSPORT", "");
    vi.stubEnv("NOTIFY_EMAIL_TRANSPORT", "");
    vi.stubEnv("NOTIFY_SMS_TRANSPORT", "");
    await expect(import("./email.server")).rejects.toThrow(/console email transport in production/);
    await expect(import("./sms.server")).rejects.toThrow(/console SMS transport in production/);
  });

  it("loads both channels with per-channel real transports in production", async () => {
    vi.resetModules();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NOTIFY_TRANSPORT", "");
    vi.stubEnv("NOTIFY_EMAIL_TRANSPORT", "maileroo");
    vi.stubEnv("NOTIFY_SMS_TRANSPORT", "twilio");
    await expect(import("./email.server")).resolves.toHaveProperty("sendEmail");
    await expect(import("./sms.server")).resolves.toHaveProperty("sendSms");
  });

  it("loads with a real transport in production", async () => {
    vi.resetModules();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NOTIFY_TRANSPORT", "maileroo");
    vi.stubEnv("NOTIFY_EMAIL_TRANSPORT", "");
    await expect(import("./email.server")).resolves.toHaveProperty("sendEmail");
  });
});
