// Single source of truth for site identity + policy contact addresses. Static,
// committed values — edit here (no env indirection). The domain and addresses are
// PLACEHOLDERS; replace them with your real ones before launch.
export const siteConfig = {
  name: "BeforeYouGo",
  // Machine-readable app id: the Statsig Dynamic Config name (see
  // statsig.server.ts), the OTEL_SERVICE_NAME, and the Prometheus `app` label all
  // key off this. Keep it lowercase-kebab; every consumer reads it from here.
  slug: "beforeyougo",
  // Public origin, no trailing slash. Placeholder — replace with your domain.
  url: "https://beforeyougo.example",
  // Bump when the legal page text changes so visitors can tell what they agreed to.
  legalLastUpdated: "2026-06-23",
  // Published in /.well-known/security.txt. Placeholder addresses.
  contacts: {
    support: "support@beforeyougo.example",
    privacy: "privacy@beforeyougo.example",
  },
} as const;
