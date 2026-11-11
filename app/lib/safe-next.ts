/**
 * A same-site path to continue to after a form (`?next=/pricing`), or null.
 * Only "/…" paths pass: "//evil.example" and "/\evil.example" are
 * protocol-relative URLs a browser would follow OFF the site (open redirect).
 */
export function safeNext(value: string | null | undefined): string | null {
  if (!value || !value.startsWith("/")) return null;
  if (value.startsWith("//") || value.startsWith("/\\")) return null;
  return value;
}
