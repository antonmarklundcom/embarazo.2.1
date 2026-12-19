import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  LEGAL_PAGES, REQUIRED_ENV, checkEnvExample, checkLegalPages, documentedNames, main,
} from "./ready.mjs";

// Plan item 1.10 — `npm run ready`, checked without connecting to anything.

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function fixture(files: Record<string, string>): string {
  dir = mkdtempSync(join(tmpdir(), "ready-"));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

const PAGE = "export default function Page() { return null; }\n";
const allPages = Object.fromEntries(LEGAL_PAGES.map((page) => [page.file, PAGE]));
const allNames = REQUIRED_ENV.map((name) => `${name}=`).join("\n");

describe("the required list follows the build's launch checks", () => {
  it("names every variable lib/launchChecks.ts refuses a deployment without", () => {
    const source = readFileSync(join(process.cwd(), "lib/launchChecks.ts"), "utf8");
    const auth = /const requiredAuth = \[([^\]]+)\]/.exec(source)?.[1] ?? "";
    const names = [...auth.matchAll(/"([A-Z0-9_]+)"/g)].map((match) => match[1]);
    expect(names.length).toBeGreaterThan(0);
    for (const name of [...names, "NEXT_PUBLIC_APP_URL", "NEXT_PUBLIC_SUPPORT_EMAIL", "NEXT_PUBLIC_BUSINESS_WHATSAPP"]) {
      expect(REQUIRED_ENV).toContain(name);
    }
  });
});

describe(".env.example names", () => {
  it("reads assigned names, not comments", () => {
    expect([...documentedNames("A=1\n  B=\n# C=3\nexport D=x\nlower=1\nE = 2")]).toEqual(["A", "B", "D", "E"]);
  });

  it("fails and lists a required name that is missing", () => {
    const root = fixture({ ".env.example": REQUIRED_ENV.filter((name) => name !== "AUTH_SECRET").map((n) => `${n}=`).join("\n") });
    expect(checkEnvExample(root)).toEqual([".env.example does not name: AUTH_SECRET"]);
  });

  it("treats a commented-out name as missing", () => {
    const root = fixture({ ".env.example": `${allNames.replace("DATABASE_URL=", "# DATABASE_URL=")}` });
    expect(checkEnvExample(root)).toEqual([".env.example does not name: DATABASE_URL"]);
  });

  it("passes with every name present and every value empty (opposite failure)", () => {
    expect(checkEnvExample(fixture({ ".env.example": allNames }))).toEqual([]);
  });

  it("fails when the file is missing", () => {
    expect(checkEnvExample(fixture({}))).toEqual([".env.example is missing."]);
  });
});

describe("legal pages", () => {
  it("passes when every page exists and renders", () => {
    expect(checkLegalPages(fixture(allPages))).toEqual([]);
  });

  it("fails on a missing page and on one that renders nothing", () => {
    const [privacy, terms] = LEGAL_PAGES;
    const files: Record<string, string> = { ...allPages, [terms!.file]: "export const x = 1;\n" };
    delete files[privacy!.file];
    expect(checkLegalPages(fixture(files))).toEqual([
      `${privacy!.route}: ${privacy!.file} is missing.`,
      `${terms!.route}: ${terms!.file} has no default export, so it renders nothing.`,
    ]);
  });

  it("finds this repository's real pages", () => {
    expect(checkLegalPages()).toEqual([]);
  });
});

describe("npm run ready", () => {
  it("passes on this repository, reads no secret values and connects to nothing", () => {
    const sentinel = "sentinel-value-that-must-not-be-printed";
    vi.stubEnv("AUTH_SECRET", sentinel);
    const fetch = vi.fn(() => { throw new Error("no network"); });
    vi.stubGlobal("fetch", fetch);
    const out: string[] = [];
    expect(main({ log: (line: string) => out.push(line), error: (line: string) => out.push(line) })).toBe(0);
    expect(out.join("\n")).not.toContain(sentinel);
    expect(fetch).not.toHaveBeenCalled();
    expect(out).toContain("PASS  secrets:check");
  });

  it("runs every check and lists every failure", () => {
    const root = fixture({ ".env.example": "DATABASE_URL=\n" });
    const out: string[] = [];
    const code = main({ root, log: (line: string) => out.push(line), error: (line: string) => out.push(line), secrets: () => 1 });
    expect(code).toBe(1);
    expect(out).toContain("FAIL  environment names in .env.example");
    expect(out).toContain("FAIL  legal pages");
    expect(out).toContain("FAIL  secrets:check");
    expect(out).toContain("ready: 3 of 3 checks failed.");
  });

  it("fails when secrets:check cannot scan, rather than passing", () => {
    const root = fixture({ ".env.example": allNames, ...allPages });
    const out: string[] = [];
    expect(main({ root, log: (line: string) => out.push(line), error: (line: string) => out.push(line), secrets: () => 2 })).toBe(1);
    expect(out).toContain("      could not scan the tracked files");
    expect(out).toContain("PASS  legal pages");
  });
});
