import { describe, expect, it } from "vitest";
import {
  OUTBOUND_TYPES,
  instrumentDependency,
  instrumentQuery,
  metricsRegistry,
  recordAuthEvent,
  recordOutbound,
  zeroOutbound,
} from "./metrics.server";

// Read one sample from the registry: `series` is the exported sample name (for a
// histogram that's <name>_count / _sum / _bucket; for a counter it's the name).
// Returns undefined when the label set has not been created yet. prom-client sets
// `metricName` on histogram samples at runtime but omits it from MetricValue's
// type, hence the narrow cast.
async function sample(
  metric: string,
  series: string,
  labels: Record<string, string>,
): Promise<number | undefined> {
  const data = await metricsRegistry.getSingleMetric(metric)!.get();
  return data.values.find(
    (v) =>
      ((v as { metricName?: string }).metricName ?? metric) === series &&
      Object.entries(labels).every(([k, val]) => String(v.labels[k]) === val),
  )?.value;
}

describe("instrumentQuery", () => {
  it("labels by the leading SQL keyword only and times the call", async () => {
    const before =
      (await sample("db_query_duration_seconds", "db_query_duration_seconds_count", {
        op: "select",
      })) ?? 0;
    const result = await instrumentQuery('  SELECT * FROM "user" WHERE id = $1', async () => 42);
    expect(result).toBe(42);
    expect(
      await sample("db_query_duration_seconds", "db_query_duration_seconds_count", {
        op: "select",
      }),
    ).toBe(before + 1);
  });

  it("buckets unknown statements as 'other' (never the SQL text)", async () => {
    const before =
      (await sample("db_query_duration_seconds", "db_query_duration_seconds_count", {
        op: "other",
      })) ?? 0;
    await instrumentQuery("EXPLAIN ANALYZE SELECT 1", async () => null);
    expect(
      await sample("db_query_duration_seconds", "db_query_duration_seconds_count", { op: "other" }),
    ).toBe(before + 1);
  });

  it("counts failures in db_query_errors_total and rethrows", async () => {
    const before =
      (await sample("db_query_errors_total", "db_query_errors_total", { op: "update" })) ?? 0;
    await expect(
      instrumentQuery("UPDATE t SET x = 1", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await sample("db_query_errors_total", "db_query_errors_total", { op: "update" })).toBe(
      before + 1,
    );
  });
});

describe("instrumentDependency", () => {
  const name = "dependency_request_duration_seconds";
  const count = `${name}_count`;

  it("records success with the dependency/op labels", async () => {
    const labels = { dependency: "s3", op: "get", outcome: "success" };
    const before = (await sample(name, count, labels)) ?? 0;
    expect(await instrumentDependency("s3", "get", async () => "body")).toBe("body");
    expect(await sample(name, count, labels)).toBe(before + 1);
  });

  it("records an error outcome and rethrows", async () => {
    const labels = { dependency: "s3", op: "head", outcome: "error" };
    const before = (await sample(name, count, labels)) ?? 0;
    await expect(
      instrumentDependency("s3", "head", async () => {
        throw new Error("NotFound");
      }),
    ).rejects.toThrow("NotFound");
    expect(await sample(name, count, labels)).toBe(before + 1);
  });
});

describe("outbound metrics", () => {
  const name = "outbound_duration_seconds";
  const count = `${name}_count`;

  it("zeroOutbound pre-creates every (outcome, type) series at 0", async () => {
    zeroOutbound("email", "zero-test");
    for (const type of OUTBOUND_TYPES) {
      for (const outcome of ["success", "error"]) {
        expect(
          await sample(name, count, { channel: "email", provider: "zero-test", outcome, type }),
        ).toBe(0);
      }
    }
  });

  it("recordOutbound defaults the type label to 'other'", async () => {
    const labels = { channel: "sms", provider: "record-test", outcome: "success", type: "other" };
    const before = (await sample(name, count, labels)) ?? 0;
    recordOutbound("sms", "record-test", "success", 0.01);
    expect(await sample(name, count, labels)).toBe(before + 1);
  });
});

describe("recordAuthEvent", () => {
  it("accepts the email_verification funnel event", async () => {
    const labels = { event: "email_verification", method: "password", result: "sent" };
    const before = (await sample("auth_events_total", "auth_events_total", labels)) ?? 0;
    recordAuthEvent("email_verification", "password", "sent");
    expect(await sample("auth_events_total", "auth_events_total", labels)).toBe(before + 1);
  });
});
