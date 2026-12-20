// Postbuild: give every precached page a revision from its own content.
//
// Run by npm after `npm run build` (the `postbuild` script), so the deploy's
// usual build command runs it too. `next build` bundles the service worker
// BEFORE it prerenders the pages, so the worker cannot hash a page itself.
// This step reads each precached page's prerendered HTML from .next/server/app,
// hashes it with Next's build id taken out (lib/sw/pageRevision.ts), and
// writes the map {route: revision} into public/sw.js in place of the
// placeholder app/sw.ts leaves for it.
//
// It fails the build, loudly, rather than ship a worker with missing or stale
// revisions: no build id, a precached page without HTML (or empty HTML), or a
// placeholder that is not in public/sw.js exactly once.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { pageRevisionsFromHtml } from "../lib/sw/pageRevision.ts";
import { pageRoutesFor } from "../lib/sw/pageRoutes.ts";

export const PLACEHOLDER = "__MIBEBE_PAGE_REVISIONS__";

/** Where `next build` writes a static page's HTML. */
export function htmlPathFor(appDir: string, route: string): string {
  return join(appDir, route === "/" ? "index.html" : `${route.slice(1)}.html`);
}

/** {route: revision} for every route, or an error naming every page it could not read. */
export function computePageRevisions(appDir: string, routes: readonly string[], buildId: string): Record<string, string> {
  if (!buildId.trim()) throw new Error("no build id (.next/BUILD_ID is empty)");
  const missing: string[] = [];
  const pages: { url: string; html: string }[] = [];
  for (const route of routes) {
    const path = htmlPathFor(appDir, route);
    const html = existsSync(path) ? readFileSync(path, "utf8") : "";
    if (!html.trim()) missing.push(`${route} (${path})`);
    else pages.push({ url: route, html });
  }
  if (missing.length > 0) {
    throw new Error(`precached pages without prerendered HTML:\n  ${missing.join("\n  ")}`);
  }
  return Object.fromEntries(pageRevisionsFromHtml(pages, buildId).map(({ url, revision }) => [url, revision]));
}

/** The worker source with the placeholder replaced by the JSON of `revisions`. */
export function injectPageRevisions(source: string, revisions: Record<string, string>): string {
  const literal = new RegExp(`(["'\`])${PLACEHOLDER}\\1`, "g");
  const found = source.match(literal)?.length ?? 0;
  if (found !== 1) {
    throw new Error(`expected the page-revision placeholder exactly once in the worker, found ${found}`);
  }
  // A JS string literal holding the JSON, so the worker's JSON.parse reads it.
  return source.replace(literal, () => JSON.stringify(JSON.stringify(revisions)));
}

/** The precached routes, from the same module the worker uses. */
export function precachedRoutes(root: string): string[] {
  const pregnancy = readFileSync(join(root, "lib", "pregnancy.ts"), "utf8");
  const week = (name: string) => {
    const match = pregnancy.match(new RegExp(`export const ${name} = (\\d+);`));
    if (!match) throw new Error(`${name} not found in lib/pregnancy.ts`);
    return Number(match[1]);
  };
  const index = JSON.parse(readFileSync(join(root, "lib", "articles", "index.json"), "utf8")) as { slug: string }[];
  return pageRoutesFor({ min: week("MIN_WEEK"), max: week("MAX_WEEK") }, index.map((article) => article.slug));
}

export function run(root: string): number {
  const buildIdPath = join(root, ".next", "BUILD_ID");
  const swPath = join(root, "public", "sw.js");
  if (!existsSync(buildIdPath)) throw new Error(`${buildIdPath} not found; did next build run?`);
  if (!existsSync(swPath)) throw new Error(`${swPath} not found; was the service worker built?`);
  const routes = precachedRoutes(root);
  const revisions = computePageRevisions(join(root, ".next", "server", "app"), routes, readFileSync(buildIdPath, "utf8").trim());
  writeFileSync(swPath, injectPageRevisions(readFileSync(swPath, "utf8"), revisions));
  return routes.length;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const count = run(process.cwd());
    console.log(`sw-page-revisions: ${count} precached pages revisioned from their own HTML`);
  } catch (error) {
    console.error(`sw-page-revisions: FAILED — ${(error as Error).message}`);
    console.error("The service worker would ship without per-page revisions; failing the build.");
    process.exit(1);
  }
}
