// Parse a dotenv file the way Node's --env-file does, for the places that read
// .env themselves (vitest.config.ts, scripts/db-local-lib.mjs). The app gets its
// env from `node --env-file-if-exists=.env`, so these must agree with Node: a
// .env copied from .env.example carries inline notes such as
// `NOTIFY_TRANSPORT=console  # REQUIRED for prod: maileroo`, and the value there
// is `console`, not the whole line.
//
//   - blank lines and lines starting with `#` are skipped; `export ` is allowed
//   - '...', "..." and `...` values are taken verbatim up to the closing quote
//     ("..." also turns \n into a newline)
//   - an unquoted value ends at the first `#` and is trimmed

const LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;

/** @param {string} text @returns {Record<string, string>} */
export function parseEnvFile(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(LINE);
    if (!m) continue;
    const [, key, rest] = m;
    const quote = rest[0];
    if (quote === '"' || quote === "'" || quote === "`") {
      const end = rest.indexOf(quote, 1);
      if (end !== -1) {
        const raw = rest.slice(1, end);
        out[key] = quote === '"' ? raw.replaceAll("\\n", "\n") : raw;
        continue;
      }
    }
    const hash = rest.indexOf("#");
    out[key] = (hash === -1 ? rest : rest.slice(0, hash)).trim();
  }
  return out;
}
