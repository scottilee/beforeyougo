import { useCallback } from "react";

// Anti-scrape contact link. The address is NEVER rendered in the markup — not as
// visible text and not as a `mailto:` href. We show only a label (e.g. "email
// us"); the real address is assembled and opened at click time, so static
// HTML/SSR scrapers find nothing to harvest. (A JS-executing scraper could still
// reconstruct it from the bundle — no client-side scheme prevents that — but this
// defeats the overwhelming majority.)
//
// Tradeoff: with JavaScript disabled the link can't open the mail client. This is
// fine for contact affordances where hiding the address is the priority.
export function ContactEmail({
  email,
  label = "email us",
  className,
}: {
  email: string;
  label?: string;
  className?: string;
}) {
  const handleClick = useCallback(() => {
    window.location.href = `mailto:${email}`;
  }, [email]);

  return (
    <button
      type="button"
      onClick={handleClick}
      className={className ?? "text-primary hover:underline"}
    >
      {label}
    </button>
  );
}
