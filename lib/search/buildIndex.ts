// Plan item 4.4 — the offline search index, built from content already in git.
//
// `scripts/build-search-index.mts` (run by `prebuild`) calls this with the raw
// seed files and writes `public/search-index.json`. `buildIndex.test.ts` calls
// it again with the app's OWN loaders (`ARTICLES`, `PUBLISHED_FAQ`,
// `perspectivesFor`, `WEEKS`) and fails if the committed file differs, so the
// index can only ever hold what the guide, week and FAQ pages already show.
//
// What is deliberately NOT here: the obstetra notes (hidden until a clinical
// reviewer signs their exact text in `lib/seed/approvals.json`, and never on
// these pages), the food lookup and insights (same gate), placeholder entries
// (`publishedOnly`), the partner/family lines of a week band (only "Vos" is on
// the week page), and anything behind a runtime flag. A new source added here
// must pass the same gate its page uses.
//
// Imports are extension-qualified: the generator runs under plain Node.
import { publishedOnly } from "../seed/gate.ts";

export type SearchKind = "semana" | "guia" | "faq";

export interface SearchEntry {
  /** What kind of page the result opens. */
  k: SearchKind;
  /** Title as she sees it on the page. */
  t: string;
  /** The existing page it links to. */
  u: string;
  /** Plain visible text of the page section searched and quoted. */
  b: string;
}

export interface SearchIndexFile {
  v: 1;
  entries: SearchEntry[];
}

export interface SearchIndexInput {
  articles: readonly { slug: string; title: string; html: string }[];
  faq: readonly { id: string; question: string; answer: string }[];
  weeks: readonly { week: number; milestone: string; tip: string }[];
  /** The "Vos" band shown on a week page, or null (already gated). */
  vosFor: (week: number) => string | null;
}

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", laquo: "«", raquo: "»",
};

/** Visible text of an article body: tags dropped, entities decoded, spaces collapsed. */
export function plainText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&([a-z]+);/gi, (match, name: string) => ENTITIES[name.toLowerCase()] ?? match)
    .replace(/\s+/g, " ")
    .replace(/ ([,.;:!?)»])/g, "$1")
    .trim();
}

export function buildSearchIndex(input: SearchIndexInput): SearchIndexFile {
  const weeks: SearchEntry[] = [...input.weeks]
    .sort((a, b) => a.week - b.week)
    .map((week) => ({
      k: "semana",
      t: `Semana ${week.week}`,
      u: `/semana/${week.week}`,
      b: [week.milestone, input.vosFor(week.week), week.tip].filter(Boolean).join(" "),
    }));
  const guides: SearchEntry[] = input.articles.map((article) => ({
    k: "guia",
    t: article.title,
    u: `/guias/${article.slug}`,
    b: plainText(article.html),
  }));
  const faq: SearchEntry[] = publishedOnly(input.faq).map((entry) => ({
    k: "faq",
    t: entry.question,
    u: "/preguntas",
    b: entry.answer,
  }));
  return { v: 1, entries: [...guides, ...weeks, ...faq] };
}

/** The file as written to disk: stable, one entry per line, so diffs stay readable. */
export function serializeSearchIndex(index: SearchIndexFile): string {
  return `{"v":${index.v},"entries":[\n${index.entries.map((entry) => JSON.stringify(entry)).join(",\n")}\n]}\n`;
}
