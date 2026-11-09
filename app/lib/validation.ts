// Zod schemas for the auth forms. Centralizes validation and produces the
// field-keyed error shape ({ email?, password?, confirmPassword? }) the route
// components already render. The live password-strength checklist still uses
// validatePassword() — these schemas are the submit-time gate.

import { z } from "zod";

// 254 is the RFC 5321 maximum length of an address.
export const emailField = z
  .string()
  .trim()
  .min(1, "Email is required.")
  .max(254, "Please enter a valid email address.")
  .email("Please enter a valid email address.");

// Server-side cap on password length: the scrypt hasher's cost is proportional
// to input size, so an unbounded password is a CPU-exhaustion vector. 128 chars
// is far beyond any real passphrase.
//
// Exported because these schemas only guard the app's OWN route actions. Requests
// to Better Auth's native /api/auth/* endpoints never touch them, so the hasher in
// auth.server.ts enforces the same cap at the choke point both paths share.
export const PASSWORD_MAX = 128;

// Mirrors app/auth/validate-password.ts: 8+ chars, upper, lower, number.
const strongPassword = z
  .string()
  .min(8, "Password does not meet all requirements.")
  .max(PASSWORD_MAX, "Password is too long.")
  .regex(/[A-Z]/, "Password does not meet all requirements.")
  .regex(/[a-z]/, "Password does not meet all requirements.")
  .regex(/\d/, "Password does not meet all requirements.");

const passwordsMatch = (v: { password: string; confirmPassword: string }) =>
  v.password === v.confirmPassword;
const matchIssue = { message: "Passwords do not match.", path: ["confirmPassword"] };

export const signInSchema = z.object({
  email: emailField,
  password: z
    .string()
    .min(1, "Password is required.")
    .min(8, "Password must be at least 8 characters.")
    .max(PASSWORD_MAX, "Password is too long."),
});

export const signUpSchema = z
  .object({
    email: emailField,
    password: strongPassword,
    confirmPassword: z.string(),
  })
  .refine(passwordsMatch, matchIssue);

export const forgotPasswordSchema = z.object({ email: emailField });

export const resetPasswordSchema = z
  .object({
    password: strongPassword,
    confirmPassword: z.string(),
  })
  .refine(passwordsMatch, matchIssue);

// --- Free-text and date checks for app form actions ---
// Always re-validate lengths and dates server-side: client maxLength/min/max
// attributes are advisory, and a malformed date reaching Postgres surfaces as
// a raw DB error (which must never be echoed to the client).

/** Server-side cap for user comments/notes (the DB column is unbounded text). */
export const COMMENT_MAX = 2000;

/** Server-side cap for the display name. */
export const NAME_MAX = 100;

// Reasonable bounds for user-entered dates: not before 1900, not in the far
// future. Keeps garbage and typo years out of the DB without being strict
// about timezones (a day of slack covers "today" anywhere on Earth).
const DATE_MIN_MS = Date.UTC(1900, 0, 1);
const DATE_FUTURE_SLACK_MS = 24 * 60 * 60 * 1000;

function inDateBounds(ms: number): boolean {
  return Number.isFinite(ms) && ms >= DATE_MIN_MS && ms <= Date.now() + DATE_FUTURE_SLACK_MS;
}

/** Validate a date-only string (YYYY-MM-DD) from a <input type="date">. */
export function isValidDateOnly(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  return inDateBounds(Date.parse(`${s}T00:00:00Z`));
}

/** Validate a local datetime string (YYYY-MM-DDTHH:MM[:SS]) from a <input type="datetime-local">. */
export function isValidDateTimeLocal(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(s)) return false;
  return inDateBounds(Date.parse(s));
}

/** Map a ZodError to a { field: firstMessage } object for the form UIs. */
export function fieldErrors(error: z.ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = issue.path[0];
    if (typeof key === "string" && !(key in out)) out[key] = issue.message;
  }
  return out;
}

export type SignInForm = z.infer<typeof signInSchema>;
export type SignUpForm = z.infer<typeof signUpSchema>;
