import { describe, expect, it } from "vitest";

import { validatePassword } from "./validate-password";

describe("validatePassword", () => {
  it("accepts a password meeting all four rules", () => {
    const result = validatePassword("Abcdef12");
    expect(result.valid).toBe(true);
    expect(result.rules.every((r) => r.met)).toBe(true);
  });

  it("flags each unmet rule", () => {
    const result = validatePassword("abc"); // too short, no upper, no number
    expect(result.valid).toBe(false);
    const unmet = result.rules.filter((r) => !r.met).map((r) => r.label);
    expect(unmet).toContain("At least 8 characters");
    expect(unmet).toContain("One uppercase letter");
    expect(unmet).toContain("One number");
  });
});
