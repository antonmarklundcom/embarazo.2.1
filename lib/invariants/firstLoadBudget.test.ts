import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

// Plan item 1.10 — a first-load script budget, checked by `npm run verify`
// right after the build (MIBEBE_CHECK_BUILD=1; skipped in a plain `npm test`,
// where the .next folder may be from an older build).
//
// What is measured: every JavaScript file the browser must load to show Hoy
// (`/`) — the root layout's, the (app) layout's and the page's chunks from
// `.next/app-build-manifest.json`, each counted once — gzipped, in bytes. It
// is a little higher than the "First Load JS" column `next build` prints,
// which leaves some runtime files out; the point is the trend, on one ruler.
//
// The budget sits just above today's figure (290,322 bytes on 19 December
// 2026), so growth fails the gate. Plan item 1.9 should lower both; lower the
// budget with it, never raise it without a reason in the commit.

export const FIRST_LOAD_BUDGET_BYTES = 300_000;
const ROUTE_ENTRIES = ["/layout", "/(app)/layout", "/(app)/page"];

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const MANIFEST = path.join(ROOT, ".next", "app-build-manifest.json");
const CHECK_BUILD = process.env.MIBEBE_CHECK_BUILD === "1";

/** The distinct JavaScript files behind `entries`, from an app-build-manifest. */
export function firstLoadFiles(pages: Record<string, string[]>, entries: readonly string[]): string[] {
  const files = new Set<string>();
  for (const entry of entries) {
    const list = pages[entry];
    if (!list) throw new Error(`${entry} is not in the app build manifest`);
    for (const file of list) if (file.endsWith(".js")) files.add(file);
  }
  return [...files];
}

describe("first-load script budget", () => {
  it("counts each shared file once and only JavaScript", () => {
    expect(firstLoadFiles({ a: ["x.js", "y.css"], b: ["x.js", "z.js"] }, ["a", "b"]).sort()).toEqual(["x.js", "z.js"]);
    expect(() => firstLoadFiles({}, ["/(app)/page"])).toThrow(/not in the app build manifest/);
  });
});

describe.skipIf(!CHECK_BUILD)("the built Hoy screen (npm run verify, after the build)", () => {
  it(`loads at most ${FIRST_LOAD_BUDGET_BYTES} gzipped bytes of JavaScript`, () => {
    expect(existsSync(MANIFEST), `${MANIFEST} — run npm run build first`).toBe(true);
    const pages = (JSON.parse(readFileSync(MANIFEST, "utf8")) as { pages: Record<string, string[]> }).pages;
    const files = firstLoadFiles(pages, ROUTE_ENTRIES);
    const bytes = files.reduce((sum, file) => sum + gzipSync(readFileSync(path.join(ROOT, ".next", file))).length, 0);
    console.log(`first-load JS for /: ${files.length} files, ${bytes} gzipped bytes (budget ${FIRST_LOAD_BUDGET_BYTES})`);
    expect(files.length).toBeGreaterThan(0);
    expect(bytes).toBeLessThanOrEqual(FIRST_LOAD_BUDGET_BYTES);
  });
});
