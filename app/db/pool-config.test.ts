// The shared pool's size and connect timeout come from the environment
// (blank = the default), and idle connections never keep the process alive.
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("database pool", () => {
  it("reads DB_POOL_MAX and DB_CONNECT_TIMEOUT_MS, blank meaning the default", async () => {
    vi.stubEnv("DB_POOL_MAX", "3");
    vi.stubEnv("DB_CONNECT_TIMEOUT_MS", "");
    const { pool } = await import("./db.server");
    const o = pool.options as {
      max?: number;
      connectionTimeoutMillis?: number;
      allowExitOnIdle?: boolean;
    };
    expect(o.max).toBe(3);
    expect(o.connectionTimeoutMillis).toBe(10_000);
    expect(o.allowExitOnIdle).toBe(true);
    await pool.end();
  });
});
