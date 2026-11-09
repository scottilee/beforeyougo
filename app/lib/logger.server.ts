// Lightweight logging seam shared across the app.
//
// Wraps console with levels so every call site is uniform. This is deliberately
// NOT pino — these apps have no log pipeline yet, and raw JSON is harder to read
// in a terminal. The value here is the stable interface: when structured log
// shipping (pino) or error tracking (Sentry) is wanted later, swap the body of
// `emit` without touching a single caller.
//
// When OpenTelemetry is enabled (see instrument.mjs), log lines are also
// attached to the active trace span as events, and errors flip the span status
// to ERROR — so logs are correlated with traces. The OTEL API is a no-op when
// no SDK is registered, so this costs nothing while OTEL is dormant.
//
// Honors LOG_LEVEL (debug | info | warn | error). Defaults to "debug" in
// development and "info" in production.

import { SpanStatusCode, trace } from "@opentelemetry/api";

type Level = "debug" | "info" | "warn" | "error";

const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function threshold(): number {
  const env = process.env.LOG_LEVEL?.toLowerCase();
  if (env && env in ORDER) return ORDER[env as Level];
  return process.env.NODE_ENV === "production" ? ORDER.info : ORDER.debug;
}

type Fields = Record<string, unknown>;

function emit(level: Level, msg: string, fields?: Fields): void {
  if (ORDER[level] < threshold()) return;

  // A `fields.error` holding an Error gets special handling: an Error serializes
  // to "{}" via JSON.stringify, so swap in its message for the console/OTEL line
  // while keeping the original Error object to hand to Sentry below — that way
  // Sentry gets a real stack trace + issue grouping instead of a flat message.
  // Callers should therefore pass the raw error (`{ error: e }`), not `e.message`.
  const errorObj = fields?.error instanceof Error ? fields.error : undefined;
  const displayFields = errorObj ? { ...fields, error: errorObj.message } : fields;

  const line =
    displayFields && Object.keys(displayFields).length
      ? `${msg} ${JSON.stringify(displayFields)}`
      : msg;
  const sink = level === "error" ? console.error : level === "warn" ? console.warn : console.log;
  sink(`[${level}] ${line}`);

  // Correlate with the active OTEL trace span (no-op when OTEL is dormant).
  const span = trace.getActiveSpan();
  if (span) {
    span.addEvent(msg, displayFields as Record<string, string | number | boolean> | undefined);
    if (level === "error") span.setStatus({ code: SpanStatusCode.ERROR, message: msg });
  }
  // Forward errors to Sentry when configured (no-op if SENTRY_DSN is unset).
  // Dynamic import defers until after instrument.server.mjs has finished its async init.
  if (level === "error" && process.env.SENTRY_DSN) {
    void import("@sentry/react-router").then(({ captureException, captureMessage }) => {
      if (errorObj) captureException(errorObj, { extra: fields });
      else captureMessage(msg, "error");
    });
  }
}

export const logger = {
  debug: (msg: string, fields?: Fields) => emit("debug", msg, fields),
  info: (msg: string, fields?: Fields) => emit("info", msg, fields),
  warn: (msg: string, fields?: Fields) => emit("warn", msg, fields),
  error: (msg: string, fields?: Fields) => emit("error", msg, fields),
};
