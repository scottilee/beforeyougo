export interface PasswordRule {
  label: string;
  met: boolean;
}

export interface PasswordValidation {
  valid: boolean;
  rules: PasswordRule[];
}

/**
 * Validate a password against strength rules.
 * Returns per-rule results so the UI can show a checklist.
 */
export function validatePassword(password: string): PasswordValidation {
  const rules: PasswordRule[] = [
    { label: "At least 8 characters", met: password.length >= 8 },
    { label: "One uppercase letter", met: /[A-Z]/.test(password) },
    { label: "One lowercase letter", met: /[a-z]/.test(password) },
    { label: "One number", met: /\d/.test(password) },
  ];

  return {
    valid: rules.every((r) => r.met),
    rules,
  };
}
