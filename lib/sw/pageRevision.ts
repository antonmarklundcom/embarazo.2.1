// Revision for the page routes the service worker precaches by URL.
//
// Serwist treats a precache entry without a revision as "this URL never
// changes": once "/" is in the cache, every later service worker keeps serving
// the HTML from the FIRST install. That HTML names JavaScript chunks which the
// next deploy deletes, so the page never hydrates and the account gate's
// server-rendered "Abriendo tu embarazo…" stays on screen (owner report,
// 17 Oct 2026). Pages therefore carry a revision derived from the build's own
// precache manifest, which includes `/_next/static/<buildId>/…` and every
// chunk hash, so it changes with every build and the pages are fetched again.

export type ManifestEntry = string | { url: string; revision?: string | null };

/** FNV-1a over a list of strings, as a short base-36 string. */
function fnv(texts: Iterable<string>): string {
  let hash = 0x811c9dc5;
  for (const text of texts) {
    for (let i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    hash ^= 0x0a;
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/** FNV-1a over every entry's URL and revision, as a short base-36 string. */
export function pageRevision(entries: readonly ManifestEntry[]): string {
  return fnv(entries.map((entry) => (typeof entry === "string" ? entry : `${entry.url}#${entry.revision ?? ""}`)));
}

/**
 * Plan item 1.4 — a page's revision from its OWN prerendered HTML, so a
 * deploy that leaves a page unchanged does not make every phone download it
 * again. The HTML only exists after `next build` prerenders, which is after
 * the service worker is bundled, so `scripts/sw-page-revisions.mts` runs this
 * as the `postbuild` step and writes the result into public/sw.js.
 *
 * Next writes the build id into every page's flight data; it is taken out
 * before hashing, because a page that differs only by it references the same
 * chunk URLs and shows the same content. Anything else that differs — text, a
 * chunk hash, a stylesheet — changes the revision.
 */
export function htmlRevision(html: string, buildId: string): string {
  return fnv([buildId ? html.split(buildId).join("") : html]);
}

/** Every page with the revision of its own HTML. */
export function pageRevisionsFromHtml(
  pages: readonly { url: string; html: string }[],
  buildId: string,
): { url: string; revision: string }[] {
  return pages.map(({ url, html }) => ({ url, revision: htmlRevision(html, buildId) }));
}

/**
 * Page routes as revisioned precache entries: each page's own content revision
 * when the postbuild step supplied one, else the build-wide revision.
 */
export function revisionedPages(
  routes: readonly string[],
  entries: readonly ManifestEntry[],
  perPage: Readonly<Record<string, string>> | null = null,
): { url: string; revision: string }[] {
  const buildWide = pageRevision(entries);
  return routes.map((url) => {
    const own = perPage?.[url];
    return { url, revision: typeof own === "string" && own.length > 0 ? own : buildWide };
  });
}
