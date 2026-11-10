// Client-side product analytics wrapper.
//
// Counterpart to posthog.server.ts. The split: the SERVER captures action
// outcomes that end in a redirect (where a client event would be cut off by the
// navigation), the CLIENT captures browser-only intent (opening a dialog,
// switching a tab, copying a link) that never reaches the server.
//
// Every event is listed in EventMap so call sites can't typo a name or send an
// unexpected prop. Props must be fixed enums / counts / booleans / public slugs
// only — never PII, never free-form user text. Use countBucket() from
// privacy.ts when reporting a quantity, so exact figures don't leak.

import posthog from "posthog-js";

// Extend this with your app's events. The empty-object form (`Record<string,
// never>`) marks an event that takes no props — call it as `track("x")`.
type EventMap = {
  /** The signed-in user opened their profile page from the nav. */
  profile_opened: Record<string, never>;
  /** The subscriber opened the cancel flow (agent chat). */
  cancel_flow_opened: Record<string, never>;
  /** The subscriber used the always-visible one-step cancel instead of the chat. */
  cancel_now_clicked: { from: "chat" | "account" };
  /** The merchant opened the dashboard. */
  merchant_dashboard_opened: Record<string, never>;
};

/**
 * Capture a typed client event. No-op until PostHog has initialized (e.g. when
 * POSTHOG_KEY is unset, or before the provider's init effect runs) so call sites
 * never need to guard.
 */
export function track<E extends keyof EventMap>(
  event: E,
  ...props: EventMap[E] extends Record<string, never> ? [] : [EventMap[E]]
): void {
  if (typeof window === "undefined") return;
  if (!posthog.__loaded) return;
  posthog.capture(event, props[0]);
}
