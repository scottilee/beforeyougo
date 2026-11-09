import { useEffect } from "react";
import posthog from "posthog-js";
import { PostHogProvider as PHProvider } from "@posthog/react";
import { redact, scrubUrl } from "~/lib/privacy";

interface Props {
  posthogKey?: string;
  posthogHost?: string;
  userId?: string | null;
  children: React.ReactNode;
}

// Dev and prod should point at SEPARATE PostHog projects (different POSTHOG_KEY
// per environment) so local traffic never pollutes production analytics. As a
// second line of defense we also tag every event with `environment`, so it can
// be filtered even if a key is ever misconfigured.
const ENVIRONMENT = import.meta.env.MODE;

export function PostHogProvider({ posthogKey, posthogHost, userId, children }: Props) {
  useEffect(() => {
    if (!posthogKey) return;
    posthog.init(posthogKey, {
      // Ingest through our OWN domain (/ingest reverse proxy → PostHog) so events
      // aren't lost to ad/tracking blockers that block *.posthog.com by hostname.
      // ui_host keeps "view in PostHog" deep-links pointing at the real app.
      api_host: posthogHost ?? "/ingest",
      ui_host: "https://us.posthog.com",
      // "history_change" (not `true`) so SPA route changes via history.pushState
      // are tracked — this is a React Router SPA, so `true` would only capture the
      // initial full page load and miss every in-app navigation. Still captures the
      // initial pageview too.
      capture_pageview: "history_change",
      capture_pageleave: true,
      persistence: "localStorage+cookie",
      debug: import.meta.env.DEV,

      // --- Masking: LIGHT (starter default) --------------------------------
      // The starter assumes no regulated data (PHI etc.), so autocapture stays ON
      // with PostHog's default masking — useful element-level analytics. The real
      // guard is before_send below (redact props + scrub URLs) plus the PRIVACY
      // RULE that no personal data is ever put in explicit event props. An app
      // that handles sensitive data should tighten this (mask_all_text / disable
      // autocapture) when it fills in its Domain section.

      // --- Session recording (useful for debugging) -----------------------
      // Recording must ALSO be enabled in the PostHog project settings; this only
      // governs masking. Mask every input value so recordings never capture what
      // a user typed (emails, passwords, form text) — you still get layout,
      // clicks, and flow.
      disable_session_recording: false,
      session_recording: {
        maskAllInputs: true,
      },

      // Final gate on every event before it leaves the browser. before_send is
      // the modern superset of sanitize_properties: it sees the whole event (so
      // it can DROP events by name, not just scrub props).
      before_send: (event) => {
        // posthog-js does NOT wrap before_send in try/catch on the main event
        // path — an unhandled throw here silently drops the WHOLE event (and
        // would affect $pageview the same as any other). Guard it so a scrubbing
        // bug surfaces in the console instead of quietly losing analytics. On
        // error we DROP rather than risk sending unscrubbed PHI.
        try {
          if (!event) return null;
          // Errors are owned by Sentry: entry.client.tsx inits the browser SDK
          // (dormant until SENTRY_DSN is set) and the root.tsx ErrorBoundary calls
          // captureException. Don't duplicate them into PostHog, where they'd
          // need scrubbing all over again.
          if (event.event === "$exception") return null;

          // Scrub sensitively-keyed props, and strip sensitive query params from
          // URLs while PRESERVING utm_* params (PostHog reads those for acquisition
          // attribution — scrubUrl only redacts keys matching SENSITIVE).
          const cleaned = redact(event.properties ?? {});
          for (const key of ["$current_url", "$referrer", "$initial_current_url"]) {
            if (key in cleaned) cleaned[key] = scrubUrl(cleaned[key]);
          }
          // posthog-js carries the PUBLIC project token in `properties.token`, and
          // PostHog uses it to attribute the event to this project. The SENSITIVE
          // regex matches "token", so redact() blanks it to "[redacted]" — which
          // makes PostHog accept the request (200) but silently DROP the event at
          // ingestion, killing ALL client-side analytics. The phc_ client token is
          // not a secret (it ships in the page and every request URL), so restore
          // it verbatim after scrubbing.
          if (event.properties && "token" in event.properties) {
            cleaned.token = event.properties.token;
          }
          event.properties = cleaned;
          return event;
        } catch (err) {
          console.error("[posthog] before_send failed; dropping event", event?.event, err);
          return null;
        }
      },

      loaded: (ph) => {
        ph.register({ environment: ENVIRONMENT });
      },
    });
  }, [posthogKey, posthogHost]);

  useEffect(() => {
    if (!posthogKey) return;
    if (userId) posthog.identify(userId);
    else posthog.reset();
  }, [posthogKey, userId]);

  if (!posthogKey) return <>{children}</>;
  return <PHProvider client={posthog}>{children}</PHProvider>;
}
