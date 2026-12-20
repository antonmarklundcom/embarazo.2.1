"use client";

import { useId, useState } from "react";

import { WEEK_LINK_COPY as COPY } from "@/lib/i18n/es-PY/weekLink";
import { plainWeekLink } from "@/lib/share/links";

/** Read at build time, like every other share link in the app. */
const APP_URL = process.env.NEXT_PUBLIC_APP_URL;

// Plan item 4.7 — a plain link to this week's public page.
//
// Not the family invitation: no code, no id, nothing of hers. Whoever opens it
// reads the same public week everybody reads and gets no access to her
// pregnancy. The phone's share sheet when there is one, the clipboard when
// not, and the link on screen when neither works. Nothing is sent to our
// server.

type Status = "idle" | "copied" | "manual";

export function WeekLinkShare({ week }: { week: number }) {
  const [status, setStatus] = useState<Status>("idle");
  const noteId = useId();

  function link(): string | null {
    return plainWeekLink(APP_URL ?? window.location.origin, week);
  }

  async function share() {
    const url = link();
    if (!url) return;
    if (typeof navigator.share === "function") {
      try {
        await navigator.share({ title: COPY.shareTitle(week), url });
        return;
      } catch (error) {
        // She closed the sheet: nothing to do.
        if (error instanceof DOMException && error.name === "AbortError") return;
      }
    }
    try {
      await navigator.clipboard.writeText(url);
      setStatus("copied");
    } catch {
      setStatus("manual");
    }
  }

  const url = status === "manual" ? link() : null;

  return (
    <div className="space-y-2">
      <button
        type="button"
        onClick={() => void share()}
        aria-describedby={noteId}
        className="flex min-h-[44px] w-full items-center justify-center rounded-tile border border-line bg-white px-4 text-sm font-extrabold text-petrol transition active:scale-[0.99]"
      >
        {COPY.button(week)}
      </button>
      <p id={noteId} className="px-1 text-xs text-muted">
        {COPY.note}
      </p>
      {status === "copied" && (
        <p role="status" className="px-1 text-sm font-bold text-petrol">
          {COPY.copied}
        </p>
      )}
      {url && (
        <label className="block px-1 text-sm text-ink">
          {COPY.manual}
          <input
            readOnly
            value={url}
            onFocus={(event) => event.currentTarget.select()}
            className="mt-1 block w-full rounded-tile border border-line bg-white px-3 py-2 text-sm"
          />
        </label>
      )}
    </div>
  );
}
