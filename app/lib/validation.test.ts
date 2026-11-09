import { describe, expect, it } from "vitest";

import {
  fieldErrors,
  forgotPasswordSchema,
  isValidDateOnly,
  isValidDateTimeLocal,
  resetPasswordSchema,
  signInSchema,
  signUpSchema,
} from "~/lib/validation";

describe("signInSchema", () => {
  it("accepts a valid email + password", () => {
    expect(signInSchema.safeParse({ email: "a@b.com", password: "abcd1234" }).success).toBe(true);
  });

  it("reports field-keyed errors for a bad email and short password", () => {
    const parsed = signInSchema.safeParse({ email: "nope", password: "x" });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      const errors = fieldErrors(parsed.error);
      expect(errors.email).toMatch(/valid email/i);
      expect(errors.password).toMatch(/at least 8/i);
    }
  });
});

describe("signUpSchema", () => {
  it("rejects a weak password", () => {
    const parsed = signUpSchema.safeParse({
      email: "a@b.com",
      password: "alllowercase",
      confirmPassword: "alllowercase",
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(fieldErrors(parsed.error).password).toMatch(/requirements/i);
  });

  it("rejects mismatched passwords on the confirmPassword field", () => {
    const parsed = signUpSchema.safeParse({
      email: "a@b.com",
      password: "Abcdef12",
      confirmPassword: "Abcdef99",
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(fieldErrors(parsed.error).confirmPassword).toMatch(/do not match/i);
  });

  it("accepts a strong, matching signup", () => {
    expect(
      signUpSchema.safeParse({
        email: "a@b.com",
        password: "Abcdef12",
        confirmPassword: "Abcdef12",
      }).success,
    ).toBe(true);
  });
});

describe("length caps", () => {
  it("rejects an oversized password on sign-in (scrypt DoS guard)", () => {
    const parsed = signInSchema.safeParse({ email: "a@b.com", password: "Aa1".repeat(200) });
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(fieldErrors(parsed.error).password).toMatch(/too long/i);
  });

  it("rejects an oversized email", () => {
    const email = `${"a".repeat(250)}@b.com`;
    expect(signInSchema.safeParse({ email, password: "Abcdef12" }).success).toBe(false);
  });
});

describe("date validators", () => {
  it("accepts a normal date and datetime", () => {
    expect(isValidDateOnly("2024-06-01")).toBe(true);
    expect(isValidDateTimeLocal("2024-06-01T14:30")).toBe(true);
    expect(isValidDateTimeLocal("2024-06-01T14:30:15")).toBe(true);
  });

  it("rejects garbage and malformed strings", () => {
    expect(isValidDateOnly("garbage")).toBe(false);
    expect(isValidDateOnly("2024-13-99")).toBe(false);
    expect(isValidDateTimeLocal("2024-06-01")).toBe(false);
    expect(isValidDateTimeLocal("'); DROP TABLE measurement;--")).toBe(false);
  });

  it("rejects out-of-bounds years", () => {
    expect(isValidDateOnly("1850-01-01")).toBe(false);
    expect(isValidDateOnly("2999-01-01")).toBe(false);
    expect(isValidDateTimeLocal("2999-01-01T00:00")).toBe(false);
  });
});

describe("forgotPasswordSchema / resetPasswordSchema", () => {
  it("forgot requires a valid email", () => {
    expect(forgotPasswordSchema.safeParse({ email: "" }).success).toBe(false);
    expect(forgotPasswordSchema.safeParse({ email: "a@b.com" }).success).toBe(true);
  });

  it("reset enforces strength + match", () => {
    expect(
      resetPasswordSchema.safeParse({ password: "Abcdef12", confirmPassword: "Abcdef12" }).success,
    ).toBe(true);
    expect(
      resetPasswordSchema.safeParse({ password: "weak", confirmPassword: "weak" }).success,
    ).toBe(false);
  });
});
