// Types for env-file.mjs (plain Node, so scripts can import it without a build).
/** Parse a dotenv file the way `node --env-file` does: inline `# notes` dropped. */
export function parseEnvFile(text: string): Record<string, string>;
