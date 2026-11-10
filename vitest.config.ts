import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

import { parseEnvFile } from "./scripts/env-file.mjs";

// Load .env into process.env ONLY for the gated integration tests, which read real
// creds (DATABASE_URL / S3_*) from it. Those tests self-skip unless AUTH_DB_TEST /
// GARAGE_TEST is set, and they're excluded from the default `npm test`. Gating on
// those flags keeps the default unit suite HERMETIC — otherwise every secret in .env
// (ALTCHA_HMAC_SECRET, BETTER_AUTH_SECRET, …) leaks into process.env and can shadow
// the code's dev/test fallbacks, breaking unit tests. The app uses Node's
// --env-file-if-exists at runtime; vitest doesn't, and Vite only exposes VITE_-vars
// to import.meta.env — so parse it here (no dotenv dep). Existing process.env wins.
function loadDotenv() {
  if (!process.env.AUTH_DB_TEST && !process.env.GARAGE_TEST && !process.env.AGENT_EVAL) return;
  if (!existsSync(".env")) return;
  // Same parsing as Node's --env-file (inline `# notes` dropped), so a .env copied
  // from .env.example gives tests the values the app itself would see.
  for (const [key, value] of Object.entries(parseEnvFile(readFileSync(".env", "utf8")))) {
    // Skip empty values so a blank `.env` entry (e.g. BETTER_AUTH_SECRET=) does
    // NOT shadow the dev fallback in the code.
    if (value !== "" && process.env[key] === undefined) process.env[key] = value;
  }
}
loadDotenv();

// Tests run in a Node environment (loaders/actions + pure server logic). The
// `~` alias mirrors tsconfig `paths` so test imports match app imports.
export default defineConfig({
  resolve: {
    alias: { "~": fileURLToPath(new URL("./app", import.meta.url)) },
  },
  test: {
    environment: "node",
    // scripts/ holds plain-Node tooling (the sandbox kit renderer) with its own tests.
    include: ["app/**/*.test.{ts,tsx}", "scripts/**/*.test.mjs"],
    // The DB-gated suites (`npm run test:db`) all talk to ONE database and mutate
    // shared rows, so running those files in parallel produces intermittent
    // cross-file failures. Run them serially; the default (hermetic) unit suite
    // keeps vitest's parallel default.
    fileParallelism: !process.env.AUTH_DB_TEST,
  },
});
