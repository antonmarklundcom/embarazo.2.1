"use client";

import { useEffect, useId, useMemo, useState } from "react";
import { SEARCH_COPY } from "@/lib/i18n/es-PY/busqueda";
import { MIN_QUERY_LENGTH, SEARCH_INDEX_URL, fold, prepare, search, type PreparedEntry } from "@/lib/search/query";

// Plan item 4.4 — the offline search panel.
//
// PRIVACY: the only request is one GET of the static index, the same file for
// everyone, made when the panel opens and never again in this page. Matching
// runs in this tab (lib/search/query.ts). What she types is never sent, logged
// or counted, and the results are plain links (no router prefetch), so typing
// makes no request at all — e2e/offline-search.spec.ts checks it.

const SHOWN_MAX = 20;

let loading: Promise<PreparedEntry[]> | null = null;
function loadIndex(): Promise<PreparedEntry[]> {
  loading ??= fetch(SEARCH_INDEX_URL)
    .then((response) => {
      if (!response.ok) throw new Error("index unavailable");
      return response.json();
    })
    .then(prepare)
    .catch((error: unknown) => {
      loading = null;
      throw error;
    });
  return loading;
}

/** Pages of these results that this phone cannot open right now, checked only while offline. */
async function unavailableOffline(urls: readonly string[]): Promise<Set<string>> {
  if (typeof navigator === "undefined" || navigator.onLine || typeof caches === "undefined") return new Set();
  const missing = new Set<string>();
  await Promise.all(urls.map(async (url) => {
    // Precached pages carry a revision parameter; the path is what matters.
    try { if (!(await caches.match(url, { ignoreSearch: true }))) missing.add(url); } catch { missing.add(url); }
  }));
  return missing;
}

export default function SearchPanel({ onClose }: { onClose: () => void }) {
  const inputId = useId();
  const statusId = useId();
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<PreparedEntry[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [missing, setMissing] = useState<Set<string>>(new Set());

  useEffect(() => {
    let active = true;
    loadIndex().then(
      (prepared) => { if (active) { setItems(prepared); setFailed(false); } },
      () => { if (active) setFailed(true); },
    );
    return () => { active = false; };
  }, [attempt]);

  const enough = fold(query).replace(/ /g, "").length >= MIN_QUERY_LENGTH;
  // Every match is counted; the first SHOWN_MAX are listed.
  const matches = useMemo(() => (items && enough ? search(items, query, Infinity) : []), [items, enough, query]);
  const hits = useMemo(() => matches.slice(0, SHOWN_MAX), [matches]);

  useEffect(() => {
    let active = true;
    const recheck = () => {
      void unavailableOffline(hits.map((hit) => hit.entry.u)).then((set) => { if (active) setMissing(set); });
    };
    recheck();
    // Losing or regaining signal with results on screen updates their labels.
    window.addEventListener("online", recheck);
    window.addEventListener("offline", recheck);
    return () => {
      active = false;
      window.removeEventListener("online", recheck);
      window.removeEventListener("offline", recheck);
    };
  }, [hits]);

  let status = "";
  if (failed) status = SEARCH_COPY.failed;
  else if (!items) status = SEARCH_COPY.loading;
  else if (query.trim() && !enough) status = SEARCH_COPY.tooShort;
  else if (enough) {
    status = matches.length === 0 ? SEARCH_COPY.empty(query.trim())
      : matches.length > hits.length ? SEARCH_COPY.countShown(hits.length, matches.length)
      : SEARCH_COPY.count(matches.length);
  }

  return (
    <div
      role="search"
      className="mt-3 rounded-card border border-line bg-white p-4"
      onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); onClose(); } }}
    >
      <label htmlFor={inputId} className="block text-sm font-extrabold text-ink">{SEARCH_COPY.label}</label>
      <input
        id={inputId}
        type="search"
        // Focus moves here because she just asked to search.
        autoFocus
        autoComplete="off"
        spellCheck={false}
        enterKeyHint="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        aria-describedby={statusId}
        placeholder={SEARCH_COPY.placeholder}
        className="mt-2 min-h-[48px] w-full rounded-tile border border-line bg-cream px-3 text-[16px] text-ink placeholder:text-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-petrol"
      />
      <p className="mt-2 text-xs text-muted">{SEARCH_COPY.privacy}</p>
      {/* Always in the page, even empty, so a screen reader announces the
          first count instead of meeting a region that appeared with text. */}
      <p id={statusId} role="status" aria-live="polite" className="mt-3 min-h-5 text-sm text-ink">{status}</p>
      {failed && (
        <button type="button" onClick={() => setAttempt((n) => n + 1)} className="mt-2 min-h-11 text-sm font-bold text-petrol underline">
          {SEARCH_COPY.retry}
        </button>
      )}
      {hits.length > 0 && (
        <ul className="mt-2 divide-y divide-line">
          {hits.map((hit) => (
            <li key={`${hit.entry.u}|${hit.entry.t}`}>
              {/* A plain link: no router prefetch while she types, and offline
                  the worker serves the precached page as a document. */}
              <a href={hit.entry.u} className="block py-3 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-petrol">
                <span className="block text-xs font-bold text-petrol">{SEARCH_COPY.kinds[hit.entry.k]}</span>
                <span className="block text-[15px] font-extrabold text-ink">{hit.entry.t}</span>
                <span className="mt-0.5 block text-sm leading-relaxed text-muted">{hit.snippet}</span>
                {missing.has(hit.entry.u) && (
                  <span className="mt-1 block text-xs font-bold text-terracotta">{SEARCH_COPY.needsConnection}</span>
                )}
              </a>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
