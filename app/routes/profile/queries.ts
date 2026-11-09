// Queries for the app-specific `profile` extension table.
//
// Better Auth owns the `user` table (id, name, email, image, ...). `profile`
// holds app-specific columns that don't belong on the auth user. The bare
// starter ships it empty as the demonstrated extension point — add columns in a
// follow-up Sqitch migration and select/update them here.
//
// The row is created lazily, on first access (get-or-create below), rather than
// in a Better Auth `user.create` hook: that hook runs INSIDE the sign-up
// transaction, so inserting a child row that FKs to the not-yet-committed
// `user` from a second pooled connection deadlocks. Lazy creation runs in a
// later request, after the user is committed — no cross-transaction contention.
//
// NOTE the authorization pattern: every query is scoped by the session `userId`
// the caller already resolved via requireAuth — this stands in for Postgres
// RLS, since the app connects to Postgres as a single role.

import { pool } from "~/db/db.server";

export interface Profile {
  id: string;
  created_at: Date;
}

/** Fetch the profile row for a user, creating it on first access. */
export async function getProfile(userId: string): Promise<Profile> {
  const result = await pool.query<Profile>(
    `INSERT INTO profile (id) VALUES ($1)
     ON CONFLICT (id) DO UPDATE SET id = profile.id
     RETURNING id, created_at`,
    [userId],
  );
  return result.rows[0];
}
