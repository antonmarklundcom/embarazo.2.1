import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { MAX_WEEK, MIN_WEEK } from "@/lib/pregnancy";
import { WEEKS_AHEAD, upcomingWeekPictureUrls, weekPictureUrls } from "@/lib/sw/weekPictures";

// Plan item 1.1 — cut the install to under 3 MB.
//
// The service worker build writes the precache list into `public/sw.js`. This
// reads it back, sizes every entry from the files the build served it from,
// and fails above the budget or if a social card (`*-og.jpg`) is listed. The
// built half is skipped on a checkout that has not run `npm run build`
// (`public/sw.js` is git-ignored), which is also why it must be run after a
// build to mean anything.

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const SW_FILE = path.join(ROOT, "public", "sw.js");
const PRECACHE_BUDGET_BYTES = 3_000_000;

/** The precache URLs InjectManifest wrote into a built worker. */
function manifestUrls(swSource: string): string[] {
  const urls: string[] = [];
  for (const match of swSource.matchAll(/\{\s*['"]?revision['"]?\s*:\s*(?:'[^']*'|"[^"]*"|null)\s*,\s*['"]?url['"]?\s*:\s*['"]([^'"]+)['"]/g)) {
    urls.push(match[1]!);
  }
  return urls;
}

/** Where on disk the server reads a precache URL from. */
function fileForUrl(url: string, root: string): string {
  const decoded = decodeURIComponent(url);
  return decoded.startsWith("/_next/")
    ? path.join(root, ".next", decoded.slice("/_next/".length))
    : path.join(root, "public", decoded);
}

function precacheProblems(urls: string[], sizeOf: (url: string) => number): string[] {
  const problems: string[] = [];
  const total = urls.reduce((sum, url) => sum + sizeOf(url), 0);
  if (total > PRECACHE_BUDGET_BYTES) problems.push(`precache is ${total} bytes, budget ${PRECACHE_BUDGET_BYTES}`);
  for (const url of urls) if (/-og\.jpg$/i.test(url)) problems.push(`social card in the precache: ${url}`);
  return problems;
}

describe("precache budget check", () => {
  it("reads the entries InjectManifest writes", () => {
    const source = `x=[{'revision':'abc','url':'/_next/static/a.js'},{'revision':null,'url':'/icons/icon-192.png'}];`;
    expect(manifestUrls(source)).toEqual(["/_next/static/a.js", "/icons/icon-192.png"]);
  });

  it("fails above 3,000,000 bytes", () => {
    expect(precacheProblems(["/a", "/b"], () => 1_500_001)).toHaveLength(1);
    expect(precacheProblems(["/a", "/b"], () => 1_500_000)).toEqual([]);
  });

  it("fails on any -og.jpg", () => {
    expect(precacheProblems(["/assets/img/x-og.jpg"], () => 1)).toEqual(["social card in the precache: /assets/img/x-og.jpg"]);
  });

  it("maps encoded chunk paths to the build output", () => {
    expect(fileForUrl("/_next/static/chunks/app/semana/%5Bn%5D/page.js", "/r")).toBe(
      path.join("/r", ".next", "static/chunks/app/semana/[n]/page.js"),
    );
    expect(fileForUrl("/icons/icon-192.png", "/r")).toBe(path.join("/r", "public", "icons/icon-192.png"));
  });
});

describe.skipIf(!existsSync(SW_FILE))("the built service worker (after npm run build)", () => {
  const urls = existsSync(SW_FILE) ? manifestUrls(readFileSync(SW_FILE, "utf8")) : [];
  const sizeOf = (url: string) => statSync(fileForUrl(url, ROOT)).size;

  it("stays under the budget and lists no social card", () => {
    expect(urls.length).toBeGreaterThan(0);
    expect(precacheProblems(urls, sizeOf)).toEqual([]);
  });

  it("leaves pictures and screenshots to the runtime cache", () => {
    expect(urls.filter((url) => url.startsWith("/assets/") || url.startsWith("/screenshots/"))).toEqual([]);
  });

  // The opposite failure: a budget met by dropping what the app needs to start
  // offline is not a budget met.
  it("still installs the app shell, the fonts and the icons", () => {
    expect(urls.some((url) => url.startsWith("/_next/static/chunks/"))).toBe(true);
    expect(urls.some((url) => url.startsWith("/_next/static/css/"))).toBe(true);
    expect(urls).toContain("/fonts/nunito-sans-latin.woff2");
    expect(urls).toContain("/icons/icon-192.png");
    for (const url of urls) expect(existsSync(fileForUrl(url, ROOT)), url).toBe(true);
  });
});

describe("week pictures kept offline", () => {
  it("names only files that exist, for every week", () => {
    for (let week = MIN_WEEK; week <= MAX_WEEK; week++) {
      for (const url of weekPictureUrls(week)) {
        expect(existsSync(path.join(ROOT, "public", url)), url).toBe(true);
      }
    }
  });

  it("covers every week that has a render", () => {
    expect(weekPictureUrls(15)).toEqual([
      "/assets/semanas/bebe-15.webp",
      "/assets/img/bebe-realista-semana-15-640.avif",
      "/assets/img/bebe-realista-semana-15-640.webp",
      "/assets/img/bebe-realista-semana-15-1280.avif",
      "/assets/img/bebe-realista-semana-15-1280.webp",
    ]);
    for (let week = 3; week <= MAX_WEEK; week++) expect(weekPictureUrls(week), String(week)).toHaveLength(5);
  });

  it("is this week and the next two, and nothing past the last week", () => {
    expect(WEEKS_AHEAD).toBe(2);
    const urls = upcomingWeekPictureUrls(20);
    expect(urls.filter((url) => url.startsWith("/assets/semanas/"))).toEqual([
      "/assets/semanas/bebe-20.webp",
      "/assets/semanas/bebe-21.webp",
      "/assets/semanas/bebe-22.webp",
    ]);
    expect(upcomingWeekPictureUrls(MAX_WEEK).filter((url) => url.startsWith("/assets/semanas/"))).toEqual([
      `/assets/semanas/bebe-${MAX_WEEK}.webp`,
    ]);
    expect(upcomingWeekPictureUrls(null)).toEqual([]);
    expect(weekPictureUrls(0)).toEqual([]);
    expect(weekPictureUrls(2.5)).toEqual([]);
  });
});
