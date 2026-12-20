import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ARTICLE_INDEX } from "@/lib/articles/loadIndex";
import { MAX_WEEK, MIN_WEEK } from "@/lib/pregnancy";
import { pageRoutesFor } from "@/lib/sw/pageRoutes";

import {
  PLACEHOLDER,
  computePageRevisions,
  htmlPathFor,
  injectPageRevisions,
  precachedRoutes,
} from "./sw-page-revisions.mts";

// The postbuild step that gives each precached page a revision from its own
// prerendered HTML (plan item 1.4 follow-up).

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fake .next/server/app as `next build` would leave it. */
function fakeBuild(buildId: string, pages: Record<string, string>): string {
  const appDir = mkdtempSync(join(tmpdir(), "sw-pages-"));
  dirs.push(appDir);
  for (const [route, body] of Object.entries(pages)) {
    const path = htmlPathFor(appDir, route);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `<html><script>self.__next_f.push([1,"0:{\\"b\\":\\"${buildId}\\"}"])</script><script src="/_next/static/chunks/app-1.js"></script>${body}</html>`);
  }
  return appDir;
}

const ROUTES = ["/", "/semana/15", "/semana/16", "/emergencia"];
const content = (week15: string) => ({ "/": "Hoy", "/semana/15": week15, "/semana/16": "Semana 16", "/emergencia": "141" });

describe("computePageRevisions", () => {
  it("two builds with one changed page differ in exactly that page's revision", () => {
    const before = computePageRevisions(fakeBuild("BUILD_A", content("Semana 15")), ROUTES, "BUILD_A");
    const after = computePageRevisions(fakeBuild("BUILD_B", content("Semana 15, revisada")), ROUTES, "BUILD_B");
    expect(ROUTES.filter((route) => before[route] !== after[route])).toEqual(["/semana/15"]);
    expect(Object.keys(after).sort()).toEqual([...ROUTES].sort());
  });

  it("fails, naming the page, when a precached page has no HTML", () => {
    const appDir = fakeBuild("BUILD_A", { "/": "Hoy", "/semana/15": "x", "/semana/16": "y" });
    expect(() => computePageRevisions(appDir, ROUTES, "BUILD_A")).toThrow(/\/emergencia/);
  });

  it("fails on an empty page and on a missing build id", () => {
    const appDir = fakeBuild("BUILD_A", { ...content("x"), "/emergencia": "" });
    writeFileSync(htmlPathFor(appDir, "/emergencia"), "   ");
    expect(() => computePageRevisions(appDir, ROUTES, "BUILD_A")).toThrow(/\/emergencia/);
    expect(() => computePageRevisions(fakeBuild("B", content("x")), ROUTES, " ")).toThrow(/build id/);
  });

  it("maps / to index.html and nested routes to their folders", () => {
    expect(htmlPathFor("/app", "/")).toBe(join("/app", "index.html"));
    expect(htmlPathFor("/app", "/guias/parto")).toBe(join("/app", "guias", "parto.html"));
  });
});

describe("injectPageRevisions", () => {
  it("replaces the placeholder with a string the worker's JSON.parse reads back", () => {
    for (const quote of ['"', "'"]) {
      const source = `let a=JSON.parse(${quote}${PLACEHOLDER}${quote});`;
      const out = injectPageRevisions(source, { "/": "abc", "/semana/15": "d\"e" });
      const literal = out.slice("let a=JSON.parse(".length, -2);
      expect(JSON.parse(JSON.parse(literal))).toEqual({ "/": "abc", "/semana/15": "d\"e" });
      expect(out).not.toContain(PLACEHOLDER);
    }
  });

  it("fails unless the placeholder is there exactly once", () => {
    expect(() => injectPageRevisions("no placeholder", {})).toThrow(/found 0/);
    expect(() => injectPageRevisions(`"${PLACEHOLDER}";"${PLACEHOLDER}"`, {})).toThrow(/found 2/);
  });
});

describe("precachedRoutes", () => {
  it("is the same list the worker precaches", () => {
    expect(precachedRoutes(process.cwd())).toEqual(
      pageRoutesFor({ min: MIN_WEEK, max: MAX_WEEK }, ARTICLE_INDEX.map((article) => article.slug)),
    );
  });
});
