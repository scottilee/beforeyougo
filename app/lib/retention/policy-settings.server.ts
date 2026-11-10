// The merchant's policy overrides: a single row of { "refund.maxAgeDays": 90, … }
// merged over DEFAULT_RULES. Read on every decision (one cheap query) so an edit
// in Settings applies to the next cancel attempt without a restart. Sessions keep
// the rules they were decided with in their policy snapshot.

import { pool } from "~/db/db.server";
import { RULE_FIELDS, mergeRules, type Rules } from "./policy";

export async function getOverrides(): Promise<Record<string, number>> {
  const r = await pool.query<{ overrides: Record<string, number> }>(
    `SELECT overrides FROM policy_settings WHERE id = 1`,
  );
  return r.rows[0]?.overrides ?? {};
}

export async function getRules(): Promise<Rules> {
  return mergeRules(await getOverrides());
}

/**
 * Save the merchant's form. Only known paths within bounds are kept; a value
 * equal to the default is dropped so the row only ever holds real overrides.
 */
export async function saveOverrides(form: Record<string, string>): Promise<Rules> {
  const defaults = mergeRules(null);
  const clean: Record<string, number> = {};
  for (const f of RULE_FIELDS) {
    const raw = form[f.path];
    if (raw === undefined || raw.trim() === "") continue;
    const v = Number(raw);
    if (!Number.isFinite(v) || v < f.min || v > f.max) continue;
    const def = f.path
      .split(".")
      .reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], defaults) as number;
    if (Math.abs(v - def) > 1e-9) clean[f.path] = v;
  }
  await pool.query(`UPDATE policy_settings SET overrides = $1, updated_at = now() WHERE id = 1`, [
    JSON.stringify(clean),
  ]);
  return mergeRules(clean);
}

export async function resetOverrides(): Promise<void> {
  await pool.query(
    `UPDATE policy_settings SET overrides = '{}'::jsonb, updated_at = now() WHERE id = 1`,
  );
}
