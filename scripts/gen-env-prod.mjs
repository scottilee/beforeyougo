// Generate a production env file from .env.example.
//
// Reads .env.example (errors if absent) and, for every line marked
// "REQUIRED for prod", writes the var to .env.prod with a resolved value:
//
//   1. backtick command in the directions  -> run it, use stdout
//      (e.g. `openssl rand -hex 32`, `echo "GK$(openssl rand -hex 12)"`,
//       and the "Generate with: `...`" phrasing)
//   2. literal after a colon (no backtick)  -> use it (overrides any default)
//      (e.g. `REQUIRED for prod: maileroo`)
//   3. the var's own default (text after =)  -> use it, with <APP_NAME> filled
//      in from package.json "name"
//   4. nothing of the above                  -> blank value
//
// Output is always written uncommented as KEY=VALUE.
//
// Security model (see README block printed at the end of a run):
//   - .env.prod / .env.prod.bak are written mode 0600 via an atomic temp+rename,
//     so there is never a world-readable window.
//   - Secret VALUES are never printed; stdout shows only a per-key summary.
//   - Commands run via non-interactive `bash -c` (no shell history) and the
//     secret is produced inside the subshell, so it never lands in argv/`ps`.
//   - Any backtick command in .env.example is executed: .env.example MUST stay a
//     trusted, code-reviewed, VCS-tracked file. Each command is printed before it
//     runs so the operation is auditable.

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";

const MARKER = "REQUIRED for prod";

// --- args (minimal; sensible defaults) -------------------------------------
function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : null;
}
const IN_PATH = argValue("--in") ?? ".env.example";
const OUT_PATH = argValue("--out") ?? ".env.prod";
const BAK_PATH = `${OUT_PATH}.bak`;

// --- input -----------------------------------------------------------------
if (!existsSync(IN_PATH)) {
  console.error(`✖ ${IN_PATH} not found — nothing to generate from.`);
  process.exit(1);
}

// Generic <APP_NAME> source: package.json "name". Keeps this script reusable
// across apps that follow the same .env.example convention.
let appName = null;
try {
  appName = JSON.parse(readFileSync("package.json", "utf8")).name || null;
} catch {
  appName = null;
}
const subAppName = (s) => {
  if (!s.includes("<APP_NAME>")) return s;
  if (!appName) {
    console.warn(`⚠ <APP_NAME> left unsubstituted (no usable package.json "name").`);
    return s;
  }
  return s.replaceAll("<APP_NAME>", appName);
};

// Heuristics for "this value still needs a human" (for the summary only — the
// value is written either way, never printed).
const looksPlaceholder = (v) =>
  v === "" || /<[^>]+>|example\.com|your-domain|your-backend|YOUR/i.test(v);

// --- parse + resolve -------------------------------------------------------
const KEY_RE = /^[A-Z_][A-Z0-9_]*$/;
const entries = []; // { key, value, tag }
const seen = new Set();

for (const raw of readFileSync(IN_PATH, "utf8").split("\n")) {
  if (!raw.includes(MARKER)) continue;

  // Treat commented-out vars like active ones: drop a single leading "# ".
  const line = raw.replace(/^\s*#\s?/, "");

  // Split the var assignment from its inline "# REQUIRED for prod ..." directive.
  const hash = line.indexOf("#");
  if (hash === -1) continue; // no directive — not one of ours
  const lhs = line.slice(0, hash);
  const directions = line.slice(hash + 1);
  if (!directions.includes(MARKER)) continue;

  const eq = lhs.indexOf("=");
  if (eq === -1) continue; // prose that merely mentions the marker
  const key = lhs.slice(0, eq).trim();
  const def = lhs.slice(eq + 1).trim();
  if (!KEY_RE.test(key) || seen.has(key)) continue;
  seen.add(key);

  // 1. backtick command anywhere in the directions wins.
  let value;
  let tag;
  const cmd = directions.match(/`([^`]+)`/)?.[1];
  if (cmd) {
    console.log(`  running: ${cmd}`);
    const res = spawnSync("bash", ["-c", cmd], { encoding: "utf8" });
    if (res.status !== 0) {
      console.error(`✖ command for ${key} failed (exit ${res.status}): ${cmd}`);
      if (res.stderr) console.error(res.stderr.trim());
      process.exit(1);
    }
    value = res.stdout.replace(/\n+$/, ""); // trim trailing newline(s) only
    tag = "generated";
  } else {
    // 2. literal token after "REQUIRED for prod:".
    const literal = directions.match(/REQUIRED for prod:\s*([^\s#]+)/)?.[1];
    if (literal) {
      value = subAppName(literal.replace(/[.,;]+$/, ""));
      tag = "literal";
    } else if (def) {
      // 3. fall back to the var's own default.
      value = subAppName(def);
      tag = "default";
    } else {
      // 4. blank.
      value = "";
      tag = "blank";
    }
  }

  entries.push({ key, value, tag });
}

if (entries.length === 0) {
  console.error(`✖ No "${MARKER}" entries found in ${IN_PATH}.`);
  process.exit(1);
}

// --- write (atomic, 0600) --------------------------------------------------
const header =
  `# Generated from ${IN_PATH} by scripts/gen-env-prod.mjs.\n` +
  `# Contains production secrets — keep mode 0600, never commit.\n` +
  `# Review every value: any marked [needs edit] below must be filled in.\n\n`;
const body = entries.map((e) => `${e.key}=${e.value}`).join("\n") + "\n";

// Back up an existing output file (kept at 0600; overwritten each run).
if (existsSync(OUT_PATH)) {
  if (existsSync(BAK_PATH)) unlinkSync(BAK_PATH);
  renameSync(OUT_PATH, BAK_PATH);
  chmodSync(BAK_PATH, 0o600);
  console.log(`  backed up existing ${OUT_PATH} -> ${BAK_PATH}`);
}

// Create the temp file 0600 from the start (no world-readable window), then
// atomically rename it over the target.
const tmp = `${OUT_PATH}.tmp`;
const fd = openSync(tmp, "wx", 0o600);
try {
  writeSync(fd, header + body);
  fsyncSync(fd);
} finally {
  closeSync(fd);
}
renameSync(tmp, OUT_PATH);

// --- summary (never prints values) -----------------------------------------
const tagLabel = (e) => (looksPlaceholder(e.value) && e.tag !== "generated" ? "needs edit" : e.tag);
console.log(`\n✓ Wrote ${entries.length} vars to ${OUT_PATH} (mode 0600):`);
for (const e of entries) console.log(`   ${e.key.padEnd(28)} [${tagLabel(e)}]`);
const todo = entries.filter((e) => tagLabel(e) === "needs edit").map((e) => e.key);
if (todo.length) {
  console.log(`\n⚠ Fill in real values before deploying: ${todo.join(", ")}`);
}

// Safety net: warn loudly if the secret files aren't git-ignored.
try {
  const ignored = readFileSync(".gitignore", "utf8");
  const covered = /^\.env\*?/m.test(ignored) || ignored.includes(OUT_PATH);
  if (!covered) {
    console.warn(`\n⚠ ${OUT_PATH}/${BAK_PATH} may NOT be git-ignored — add them to .gitignore.`);
  }
} catch {
  /* no .gitignore — skip the check */
}
