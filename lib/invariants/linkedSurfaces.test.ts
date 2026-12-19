import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

// K7 (§7) — "a shipped feature linked from nowhere is a bug."
//
// That sentence is the Fable review's sharpest finding and it was true four
// times over: `/familia` (built in E1, the growth engine, linked from nothing),
// `/herramientas/bebe-ia` (a route, a quota, a consent step, an e2e spec, no
// link), `/preguntas` (precached for offline, linked from one footer), and the
// roadmap card promising "Compartir con tu pareja — Próximamente" while
// `/familia` sat there working.
//
// Nothing in the repo could have caught any of it, because "is there a link to
// this page" is not a question any test was asking. This one asks it, for every
// route in the app, and it will catch the fifth one.

const APP = join(process.cwd(), "app", "(app)");

/** Every route the app shell renders, as a path. */
function routes(): string[] {
  const found: string[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full, `${prefix}/${entry}`);
      else if (entry === "page.tsx" && prefix !== "") found.push(prefix);
    }
  };
  walk(APP, "");
  // Dynamic segments are reached by construction from their index page.
  return found.filter((path) => !path.includes("["));
}

/** Everything under app/ and components/, concatenated. */
function allSource(): string {
  const chunks: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) {
        chunks.push(readFileSync(full, "utf8"));
      }
    }
  };
  walk(join(process.cwd(), "app"));
  walk(join(process.cwd(), "components"));
  return chunks.join("\n");
}

const SOURCE = allSource();
const ROUTES = routes();

// Routes that are deliberately not linked, each with the reason. An entry here
// is a decision; the absence of one is a bug.
const UNLINKED: Record<string, string> = {
  // Night run item 1: the public landing a family invitation's WhatsApp link
  // opens. The link is built in `lib/sharing/inviteLink.ts` (outside this
  // scan) and carries a single-use code; an in-app link without a code could
  // only show "este enlace está incompleto".
  "/cuenta/invitacion": "reached only from the invitation link built in lib/sharing/inviteLink.ts",
  "/privacidad": "linked from the legal footer, which this scan does not model",
  "/terminos": "linked from the legal footer",
  "/conoce": "the public pre-install landing page — reached from outside the app",
  // Found by this test on its first run, and correctly not a bug: the
  // planeando dashboard is what `/` renders when the mode is active
  // (app/(app)/page.tsx), so nobody in that mode ever needs a link to it. The
  // route exists as a direct URL and its own comment says so.
  "/planeando": "rendered inline at / when mode === planeando; direct URL only",
  // Password reset, step 2. Reached only from the link in the email, which is
  // built in `lib/server/passwordReset.ts` (outside the app/ + components/ scan
  // this test walks) and carries a one-time token in its query string. An
  // in-app `<Link>` to it would be a link to a page that can only say
  // "enlace inválido" — worse than no link. Step 1, `/cuenta/olvide`, IS linked
  // from the sign-in form, and that is the reachable entry point.
  "/cuenta/restablecer": "reached only from the emailed reset link, which carries the token",
  // The installed app's "Mi semana" shortcut (app/manifest.webmanifest). It
  // used to pass this scan only because app/sw.ts named it in its precache
  // list; that list now lives in lib/sw/pageRoutes.ts, outside the scan.
  "/semana": "the home-screen shortcut in app/manifest.webmanifest; sends her on to her current week",
};

describe("every screen is reachable from inside the app", () => {
  it("found the routes", () => {
    expect(ROUTES.length).toBeGreaterThanOrEqual(20);
    expect(ROUTES).toContain("/familia");
    expect(ROUTES).toContain("/herramientas/bebe-ia");
    expect(ROUTES).toContain("/preguntas");
  });

  it("is named somewhere else in the app's own source", () => {
    // The check is "the path appears as a string literal somewhere in app/ or
    // components/", not `href="..."`, because half this app's links are
    // data-driven — the tools grid and the bottom nav both map over arrays of
    // `{ href, title }`. Looser than a real reachability graph, and it catches
    // the thing that actually happened four times: a page nobody mentions.
    const orphans = ROUTES.filter((route) => {
      if (route in UNLINKED) return false;
      return !SOURCE.includes(`"${route}"`);
    });

    expect(
      orphans,
      'These pages exist and nothing links to them. "A shipped feature linked ' +
        'from nowhere is a bug" (docs/archive/FABLE-PLAN-2026-08.md §7). Add a link, ' +
        "or add an entry to UNLINKED above saying why this one is different.",
    ).toEqual([]);
  });
});

