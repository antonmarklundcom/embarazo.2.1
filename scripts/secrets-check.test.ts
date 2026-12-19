import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ALLOW_MARKER, formatHits, main, scanText } from "./secrets-check.mjs";

// Plan item 1.10 — `npm run secrets:check`.
//
// Every fake key below is assembled from pieces at run time, so this file does
// not itself contain anything key-shaped and the scanner passes over it.
const j = (...parts: string[]) => parts.join("");

const FAKES: Array<[string, string]> = [
  ["private key block", j("-----BEGIN ", "RSA PRIVATE KEY-----")],
  ["AWS access key id", j("AKIA", "Z7QK3M9TXW2RB5NV")],
  ["GitHub token", j("ghp_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8")],
  ["Google API key", j("AIza", "SyD3fK9mQ2xV7bN1cL5pR8tW0yZ4hJ6gE2a")],
  ["Google OAuth client secret", j("GOCSPX-", "q8Lr2Mz5Kp1Xw7Vn4Bt9Hd3J")],
  ["Slack token", j("xoxb-", "1234567890-abcdefghij")],
  ["Stripe live key", j("sk_live_", "4eC39HqLyjWDarjtT1zdp7dc")],
  ["Anthropic API key", j("sk-ant-", "api03-q8Lr2Mz5Kp1Xw7Vn4Bt9Hd3J")],
  ["Resend API key", j("re_", "Ab12Cd34", "_", "Q8Lr2Mz5Kp1Xw7Vn4Bt9Hd")],
  ["JSON web token", j("eyJ", "hbGciOiJIUzI1NiJ9", ".", "eyJ", "zdWIiOiIxMjM0NTY3ODkwIn0", ".", "dozjgNryP4J3jVmNHl0w5N")],
  ["password in a connection URL", j("mysql://mibebe_app:", "Hq7vT2pLx9", "@db.internal:3306/mibebe")],
  ["secret-named setting with a value", j("AUTH_", "SECRET=", "pZ3vK8qL1mX7wN4bT9cR2hJ6")],
];

describe("what secrets:check flags", () => {
  it.each(FAKES)("%s", (kind, value) => {
    expect(scanText(`const x = "${value}";`)).toEqual([{ line: 1, kind }]);
  });

  it("reports the right line", () => {
    const text = ["one", "two", `three ${FAKES[1]![1]}`].join("\n");
    expect(scanText(text)).toEqual([{ line: 3, kind: "AWS access key id" }]);
  });
});

describe("what secrets:check leaves alone (opposite failure)", () => {
  it.each([
    ["the .env.example placeholder URL", "DATABASE_URL=  # mysql://user:pass@host:3306/dbname"],
    ["a test URL with a placeholder password", 'DATABASE_URL: "mysql://user:pass@127.0.0.1:3306/test"'],
    ["an empty documented setting", "AUTH_SECRET=                             # openssl rand -base64 32"],
    ["an empty setting in JSON", '"GEMINI_API_KEY": ""'],
    ["reading a setting from the environment", "const key = process.env.GEMINI_API_KEY;"],
    ["a value that says it is not real", j('process.env.AUTH_', 'SECRET = "test-only-secret-for-the-suite"')],
    ["a lockfile integrity hash", '"integrity": "sha512-Zw2pQ0x5kB7mN1vR3tY6uI8oP4aS9dF2gH5jK7lZ0xC3vB6nM8qW1eR4tY7uI0oP3aS6dF9gH2jK5lZ8xC1vB4nM7qA=="'],
    ["a commit id", "3a9f1e1c0b7d4e2f8a6b5c4d3e2f1a0b9c8d7e6f"],
    ["a uuid", "f47ac10b-58cc-4372-a567-0e02b2c3d479"],
    ["a redacted value", j("AUTH_", "SECRET=xxxxxxxxxxxxxxxxxxxxxxxx")],
  ])("%s", (_name, line) => {
    expect(scanText(line)).toEqual([]);
  });

  it("skips a line that carries the allow marker", () => {
    expect(scanText(`${FAKES[1]![1]} // ${ALLOW_MARKER}`)).toEqual([]);
  });
});

describe("the report never contains the value", () => {
  it("formats file, line and kind only", () => {
    expect(formatHits([{ file: "lib/x.ts", line: 4, kind: "AWS access key id" }])).toEqual(["lib/x.ts:4  AWS access key id"]);
  });

  let repo = "";
  afterEach(() => { if (repo) rmSync(repo, { recursive: true, force: true }); repo = ""; });

  function gitRepo(files: Record<string, string | Buffer>, tracked: string[]): string {
    repo = mkdtempSync(join(tmpdir(), "secrets-check-"));
    execFileSync("git", ["init", "-q"], { cwd: repo });
    for (const [name, content] of Object.entries(files)) writeFileSync(join(repo, name), content);
    execFileSync("git", ["add", "--", ...tracked], { cwd: repo });
    return repo;
  }

  it("fails on a tracked key and prints where, not what", () => {
    const key = FAKES[2]![1];
    const root = gitRepo({ "config.ts": `export const token = "${key}";\n` }, ["config.ts"]);
    const out: string[] = [];
    const code = main({ root, log: (line: string) => out.push(line), error: (line: string) => out.push(line) });
    expect(code).toBe(1);
    expect(out.join("\n")).toContain("config.ts:1  GitHub token");
    // Not the key, and not any 8-character piece of it.
    for (let i = 0; i + 8 <= key.length; i += 1) expect(out.join("\n")).not.toContain(key.slice(i, i + 8));
  });

  it("scans only tracked text files", () => {
    const key = FAKES[1]![1];
    const root = gitRepo({
      "clean.ts": "export const x = 1;\n",
      "untracked.ts": `const k = "${key}";\n`,
      "image.png": Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]), Buffer.from(key)]),
    }, ["clean.ts", "image.png"]);
    const out: string[] = [];
    expect(main({ root, log: (line: string) => out.push(line), error: (line: string) => out.push(line) })).toBe(0);
    expect(out.join("\n")).toContain("2 tracked files");
  });

  it("says it could not scan outside a git checkout, and does not pass", () => {
    repo = mkdtempSync(join(tmpdir(), "secrets-check-nogit-"));
    const out: string[] = [];
    expect(main({ root: repo, log: () => {}, error: (line: string) => out.push(line) })).toBe(2);
    expect(out.join("\n")).toContain("could not list tracked files");
  });

  it("passes on this repository as it stands", () => {
    expect(main({ log: () => {}, error: () => {} })).toBe(0);
  });
});
