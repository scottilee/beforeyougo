import type { Route } from "./+types/llms[.]txt";

import { siteConfig } from "~/lib/site-config";

// llms.txt convention (https://llmstxt.org): a concise, LLM-friendly summary of
// the site. Served at /llms.txt. TODO: replace the summary and page list below
// with the app's real PUBLIC pages once the domain is defined.
export function loader({ request }: Route.LoaderArgs) {
  const origin = new URL(request.url).origin;
  const body = [
    `# ${siteConfig.name}`,
    "",
    `> ${siteConfig.name}: a fair-exit retention agent for PayPal subscriptions, demoed on a fictional yoga studio.`,
    "",
    "Most of the application lives behind authentication and is not publicly",
    "accessible. Only the pages listed below are reachable without an account.",
    "",
    "## Public pages",
    "",
    `- [Home](${origin}/): What the agent does.`,
    `- [Plans](${origin}/pricing): The demo store's two plans.`,
    "",
    "## Accounts",
    "",
    `- [Sign up](${origin}/signup): Create an account.`,
    `- [Log in](${origin}/login): Access the app.`,
    "",
  ].join("\n");

  return new Response(body, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "public, max-age=86400",
    },
  });
}
