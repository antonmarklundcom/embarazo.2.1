"use client";

import { useState } from "react";

import { PAUSA_COPY, pausaSupportLine } from "@/lib/i18n/es-PY/pausa";
import { resumeHere, usePause } from "@/lib/pausa/client";

import { HomeFooter } from "./HomeFooter";
import { HomeToolsGrid } from "./HomeToolsGrid";

// Piece 0.13 — Hoy while "Pausar el seguimiento" is on.
//
// Calm on purpose: one line that says tracking is paused, the one-tap resume,
// and her tools. No week hero, no "new week" card, no stories, no share card,
// no pregunta del día — nothing that celebrates or counts down. The SOS entry
// lives in the app header and is untouched.

export function PausedHome({ department }: { department: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const support = pausaSupportLine();
  const { pending } = usePause();

  async function resume() {
    setBusy(true);
    setError("");
    // 0.13 rebuild: resuming needs the server's yes. On success the pause
    // state changes and Hoy re-renders without this screen.
    const change = await resumeHere();
    if (change !== "done") {
      setError(change === "needs-connection"
        ? PAUSA_COPY.resumeNeedsConnection
        : change === "conflict" ? PAUSA_COPY.resumeConflict : PAUSA_COPY.saveFailed);
      setBusy(false);
    }
  }

  return (
    <div className="space-y-8 sm:space-y-10">
      <section
        aria-labelledby="pausa-hoy"
        className="rounded-card border border-line bg-white p-5"
        data-testid="pausa-hoy"
      >
        <h1 id="pausa-hoy" className="text-lg font-extrabold text-ink">
          {PAUSA_COPY.pausedLine}
        </h1>
        <p className="mt-1 text-sm leading-relaxed text-muted">{PAUSA_COPY.pausedDetail}</p>
        {pending && <p role="status" className="mt-1 text-sm leading-relaxed text-muted">{PAUSA_COPY.pausePending}</p>}
        {support && <p className="mt-1 text-sm leading-relaxed text-muted">{support}</p>}
        <button
          type="button"
          onClick={() => void resume()}
          disabled={busy}
          className="mt-4 min-h-[44px] w-full rounded-tile bg-petrol px-4 text-sm font-extrabold text-white disabled:opacity-60"
        >
          {PAUSA_COPY.resumeShort}
        </button>
        {error && <p role="alert" className="mt-2 text-sm text-terracotta">{error}</p>}
      </section>

      <section aria-label={PAUSA_COPY.toolsTitle} className="space-y-3">
        <HomeToolsGrid />
      </section>

      <HomeFooter department={department} />
    </div>
  );
}
