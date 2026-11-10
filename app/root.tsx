import {
  Link,
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  useRouteLoaderData,
  isRouteErrorResponse,
  data,
  useMatches,
} from "react-router";
import type { LinksFunction, LoaderFunctionArgs } from "react-router";
import { useContext } from "react";
import type { Route } from "./+types/root";

import { NavBar } from "~/components/NavBar";
import { MERCHANT } from "~/lib/retention/plans";
import { siteConfig } from "~/lib/site-config";
import { getRole } from "~/lib/retention/queries.server";
import { ThemeProvider } from "~/components/theme-provider";
import "./tailwind.css";
import { getAuthFromRequest } from "./auth/auth";
import { PostHogProvider } from "./components/PostHogProvider";
import { NonceContext } from "./lib/nonce-context";

declare global {
  interface Window {
    // Public env bridged to the browser so client Sentry and PostHog can read
    // their config.
    __ENV?: { SENTRY_DSN?: string; POSTHOG_KEY?: string; POSTHOG_HOST?: string };
  }
}

export const links: LinksFunction = () => [
  { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" },
  { rel: "preconnect", href: "https://fonts.googleapis.com" },
  {
    rel: "preconnect",
    href: "https://fonts.gstatic.com",
    crossOrigin: "anonymous",
  },
  {
    rel: "stylesheet",
    href: "https://fonts.googleapis.com/css2?family=Outfit:wght@300;400;500;600&display=swap",
  },
];

export async function loader({ request }: LoaderFunctionArgs) {
  const userId = await getAuthFromRequest(request);
  const role = userId ? await getRole(userId) : null;
  return data({
    userId,
    role,
    // Only public values — bridged to the browser via window.__ENV below.
    ENV: {
      SENTRY_DSN: process.env.SENTRY_DSN ?? "",
      // Empty key ⇒ PostHogProvider never initializes, so analytics is dormant
      // until an app opts in. POSTHOG_HOST defaults to the same-origin reverse
      // proxy path so ad blockers don't drop the requests.
      POSTHOG_KEY: process.env.POSTHOG_KEY ?? "",
      POSTHOG_HOST: process.env.POSTHOG_HOST ?? "/ingest",
    },
  });
}

export function Layout({ children }: { children: React.ReactNode }) {
  // `Layout` also wraps the ErrorBoundary, where the root loader data is
  // unavailable (e.g. a 404 where no route matched). `useRouteLoaderData`
  // safely returns undefined there, so we fall back to defaults instead of
  // crashing on destructure.
  const rootData = useRouteLoaderData<typeof loader>("root");
  const userId = rootData?.userId ?? null;
  const role = rootData?.role ?? null;
  // Routes that draw their own full-screen surface (the cancel dialog) opt out
  // of the shared nav + footer with `export const handle = { chrome: false }`.
  const chrome = !useMatches().some(
    (m) => (m.handle as { chrome?: boolean } | undefined)?.chrome === false,
  );
  const ENV = rootData?.ENV ?? { SENTRY_DSN: "", POSTHOG_KEY: "", POSTHOG_HOST: "/ingest" };
  // Per-request CSP nonce (server-only; empty on the client, which is fine —
  // React does not re-emit the nonce during hydration). Every inline <script>
  // below must carry it or the strict script-src policy blocks it.
  const nonce = useContext(NonceContext);

  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <Meta />
        <Links />
        {/* Apply the saved (or system) theme before first paint so a dark-mode
            visitor never sees a light flash. Mirrors the rule in
            theme-provider.tsx (storageKey "theme") — keep the two in sync. */}
        <script
          nonce={nonce}
          dangerouslySetInnerHTML={{
            __html: `(function(){try{var t=localStorage.getItem("theme");var d=t==="dark"||((t===null||t==="system")&&matchMedia("(prefers-color-scheme: dark)").matches);document.documentElement.classList.add(d?"dark":"light")}catch(e){}})()`,
          }}
        />
      </head>
      <body>
        {/* First focusable element: lets keyboard/screen-reader users jump past
            the nav straight to the page content (WCAG 2.4.1). Hidden until focused. */}
        <a
          href="#main"
          className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:border focus:bg-background focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:shadow-md"
        >
          Skip to content
        </a>
        <PostHogProvider
          posthogKey={ENV.POSTHOG_KEY}
          posthogHost={ENV.POSTHOG_HOST}
          userId={userId}
        >
          <ThemeProvider defaultTheme="system" storageKey="theme">
            {chrome && <NavBar userId={userId} role={role} />}
            {/* Skip-link target. tabIndex=-1 so the anchor jump moves focus here
                in every browser (Safari ignores non-focusable targets). */}
            <div id="main" tabIndex={-1} className="outline-none">
              {children}
            </div>
            {chrome && (
              <footer className="mt-16 bg-primary text-primary-foreground">
                <div className="mx-auto flex w-full max-w-[1120px] flex-wrap items-center justify-between gap-6 px-6 py-10 text-sm sm:px-8">
                  <span className="text-base">
                    {MERCHANT.name} · Fair exits by {siteConfig.name}
                  </span>
                  <span className="text-primary-foreground/80">
                    Demo store · PayPal sandbox · no real charges
                  </span>
                </div>
              </footer>
            )}
          </ThemeProvider>
        </PostHogProvider>
        <script
          nonce={nonce}
          dangerouslySetInnerHTML={{
            __html: `window.__ENV = ${JSON.stringify(ENV)}`,
          }}
        />
        <ScrollRestoration nonce={nonce} />
        <Scripts nonce={nonce} />
      </body>
    </html>
  );
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  // A 404 (or any thrown Response) is an expected route outcome, not a bug —
  // don't report it to Sentry, and show a tailored message. This renders
  // inside Layout, so it returns only the inner content (no <html> shell).
  const isRouteError = isRouteErrorResponse(error);

  if (!isRouteError && error instanceof Error) {
    void import("@sentry/react-router").then(({ captureException }) => captureException(error));
  }

  const status = isRouteError ? String(error.status) : "Error";
  const title =
    isRouteError && error.status === 404
      ? "Page not found"
      : isRouteError
        ? error.statusText || "Something went wrong"
        : "Something went wrong";
  const message =
    isRouteError && error.status === 404
      ? "We couldn't find the page you were looking for. It may have been moved or deleted."
      : isRouteError
        ? (typeof error.data === "string" && error.data) || "An unexpected error occurred."
        : "The error has been reported. Please try refreshing the page.";
  // In dev, surface the stack so crashes are debuggable; in production keep the
  // generic copy — a stack trace reveals file paths and internals.
  const detail =
    import.meta.env.DEV && !isRouteError && error instanceof Error
      ? error.stack || error.message
      : null;

  return (
    <main className="flex min-h-[70vh] flex-col items-center justify-center px-4 text-center">
      <p className="text-sm font-semibold tracking-widest text-muted-foreground">{status}</p>
      <h1 className="mt-3 text-3xl font-bold tracking-tight sm:text-4xl">{title}</h1>
      <p className="mt-4 max-w-md text-muted-foreground">{message}</p>
      <Link
        to="/"
        className="mt-8 inline-flex h-10 items-center justify-center rounded-md bg-primary px-6 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
      >
        Go back home
      </Link>
      {detail && (
        <pre className="mt-8 max-w-3xl overflow-x-auto rounded-md bg-muted p-4 text-left text-xs text-muted-foreground">
          {detail}
        </pre>
      )}
    </main>
  );
}

export default function App() {
  return <Outlet />;
}
