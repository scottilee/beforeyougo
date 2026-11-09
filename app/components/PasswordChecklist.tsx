import { validatePassword } from "~/auth/validate-password";

// Client-side password rules checklist shown under a password input. Mirrors the
// server-side validatePassword rules so the user sees them update as they type.
export function PasswordChecklist({ password }: { password: string }) {
  const { rules } = validatePassword(password);

  return (
    <ul className="mt-1 space-y-0.5 text-xs">
      {rules.map((rule) => (
        <li key={rule.label} className={rule.met ? "text-success" : "text-muted-foreground"}>
          {rule.met ? "✓" : "•"} {rule.label}
        </li>
      ))}
    </ul>
  );
}
