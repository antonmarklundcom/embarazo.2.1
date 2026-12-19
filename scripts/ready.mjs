// `npm run ready` — plan item 1.10 (first half), backlog section 7 D.
//
// "Could this checkout be deployed?", answered without connecting to anything:
// no database, no network, no environment values read. It checks:
//   1. every environment variable a deployment build requires is NAMED in
//      `.env.example`, so whoever sets up hosting can see it;
//   2. the legal pages exist (privacy, terms, and the public account-deletion
//      page Google Play requires);
//   3. `secrets:check` passes.
// Every check runs, so one run lists every problem. Exit code 1 if any fails.
//
// Plain Node ESM, no dependencies.

import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { main as secretsCheck } from "./secrets-check.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * What a configured deployment build refuses to go without
 * (`lib/launchChecks.ts`: the Google login set, and at least one of the two
 * deletion-contact channels) plus the variable that marks a build as a
 * deployment at all. `ready.test.ts` checks this list against that file.
 */
export const REQUIRED_ENV = [
  "NEXT_PUBLIC_APP_URL",
  "DATABASE_URL",
  "AUTH_SECRET",
  "AUTH_GOOGLE_ID",
  "AUTH_GOOGLE_SECRET",
  "NEXT_PUBLIC_SUPPORT_EMAIL",
  "NEXT_PUBLIC_BUSINESS_WHATSAPP",
];

/** The legal pages, by route file. */
export const LEGAL_PAGES = [
  { route: "/privacidad", file: "app/(app)/privacidad/page.tsx" },
  { route: "/terminos", file: "app/(app)/terminos/page.tsx" },
  { route: "/borrar-cuenta", file: "app/borrar-cuenta/page.tsx" },
];

/** Variable names assigned in a dotenv file (`NAME=` at the start of a line). */
export function documentedNames(text) {
  const names = new Set();
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/.exec(line);
    if (match?.[1]) names.add(match[1]);
  }
  return names;
}

/** Problems (strings) with the documented environment. Empty means fine. */
export function checkEnvExample(root = ROOT) {
  const path = join(root, ".env.example");
  if (!existsSync(path)) return [".env.example is missing."];
  const names = documentedNames(readFileSync(path, "utf8"));
  const missing = REQUIRED_ENV.filter((name) => !names.has(name));
  return missing.length ? [`.env.example does not name: ${missing.join(", ")}`] : [];
}

/** Problems (strings) with the legal pages. Empty means fine. */
export function checkLegalPages(root = ROOT) {
  const problems = [];
  for (const page of LEGAL_PAGES) {
    const path = join(root, page.file);
    if (!existsSync(path)) {
      problems.push(`${page.route}: ${page.file} is missing.`);
      continue;
    }
    if (!/export\s+default\b/.test(readFileSync(path, "utf8"))) {
      problems.push(`${page.route}: ${page.file} has no default export, so it renders nothing.`);
    }
  }
  return problems;
}

/** Exit code: 0 ready, 1 not. */
export function main({ root = ROOT, log = console.log, error = console.error, secrets = secretsCheck } = {}) {
  const checks = [
    { name: "environment names in .env.example", run: () => checkEnvExample(root) },
    { name: "legal pages", run: () => checkLegalPages(root) },
    {
      name: "secrets:check",
      run: () => {
        // It prints its own findings (file and line, never the value).
        const code = secrets({ root, log: () => {}, error });
        if (code === 0) return [];
        return [code === 1 ? "possible secrets in tracked files (listed above)" : "could not scan the tracked files"];
      },
    },
  ];

  let failed = 0;
  for (const check of checks) {
    const problems = check.run();
    if (problems.length === 0) {
      log(`PASS  ${check.name}`);
      continue;
    }
    failed += 1;
    error(`FAIL  ${check.name}`);
    for (const problem of problems) error(`      ${problem}`);
  }
  if (failed) {
    error(`ready: ${failed} of ${checks.length} checks failed.`);
    return 1;
  }
  log(`ready: all ${checks.length} checks passed (nothing was connected to).`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main();
}
