// The Kettle & Crumb kettle mark from the design mockups (inline stroke SVG so it
// takes the current text colour). Decorative: the brand name sits next to it.
export function KettleIcon({ className = "size-7" }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 28 28"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M5 11h15v6a7 7 0 0 1-7 7h-1a7 7 0 0 1-7-7z" />
      <path d="M20 13h2a3 3 0 0 1 0 6h-2.5" />
      <path d="M10 3c-1 1.5 1 2.5 0 4M14 3c-1 1.5 1 2.5 0 4" />
    </svg>
  );
}

/** The coffee-bean glyph used in the roast card. */
export function BeanIcon({ className = "size-14" }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 56 56"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <ellipse cx="28" cy="28" rx="15" ry="21" transform="rotate(30 28 28)" />
      <path d="M20 12c8 8 8 24 16 32" />
    </svg>
  );
}
