"use client";

import dynamic from "next/dynamic";
import { useId, useRef, useState } from "react";
import { SEARCH_COPY } from "@/lib/i18n/es-PY/busqueda";

// Plan item 4.4 — the one entry point to the offline search, at the top of
// Guías, where she goes to read. Only this button ships with the page; the
// panel, the matching code and the index load when she opens it.
const SearchPanel = dynamic(() => import("./SearchPanel"), {
  ssr: false,
  loading: () => <p role="status" className="mt-3 text-sm text-muted">{SEARCH_COPY.loading}</p>,
});

export function GuideSearch() {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  return (
    <div>
      <button
        ref={button}
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex min-h-[48px] w-full items-center gap-2 rounded-tile border border-line bg-white px-4 text-left text-[15px] font-bold text-petrol transition-colors hover:border-petrol/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-petrol sm:w-auto"
      >
        <svg aria-hidden="true" viewBox="0 0 24 24" className="h-5 w-5 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </svg>
        {SEARCH_COPY.open}
      </button>
      <div id={panelId}>
        {open && <SearchPanel onClose={() => { setOpen(false); button.current?.focus(); }} />}
      </div>
    </div>
  );
}
