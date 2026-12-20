import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { FIXED_PAGE_ROUTES } from "@/lib/sw/pageRoutes";

// K14 — the service worker must never cache a session-scoped response.
//
// The bug this exists to prevent regressing: `defaultCache` from
// @serwist/next has a same-origin `NetworkFirst` rule for `/api/*`, so every
// answer scoped to whoever was signed in was written into the `apis` cache and
// served from it afterwards. Revoke a companion, put the phone in aeroplane
// mode, reload — the week, the due date and the baby's name came straight back
// out. K2's "revocation cuts everything instantly" was true of the server and
// false of the phone.
//
// The fix was two `NetworkOnly` rules in `app/sw.ts`, and its failure mode was
// somebody adding the *next* session-bearing route without adding it to the
// pattern. Plan item 1.5 turned that around: every `/api/v1/` request is
// NetworkOnly unless its path is in `PUBLIC_API`, a short list of answers that
// are the same for everyone. So this test now asserts the default — any API
// path, including one that does not exist yet, is private — and checks the
// public list from the other side: it is pinned, and none of its routes reads
// a session.

const SW = readFileSync(join(process.cwd(), "app", "sw.ts"), "utf8");
const API_ROOT = join(process.cwd(), "app", "api", "v1");

/** Read a regex literal back out of the service worker's source. */
function patternFrom(name: string): RegExp {
  const match = SW.match(
    new RegExp(`export const ${name}\\s*=\\s*(/.*/)\\s*;`),
  );
  if (!match) throw new Error(`${name} is not exported from app/sw.ts`);
  const literal = match[1]!;
  const lastSlash = literal.lastIndexOf("/");
  return new RegExp(literal.slice(1, lastSlash), literal.slice(lastSlash + 1));
}

const SESSION_BEARING_API = patternFrom("SESSION_BEARING_API");
const PUBLIC_API = patternFrom("PUBLIC_API");
const PRIVATE_NAVIGATION = patternFrom("PRIVATE_NAVIGATION");

/** The routes whose answers the worker may keep. Widening it is deliberate. */
const EXPECTED_PUBLIC_ROUTES = [
  "/api/v1/directory",
  "/api/v1/flags",
  "/api/v1/placements",
  "/api/v1/poll/x",
  "/api/v1/preguntas",
];

/** The source of the default rule: same origin, under /api/v1/, not public. */
const DEFAULT_RULE = 'sameOrigin && url.pathname.startsWith("/api/v1/") && !PUBLIC_API.test(url.pathname)';

/** What the worker does with a same-origin GET to `path`, per app/sw.ts. */
function apiHandling(path: string): "network-only" | "public-cache" | "not-api" {
  if (!path.startsWith("/api/v1/")) return "not-api";
  return PUBLIC_API.test(path) ? "public-cache" : "network-only";
}
// The precached pages moved to lib/sw/pageRoutes.ts so the postbuild step can
// read the same list; app/sw.ts must still build its list from it.
const pages = new Set<string>(FIXED_PAGE_ROUTES);
if (!/pageRoutesFor\(/.test(SW)) throw new Error("app/sw.ts no longer builds pageRoutes from lib/sw/pageRoutes.ts");

/** Every `route.ts` under app/api/v1, as the URL path it answers on. */
function apiRoutes(): { path: string; file: string }[] {
  const found: { path: string; file: string }[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        // A dynamic segment stands in for any value it could take.
        walk(full, `${prefix}/${entry.replace(/^\[(\.\.\.)?(.+)\]$/, "x")}`);
      } else if (entry === "route.ts") {
        found.push({ path: prefix, file: full });
      }
    }
  };
  walk(API_ROOT, "/api/v1");
  return found;
}

const ROUTES = apiRoutes();

/**
 * A route is session-bearing if its own source reads the session.
 *
 * Deliberately a property of the code rather than a list kept here: a list
 * would be the thing that goes stale, which is the failure being prevented.
 */
