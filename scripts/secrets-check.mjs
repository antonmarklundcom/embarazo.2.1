// `npm run secrets:check` — plan item 1.10 (first half), backlog section 7 D.
//
// Scans every file git tracks for things that look like keys, tokens, private
// keys or credentials inside URLs, and fails on a hit. It prints the file, the
// line and the KIND of match, never the matched text: a check that echoed a
// leaked key into a terminal, a CI log or a report would leak it a second time.
//
// Deliberately high-signal patterns (a provider's documented prefix, a PEM
// header, a password inside a connection string) rather than "any long random
// string": a check that cries wolf on every lockfile hash gets switched off.
// Placeholders such as `mysql://user:pass@host` are allowed. A line that must
// keep something key-shaped (a documented example) can carry the marker
// `secrets-check: allow`, which is visible in review.
//
// Plain Node ESM, no dependencies. Reads files only; connects to nothing.

import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const ALLOW_MARKER = "secrets-check: allow";

/** Larger files are not text anyone typed a key into (images, bundles). */
const MAX_BYTES = 2 * 1024 * 1024;

/** Passwords that are obviously not real, in a `scheme://user:password@host` URL. */
const PLACEHOLDER_PASSWORDS = new Set([
  "pass", "password", "passwd", "secret", "changeme", "change-me", "example",
  "xxx", "xxxx", "xxxxxx", "***", "test", "root", "mibebe", "user", "pw",
]);

function placeholderPassword(password) {
  const value = password.toLowerCase();
  return PLACEHOLDER_PASSWORDS.has(value) || /^[x*.]+$/.test(value) ||
    value.includes("${") || value.startsWith("<") || value.startsWith("$") || value.startsWith("%");
}

/**
 * What a secret looks like. `kind` is what the report prints instead of the
 * value. `accept` (optional) gets the match and returns false for a match that
 * is a known placeholder.
 */
export const PATTERNS = [
  { kind: "private key block", re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/ },
  { kind: "AWS access key id", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { kind: "GitHub token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/ },
  { kind: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { kind: "Google OAuth client secret", re: /\bGOCSPX-[A-Za-z0-9_-]{20,}/ },
  { kind: "Slack token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { kind: "Stripe live key", re: /\b(?:sk|rk)_live_[0-9A-Za-z]{20,}/ },
  { kind: "Anthropic API key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { kind: "OpenAI API key", re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}T3BlbkFJ[A-Za-z0-9_-]{10,}|\bsk-proj-[A-Za-z0-9_-]{40,}/ },
  { kind: "Resend API key", re: /\bre_[A-Za-z0-9]{8}_[A-Za-z0-9]{20,}\b/ },
  { kind: "JSON web token", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  {
    kind: "password in a connection URL",
    re: /\b(?:mysql|mariadb|postgres(?:ql)?|mongodb(?:\+srv)?|redis|rediss|amqps?):\/\/[^\s:/@"'`]+:([^\s@/"'`]+)@/,
    accept: (match) => !placeholderPassword(match[1] ?? ""),
  },
  {
    // `AUTH_SECRET=…`, `"GEMINI_API_KEY": "…"`: a secret-named setting with a
    // long literal value. Empty values (as in .env.example) never match, and
    // neither does a value that says it is not real ("test-only-secret-…").
    kind: "secret-named setting with a value",
    re: /\b[A-Z][A-Z0-9_]*(?:SECRET|TOKEN|API_KEY|PRIVATE_KEY|PASSWORD|ACCESS_KEY)\b["']?\s*[:=]\s*["']?([A-Za-z0-9+/_\-.=]{20,})/,
    accept: (match) => {
      const value = match[1] ?? "";
      return !/^(?:process|import|env|true|false|undefined|null)\b/.test(value) &&
        !/^[x*.]+$/i.test(value) &&
        !/test|example|fake|dummy|placeholder|sample/i.test(value);
    },
  },
];

/** The hits in one file's text: `{ line, kind }`, never the value. */
export function scanText(text) {
  const hits = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    if (line.includes(ALLOW_MARKER)) return;
    for (const pattern of PATTERNS) {
      const match = pattern.re.exec(line);
      if (match && (!pattern.accept || pattern.accept(match))) {
        hits.push({ line: index + 1, kind: pattern.kind });
      }
    }
  });
  return hits;
}

function looksBinary(buffer) {
  const head = buffer.subarray(0, 8000);
  return head.includes(0);
}

/** Every tracked file, relative to `root`. Throws if git cannot list them. */
export function trackedFiles(root = ROOT) {
  const result = spawnSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ls-files failed (${result.error?.message ?? `exit ${result.status}`})`);
  }
  return result.stdout.split("\0").filter(Boolean);
}

/**
 * Scan `files` (relative to `root`). Returns hits as `{ file, line, kind }`.
 * A file that is gone (deleted but not yet committed), binary or huge is skipped.
 */
export function scanFiles(files, root = ROOT, read = (path) => readFileSync(path)) {
  const hits = [];
  for (const file of files) {
    const path = join(root, file);
    let buffer;
    try {
      if (statSync(path).size > MAX_BYTES) continue;
      buffer = read(path);
    } catch {
      continue;
    }
    if (looksBinary(buffer)) continue;
    for (const hit of scanText(buffer.toString("utf8"))) hits.push({ file, ...hit });
  }
  return hits;
}

/** Report lines. File, line and kind only; the matched text is never included. */
export function formatHits(hits) {
  return hits.map((hit) => `${hit.file}:${hit.line}  ${hit.kind}`);
}

/** Exit code: 0 clean, 1 a hit, 2 could not scan. */
export function main({ root = ROOT, log = console.log, error = console.error } = {}) {
  let files;
  try {
    files = trackedFiles(root);
  } catch (err) {
    error(`secrets:check could not list tracked files: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  const hits = scanFiles(files, root);
  if (hits.length === 0) {
    log(`secrets:check OK: ${files.length} tracked files, nothing that looks like a key or token.`);
    return 0;
  }
  error(`secrets:check FAILED: ${hits.length} possible secret(s). Values are not shown.`);
  for (const line of formatHits(hits)) error(`  ${line}`);
  error(
    "Remove the value (rotate it if it was real) and read it from the environment instead. " +
      `A documented placeholder that must stay can carry the marker "${ALLOW_MARKER}".`,
  );
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main();
}
