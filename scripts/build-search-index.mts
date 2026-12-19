import { readFileSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { join } from "node:path";

import { buildSearchIndex, serializeSearchIndex } from "../lib/search/buildIndex.ts";
import { publishedOnly } from "../lib/seed/gate.ts";

// `lib/weeks.ts` → `lib/pregnancy.ts` imports its neighbours without an
// extension, which the bundler resolves and plain Node does not. This hook
// retries an unresolved relative import with `.ts`, for this script only.
register(`data:text/javascript,${encodeURIComponent(`
export async function resolve(specifier, context, next) {
  try { return await next(specifier, context); }
  catch (error) {
    if (error && error.code === "ERR_MODULE_NOT_FOUND" && /^\\.\\.?\\//.test(specifier) && !/\\.[cm]?[jt]s$/.test(specifier)) {
      return next(specifier + ".ts", context);
    }
    throw error;
  }
}`)}`);
const { WEEKS } = await import("../lib/weeks.ts");

// Plan item 4.4 — write `public/search-index.json` for the offline search.
//
// Run by `prebuild` after the article index. Committed, like
// `lib/articles/index.json`, and `lib/search/buildIndex.test.ts` rebuilds it
// from the app's own loaders and fails on any drift, which is also what
// proves it holds only what the pages show. It writes only on a change.
//
// The raw JSON is read directly (not through `lib/seed/*` loaders) for the
// same reason as `build-article-index.mts`: plain Node cannot import JSON the
// way the bundler does. The gates are the ones those loaders apply.

const root = process.cwd();
const OUT = join(root, "public", "search-index.json");
const read = (file: string) => JSON.parse(readFileSync(join(root, "lib", "seed", file), "utf8")) as unknown[];

type Band = { fromWeek: number; toWeek: number; vos: string };
const bands = publishedOnly(read("perspectives.json") as Band[]);
// Same choice as `selectBand` in lib/seed/perspectives.ts: the narrowest band.
const vosFor = (week: number): string | null => {
  let best: Band | null = null;
  for (const band of bands) {
    if (week < band.fromWeek || week > band.toWeek) continue;
    if (best === null || band.toWeek - band.fromWeek < best.toWeek - best.fromWeek) best = band;
  }
  return best?.vos ?? null;
};

const index = buildSearchIndex({
  articles: read("articles.json") as { slug: string; title: string; html: string }[],
  faq: read("faq.json") as { id: string; question: string; answer: string }[],
  weeks: WEEKS,
  vosFor,
});
const next = serializeSearchIndex(index);

let current = "";
try {
  current = readFileSync(OUT, "utf8");
} catch {
  // First run.
}
const bytes = Buffer.byteLength(next);
if (current === next) {
  console.log(`✓ Índice de búsqueda al día (${index.entries.length} entradas, ${bytes} bytes).`);
} else {
  writeFileSync(OUT, next, "utf8");
  console.log(`✓ Índice de búsqueda regenerado (${index.entries.length} entradas, ${bytes} bytes).`);
}
