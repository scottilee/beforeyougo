import { useEffect, useState } from "react";

/**
 * ALTCHA proof-of-work widget for a form. The widget auto-solves in the background
 * and writes a hidden `altcha` field the server verifies.
 *
 * IMPORTANT — define before render: the `altcha` custom element is registered by a
 * dynamic import (client-only; a static import would crash SSR, which has no
 * `customElements`). We render `<altcha-widget>` ONLY after that import resolves.
 * Rendering it before the element is defined makes React upgrade it without its
 * config (e.g. the `challenge` URL), so it fetches the wrong URL and fails.
 */
export function AltchaField({ error }: { error?: string }) {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let active = true;
    void import("altcha").then(() => {
      if (active) setReady(true);
    });
    return () => {
      active = false;
    };
  }, []);

  if (!ready) return null;

  return (
    <div className="grid gap-2">
      {/* v3 takes the challenge URL via the `challenge` attribute (a string URL);
          the v1-era `challengeurl` attribute is ignored by the v3 widget. */}
      <altcha-widget challenge="/altcha/challenge" name="altcha" auto="onload" />
      {error && <div className="text-sm text-red-600 dark:text-red-400">{error}</div>}
    </div>
  );
}