// Phase 1 "dead ends": a screen whose content is unpublished is linked only
// when it has some. The literal still has to be in the source (the scan above),
// and the tile that carries it has to be gated on the same `PUBLISHED_*`
// collection the route renders, so it comes back the day content is published
// with no other code change.
describe("linked when published", () => {
  const GRID = readFileSync(join(process.cwd(), "app", "(app)", "herramientas", "page.tsx"), "utf8");
  const GATED: Record<string, string> = {
    "/herramientas/comer": "PUBLISHED_FOOD",
    "/herramientas/precios": "PUBLISHED_PRICES",
    "/guias/videos": "PUBLISHED_VIDEOS",
    "/herramientas/ejercicios": "PUBLISHED_EJERCICIOS",
  };

  for (const [route, gate] of Object.entries(GATED)) {
    it(`${route} is linked, and only while ${gate} has entries`, () => {
      expect(ROUTES).toContain(route);
      const at = GRID.indexOf(`"${route}"`);
      expect(at, `the tools grid no longer names ${route}`).toBeGreaterThan(-1);
      // The `published` line of the same tile, before the next tile starts.
      const tile = GRID.slice(at, GRID.indexOf("}", GRID.indexOf("published", at)) + 1);
      expect(tile).toContain(`published: ${gate}.length > 0`);
    });
  }

  it("/herramientas/bebe-ia is linked only while the feature is configured", () => {
    // Not a seed collection: the route answers 404 unless the server's
    // `isConfigured()` (lib/server/aiBaby.ts) says the feature is on, so the
    // tile is gated on that same function, evaluated when the page is built.
    expect(ROUTES).toContain("/herramientas/bebe-ia");
    expect(GRID).toContain('import { isConfigured as isAiBabyConfigured } from "@/lib/server/aiBaby"');
    const at = GRID.indexOf('"/herramientas/bebe-ia"');
    expect(at, "the tools grid no longer names /herramientas/bebe-ia").toBeGreaterThan(-1);
    const tile = GRID.slice(at, GRID.indexOf("}", GRID.indexOf("published", at)) + 1);
    expect(tile).toContain("published: isAiBabyConfigured()");
  });

  // The directory pointers are gated on the same published listings the
  // "Cerca tuyo" tab and `getDirectory()` use, so they return with the first
  // real listing instead of being deleted for good.
  for (const file of [
    "app/(app)/herramientas/dental/page.tsx",
    "app/(app)/planeando/consultar/page.tsx",
    "components/PlaneandoHome.tsx",
    "components/home/NoPregnancyYet.tsx",
  ]) {
    it(`${file} names the directory only while PUBLISHED_DIRECTORY has entries`, () => {
      const source = readFileSync(join(process.cwd(), file), "utf8");
      expect(source).toContain("PUBLISHED_DIRECTORY.length > 0");
      expect(source).toMatch(/"\/directorio"|el directorio/);
    });
  }

  it("keeps no 'Pronto' tile in the grid", () => {
    expect(GRID).not.toContain("Pronto");
    expect(GRID).not.toContain("locked");
  });
});

describe("the roadmap does not promise what the app already does", () => {
  const ROADMAP = readFileSync(
    join(process.cwd(), "components", "RoadmapSection.tsx"),
    "utf8",
  );
  const items = ROADMAP.slice(ROADMAP.indexOf("const ITEMS"), ROADMAP.indexOf("export function"));

  it("no longer offers sharing with a partner as 'próximamente'", () => {
    // It shipped in E1. A "próximamente" badge on a working feature is how a
    // user decides to stop looking for it.
    expect(items).not.toContain("Compartir con tu pareja");
    expect(items).not.toContain("pareja");
  });

  it("no longer offers an open community", () => {
    // §5 D5 scoped community to curated Q&A. Leaving this up would promise a
    // forum nobody intends to build.
    expect(items).not.toContain("Comunidad de mamás");
  });
});
