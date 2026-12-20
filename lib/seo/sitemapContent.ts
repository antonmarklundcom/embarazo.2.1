// Plan item 4.7 — pages listed in the sitemap only once they show something.
//
// `/directorio`, `/eventos` and `/recomendados` are public, but today each one
// renders its empty state: no published listing, no published event, and the
// recomendados switch is off. A crawler sent to three empty pages learns that
// the app is thin. Each comes back by itself when its own gate opens, with no
// code change: the same `PUBLISHED_*` export (and, for recomendados, the same
// flag) its page renders through.

export interface ContentPresence {
  /** `PUBLISHED_DIRECTORY` (what `/api/v1/directory` serves) has an entry. */
  directory: boolean;
  /** `PUBLISHED_EVENTS` has an entry. */
  events: boolean;
  /** `PUBLISHED_RECOMENDADOS` has an entry AND the `recomendados` flag is on. */
  recomendados: boolean;
}

/** The content-gated paths to list, in sitemap order. */
export function contentSitemapPaths(has: ContentPresence): string[] {
  return [
    ...(has.directory ? ["/directorio"] : []),
    ...(has.recomendados ? ["/recomendados"] : []),
    ...(has.events ? ["/eventos"] : []),
  ];
}
