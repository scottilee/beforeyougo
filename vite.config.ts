import { reactRouter } from "@react-router/dev/vite";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import { sentryReactRouter, type SentryReactRouterBuildOptions } from "@sentry/react-router/vite";

const sentryConfig: SentryReactRouterBuildOptions = {
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT ?? "beforeyougo",
  authToken: process.env.SENTRY_AUTH_TOKEN,
};

export default defineConfig((config) => ({
  plugins: [
    tailwindcss(),
    reactRouter(),
    // Source map upload + release tracking — only active when SENTRY_AUTH_TOKEN is set (CI/production).
    ...(process.env.SENTRY_AUTH_TOKEN ? [sentryReactRouter(sentryConfig, config)] : []),
  ],
  server: {
    // host applies ONLY in a Docker Sandbox. DEVCONTAINER (the name predates the
    // sandbox) is set by the sandbox kit, .sbx/kit/spec.yaml, and is absent on the
    // Mac, where Vite's defaults are already right: `npm run dev` there serves
    // arbitrary module content out of the repo and has no business being reachable
    // from other machines on the LAN.
    //
    // host: Vite's default is loopback-only, and sbx forwards a published port to
    // the sandbox's eth0 address, never to its loopback — so the published port
    // landed on nothing and the browser got a refused connection while the server
    // looked perfectly healthy from inside.
    //
    // port: .sbx/run.sh publishes DEV_PORT on the host and the kit's .env passes
    // it in here, so the dev server binds the same number on both sides. That is
    // why Vite's banner can be trusted from the Mac — it prints the port it bound,
    // and there is no different host port to know about.
    host: process.env.DEVCONTAINER === "true",
    ...(process.env.DEV_PORT ? { port: Number(process.env.DEV_PORT) } : {}),
    // allowedHosts: Vite refuses requests whose Host header it doesn't know (DNS
    // rebinding guard). PayPal webhooks reach the dev server through a public
    // tunnel, so in the sandbox accept any *.trycloudflare.com hostname, plus
    // whatever DEV_ALLOWED_HOSTS lists (comma-separated). Never on the Mac.
    ...(process.env.DEVCONTAINER === "true"
      ? {
          allowedHosts: [
            ".trycloudflare.com",
            ...(process.env.DEV_ALLOWED_HOSTS ?? "").split(",").filter(Boolean),
          ],
        }
      : {}),
  },
  resolve: {
    tsconfigPaths: true,
  },
  ssr: {
    // PostHog is imported by root.tsx (via PostHogProvider) and therefore evaluated
    // in the SSR build. Bundle it (rather than externalizing) so Node's CJS/ESM
    // resolution can't break SSR — PostHog's recommended React Router config.
    // posthog-node is server-only and plain ESM, so it stays external.
    noExternal: ["posthog-js", "@posthog/react"],
    // Statsig ships a native .node addon (@statsig/statsig-node-core). It must
    // stay external so Node's require resolves the platform binary at runtime —
    // bundling it would try to parse the binary as JS and fail.
    external: ["@statsig/statsig-node-core"],
  },
  optimizeDeps: {
    // Keep the native Statsig addon out of the client dep-optimizer. It's a
    // server-only module, but the optimizer crawls the import graph before
    // .server stripping and chokes on the .node binary ("stream did not contain
    // valid UTF-8").
    exclude: ["@statsig/statsig-node-core"],
  },
}));
