// Plan item 4.4 — matching and ranking for the offline search.
//
// PRIVACY: everything here runs on the phone, over an index that was fetched
// once as a static file (`/search-index.json`, the same for everyone). What
// she types is never sent anywhere: no server route, no query string, no
// counter, no log. `e2e/offline-search.spec.ts` checks that typing makes no
// request at all. Keep it that way: a "search analytics" call here would turn
// the most private question of her week into data.
//
// Loaded with a dynamic import only when she opens search, so none of this is
// in the first screen's JavaScript.
import type { SearchEntry, SearchIndexFile } from "./buildIndex";

/** The static index file (public/search-index.json). Cached by the worker on first use. */
export const SEARCH_INDEX_URL = "/search-index.json";

/** Lowercase, accents and punctuation removed: "Náuseas, ¿y?" → "nauseas y". */
export function fold(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const VOWELS = new Set(["a", "e", "i", "o", "u"]);

/**
 * A rough Spanish singular, applied the same way to the text and the query so
 * both sides meet: "náuseas" and "nausea", "controles" and "control", "meses"
 * and "mes", "bebés" and "bebé" all reduce to one form.
 */
export function stem(token: string): string {
  let word = token;
  if (word.length > 3 && word.endsWith("s")) word = word.slice(0, -1);
  if (word.length > 3 && word.endsWith("e") && !VOWELS.has(word.at(-2)!)) word = word.slice(0, -1);
  return word;
}

export function terms(text: string): string[] {
  const folded = fold(text);
  return folded ? folded.split(" ").map(stem) : [];
}

export interface PreparedEntry {
  entry: SearchEntry;
  title: string[];
  body: string[];
  sentences: { text: string; terms: string[] }[];
}

export function prepare(index: SearchIndexFile): PreparedEntry[] {
  return index.entries.map((entry) => ({
    entry,
    title: terms(entry.t),
    body: terms(entry.b),
    sentences: entry.b.split(/(?<=[.!?])\s+/).map((text) => ({ text, terms: terms(text) })),
  }));
}

export interface SearchHit {
  entry: SearchEntry;
  score: number;
  /** A sentence from the page that contains the first word searched. */
  snippet: string;
}

export const MIN_QUERY_LENGTH = 2;
const SNIPPET_MAX = 180;

function termScore(term: string, words: readonly string[], exact: number, prefix: number): number {
  let best = 0;
  for (const word of words) {
    if (word === term) return exact;
    if (best < prefix && word.startsWith(term)) best = prefix;
  }
  return best;
}

function snippetFor(prepared: PreparedEntry, queryTerms: readonly string[]): string {
  const hit = prepared.sentences.find((sentence) =>
    queryTerms.some((term) => sentence.terms.some((word) => word.startsWith(term))));
  const text = hit?.text ?? prepared.entry.b;
  return text.length > SNIPPET_MAX ? `${text.slice(0, SNIPPET_MAX - 1).trimEnd()}…` : text;
}

/**
 * Every word she typed must appear (as a word or the start of one) in the
 * title or the text. Title matches rank above text matches, whole words
 * above word starts. Ties keep the index order: guides, weeks, then FAQ.
 */
export function search(prepared: readonly PreparedEntry[], query: string, limit = 20): SearchHit[] {
  if (fold(query).replace(/ /g, "").length < MIN_QUERY_LENGTH) return [];
  const queryTerms = [...new Set(terms(query))];
  const hits: SearchHit[] = [];
  for (const item of prepared) {
    let score = 0;
    let all = true;
    for (const term of queryTerms) {
      const value = Math.max(termScore(term, item.title, 6, 4), termScore(term, item.body, 2, 1));
      if (value === 0) { all = false; break; }
      score += value;
    }
    if (all) hits.push({ entry: item.entry, score, snippet: snippetFor(item, queryTerms) });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}
