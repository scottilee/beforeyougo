import { describe, expect, it } from "vitest";
import type { PoolClient } from "pg";
import { metricsRegistry } from "~/lib/metrics.server";
import { pool } from "./db.server";

// The pool connects lazily, so importing db.server never dials Postgres. These
// tests feed a FAKE client through the same 'connect' event pg emits for a real
// one, then check both query forms are timed into db_query_duration_seconds.
// (The real-DB behaviour is covered by the gated `npm run test:db` suites.)

async function queryCount(op: string): Promise<number> {
  const data = await metricsRegistry.getSingleMetric("db_query_duration_seconds")!.get();
  return (
    data.values.find(
      // prom-client sets `metricName` on histogram samples at runtime but omits it
      // from MetricValue's type, hence the cast.
      (v) =>
        (v as { metricName?: string }).metricName === "db_query_duration_seconds_count" &&
        v.labels.op === op,
    )?.value ?? 0
  );
}

async function errorCount(op: string): Promise<number> {
  const data = await metricsRegistry.getSingleMetric("db_query_errors_total")!.get();
  return data.values.find((v) => v.labels.op === op)?.value ?? 0;
}

// Minimal stand-in for pg.Client#query supporting both call styles pg uses.
type Cb = (err: Error | null, res?: unknown) => void;
function fakeClient(fail?: Error) {
  const client = {
    query: (...args: unknown[]) => {
      const cb = args[args.length - 1];
      if (typeof cb === "function") {
        (cb as Cb)(fail ?? null, fail ? undefined : { rows: [], form: "callback" });
        return undefined;
      }
      return fail ? Promise.reject(fail) : Promise.resolve({ rows: [], form: "promise" });
    },
  };
  pool.emit("connect", client as unknown as PoolClient);
  return client;
}

describe("db.server query instrumentation", () => {
  it("times promise-form queries on a checked-out client (Kysely / Better Auth path)", async () => {
    const client = fakeClient();
    const before = await queryCount("select");
    const res = await client.query('select * from "user"');
    expect(res).toEqual({ rows: [], form: "promise" });
    expect(await queryCount("select")).toBe(before + 1);
  });

  it("times callback-form queries (pg's internal pool.query path)", async () => {
    const client = fakeClient();
    const before = await queryCount("insert");
    const res = await new Promise((resolve, reject) =>
      client.query("insert into t values ($1)", [1], (err: Error | null, r?: unknown) =>
        err ? reject(err) : resolve(r),
      ),
    );
    expect(res).toEqual({ rows: [], form: "callback" });
    expect(await queryCount("insert")).toBe(before + 1);
  });

  it("counts a failing callback-form query and forwards the error", async () => {
    const client = fakeClient(new Error("relation does not exist"));
    const before = await errorCount("delete");
    const err = await new Promise<Error | null>((resolve) =>
      client.query("delete from t", [], (e: Error | null) => resolve(e)),
    );
    expect(err?.message).toBe("relation does not exist");
    expect(await errorCount("delete")).toBe(before + 1);
  });

  it("reads the op from a config object's text and never labels by SQL text", async () => {
    const client = fakeClient();
    const before = await queryCount("update");
    await client.query({ text: "UPDATE t SET x = $1", values: [1] });
    expect(await queryCount("update")).toBe(before + 1);
    const data = await metricsRegistry.getSingleMetric("db_query_duration_seconds")!.get();
    const ops = new Set(data.values.map((v) => String(v.labels.op)));
    for (const op of ops)
      expect(op).toMatch(/^(select|insert|update|delete|with|begin|commit|other)$/);
  });

  it("passes submittable queries (cursors/streams) through untimed", async () => {
    const client = fakeClient();
    const before = await queryCount("other");
    const submittable = { submit: () => {} };
    client.query(submittable);
    expect(await queryCount("other")).toBe(before);
  });
});