function readsSession(file: string): boolean {
  const source = readFileSync(file, "utf8");
  return /\bgetSession\s*\(/.test(source) || /\brequireAdmin\s*\(/.test(source);
}

describe("the service worker cannot cache a session-scoped response", () => {
  it("found the API routes to check", () => {
    expect(ROUTES.length).toBeGreaterThanOrEqual(10);
  });

  it("makes every API route network-only unless it is on the public list", () => {
    const cached = ROUTES.filter((route) => apiHandling(route.path) !== "network-only")
      .map((route) => route.path)
      .sort();
    expect(
      cached,
      "Only PUBLIC_API routes may be cached. A route on this list that is not " +
        "in EXPECTED_PUBLIC_ROUTES was made public without a decision.",
    ).toEqual(EXPECTED_PUBLIC_ROUTES.filter((path) => ROUTES.some((route) => route.path === path)));
  });

  it("is private by default for a route that does not exist yet", () => {
    // The point of 1.5: nobody has to remember. A new route, with or without
    // a session read, is never cached.
    for (const path of [
      "/api/v1/nuevo",
      "/api/v1/sync/extra",
      "/api/v1/flags/secret",
      "/api/v1/poll",
      "/api/v1/poll/a/b",
      "/api/v1/directorio",
      "/api/v1/flags2",
    ]) {
      expect(apiHandling(path), path).toBe("network-only");
    }
  });

  it("never lists a route that reads a session as public", () => {
    const publicButPrivate = ROUTES.filter(
      (route) => PUBLIC_API.test(route.path) && readsSession(route.file),
    ).map((route) => route.path);
    expect(publicButPrivate, "These read a session and must leave PUBLIC_API.").toEqual([]);
  });

  it("keeps every known session-bearing route network-only", () => {
    const leaking = ROUTES.filter(
      (route) => readsSession(route.file) && apiHandling(route.path) !== "network-only",
    ).map((route) => route.path);
    expect(leaking).toEqual([]);
    // The named list stays as the record of known-private routes.
    for (const route of ROUTES.filter((r) => readsSession(r.file))) {
      expect(SESSION_BEARING_API.test(route.path), route.path).toBe(true);
    }
  });

  it("still caches the public answers the app reads offline", () => {
    // The opposite failure: the directory, placements, flags, public
    // questions and poll results are what work on a bus with no signal.
    // A default that swallowed them would be a quiet offline regression.
    for (const path of EXPECTED_PUBLIC_ROUTES) {
      expect(apiHandling(path), path).toBe("public-cache");
    }
    const publicRule = SW.indexOf("sameOrigin && PUBLIC_API.test(url.pathname)");
    expect(publicRule).toBeGreaterThan(-1);
    expect(SW.slice(publicRule, SW.indexOf("}),", publicRule))).toContain('cacheName: "mibebe-api"');
  });

  it("puts the default rule before the public rule and before defaultCache", () => {
    const defaultRule = SW.indexOf(DEFAULT_RULE);
    const publicRule = SW.indexOf("sameOrigin && PUBLIC_API.test(url.pathname)");
    const fallback = SW.lastIndexOf("...defaultCache");
    expect(defaultRule).toBeGreaterThan(-1);
    expect(defaultRule).toBeLessThan(publicRule);
    expect(defaultRule).toBeLessThan(fallback);
    const handler = SW.slice(defaultRule, SW.indexOf("}", defaultRule));
    expect(handler).toContain("new NetworkOnly()");
  });

  it("covers the pages that render those answers, and only those", () => {
    for (const path of ["/familia", "/cuenta", "/ajustes", "/admin", "/admin/usuarios/abc"]) {
      expect(PRIVATE_NAVIGATION.test(path), path).toBe(true);
    }
    // The 42 week pages and the guías are public content and are precached on
    // purpose. If this ever starts matching them, the app stops working
    // offline, which is most of what it is for.
    for (const path of ["/", "/semana/31", "/guias/parto", "/herramientas/comer", "/emergencia"]) {
      expect(PRIVATE_NAVIGATION.test(path), path).toBe(false);
    }
  });

  it("precaches the safety pages from a cold install", () => {
    // R0-2 found /emergencia and /derechos documented as offline and missing
    // from `pageRoutes`; the two timers and the carné followed. Nothing else
    // pins the list, and dropping one of these is silent until a phone with
    // no signal opens it for the first time. Read back out of the source the
    // same way the patterns above are, and never behind PRIVATE_NAVIGATION.
    for (const path of [
      "/herramientas",
      "/herramientas/resumen",
      "/planeando",
      "/planeando/checklist",
      "/emergencia",
      "/derechos",
      "/herramientas/contracciones",
      "/herramientas/pataditas",
      "/herramientas/carne",
    ]) {
      expect(pages.has(path), path).toBe(true);
      expect(PRIVATE_NAVIGATION.test(path), path).toBe(false);
    }
  });

  it("accounts for every immediate tool page and rejects stale exclusions", () => {
    // Not offline on purpose. Limit the size of every phone's install.
    const excluded = [
      "/herramientas/bebe-ia", // Image generation needs the network.
      "/herramientas/ejercicios", // Optional exercise guide with photos.
      "/herramientas/kegel", // Local timer left out to limit install size.
      "/herramientas/nombres", // Seeded names catalogue left out to limit install size.
      "/herramientas/precios", // Optional price lookup, gated on published data.
      "/herramientas/sueno", // Dexie sleep log left out to limit install size.
    ];
    const root = join(process.cwd(), "app", "(app)", "herramientas");
    const missing = readdirSync(root)
      .filter(name => existsSync(join(root, name, "page.tsx")))
      .map(name => `/herramientas/${name}`)
      .filter(path => !pages.has(path));
    expect(missing.sort()).toEqual(excluded.sort());
  });

  it("puts the NetworkOnly rules before defaultCache", () => {
    // Serwist takes the first matching rule. Below `...defaultCache` these
    // rules are unreachable and the leak is back with the tests still green.
    const first = SW.indexOf("SESSION_BEARING_API.test(url.pathname)");
    const second = SW.indexOf("PRIVATE_NAVIGATION.test(url.pathname)");
    // `lastIndexOf`: the prose above the constants names `...defaultCache`
    // too, and matching the comment would compare the rules against a
    // sentence rather than against the spread that actually follows them.
    const fallback = SW.lastIndexOf("...defaultCache");
    expect(first).toBeGreaterThan(-1);
    expect(second).toBeGreaterThan(-1);
    expect(first).toBeLessThan(fallback);
    expect(second).toBeLessThan(fallback);
  });

  it("never caches a presigned bucket URL, and says so before defaultCache", () => {
    // K4 photo restore GETs a presigned URL on the bucket's origin, and
    // defaultCache's last rule caches every cross-origin GET under
    // `cross-origin`. The NetworkOnly rule has to win that race.
    const rule = SW.indexOf('!sameOrigin && url.searchParams.has("X-Amz-Signature")');
    const fallback = SW.lastIndexOf("...defaultCache");
    expect(rule).toBeGreaterThan(-1);
    expect(rule).toBeLessThan(fallback);
    const handler = SW.slice(rule, SW.indexOf("}", rule));
    expect(handler).toContain("new NetworkOnly()");
  });
});
