"use client";

import { useEffect, useState } from "react";

import {
  LEVEL_FIELDS,
  SHARING_DEFAULTS,
  SHARING_LEVELS,
  type SharingLevel,
  type SharingPreferences,
} from "@/lib/sharing/levels";
import {
  readSharingView,
  switchSharingLevel,
  type SharingLevelChange,
  type SharingLevelsView,
} from "@/lib/sharing/client";
import { SHARING_LEVELS_COPY } from "@/lib/i18n/es-PY/compartir";

const CHANGE_MESSAGE: Record<Exclude<SharingLevelChange, "done">, string> = {
  pending: SHARING_LEVELS_COPY.pendingOff,
  conflict: SHARING_LEVELS_COPY.conflict,
  "needs-connection": SHARING_LEVELS_COPY.needsConnection,
  "account-mismatch": SHARING_LEVELS_COPY.accountMismatch,
  failed: SHARING_LEVELS_COPY.failed,
};

// BUILD-PLAN K3 — "qué ve tu pareja" (docs/archive/FABLE-PLAN-2026-08.md §3).
//
// Three switches, all off until she turns them on, and each one independent of
// the others. The copy names the *field*, not a vague category, because the
// only useful version of this control is one where she knows exactly what
// changed when she flips it.
//
// This section renders for the owner only, and only ever mentions the pareja.
// `family` is not a weaker partner — it is a different relationship, and the
// server enforces that in `readSnapshotFor` rather than trusting this screen.

const COPY: Partial<
  Record<SharingLevel, { title: string; on: string; off: string; note?: string }>
> = {
  peso: {
    title: "Tu peso",
    on: "Ve tu último peso y de cuándo es.",
    off: "No ve nada de tu peso.",
  },
  pataditas: {
    title: "Las pataditas",
    on: "Ve cuántas contaste la última vez.",
    off: "No ve tus conteos.",
  },
};

// F09 (2026-10 review): the `fotos` switch is not shown. It said "va a verlas
// cuando actives la copia de seguridad" — the copy exists now, and nobody but
// her sees it — and its note said photos never leave the phone. A switch that
// does nothing, described with a promise, is not consent to anything: the
// stored preference stays where it is for old clients, but if photo sharing
// is ever built it must ask again rather than honour this one
// (lib/sharing/levels.ts).
const SHOWN_LEVELS = SHARING_LEVELS.filter((level) => LEVEL_FIELDS[level].length > 0);

// 0.7 (A07): the switches show the SERVER's levels (with any switch-off still
// pending on this phone applied). OFF applies on this phone at once and is
// retried until the server confirms; ON waits for the server's yes.
export function SharingLevels({ onChanged, refreshKey }: { onChanged?: () => void; refreshKey?: unknown }) {
  const [view, setView] = useState<SharingLevelsView | null>(null);
  const [busy, setBusy] = useState<SharingLevel | null>(null);
  const [message, setMessage] = useState("");

  useEffect(() => {
    let cancelled = false;
    void readSharingView().then((stored) => {
      if (!cancelled) setView(stored);
    });
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);

  const current: SharingPreferences = view?.levels ?? SHARING_DEFAULTS;
  const pending = view?.pendingOff ?? [];

  async function toggle(level: SharingLevel) {
    const turningOn = !current[level];
    if (!turningOn) setView({ levels: { ...current, [level]: false }, pendingOff: [...pending, level], known: view?.known ?? false });
    setBusy(level);
    setMessage("");
    const change = await switchSharingLevel(level, turningOn);
    setView(await readSharingView());
    setBusy(null);
    setMessage(change === "done" ? (turningOn ? "" : SHARING_LEVELS_COPY.doneOff) : CHANGE_MESSAGE[change]);
    onChanged?.();
  }

  return (
    <section className="rounded-card bg-white p-4 shadow-soft">
      <h2 className="text-base font-extrabold text-ink">Qué ve tu pareja</h2>
      <p className="mt-1 text-sm leading-relaxed text-muted">
        Además de tu semana, tu fecha probable de parto y tu próximo control,
        podés compartir esto con tu pareja. Solo con tu pareja — la familia no
        lo ve nunca. Todo empieza apagado y lo apagás cuando quieras. Tus
        fotos no se comparten con nadie.
      </p>

      <ul className="mt-3 space-y-2">
        {SHOWN_LEVELS.map((level) => {
          const on = current[level];
          const copy = COPY[level];
          if (!copy) return null;
          return (
            <li key={level}>
              <button
                type="button"
                role="switch"
                aria-checked={on}
                disabled={busy !== null}
                onClick={() => void toggle(level)}
                className={`flex min-h-[44px] w-full items-start gap-3 rounded-tile border px-3 py-2.5 text-left disabled:opacity-60 ${
                  on
                    ? "border-petrol/30 bg-pastel-salvia"
                    : "border-line bg-cream"
                }`}
              >
                <span
                  aria-hidden
                  className={`mt-0.5 flex h-6 w-10 shrink-0 items-center rounded-full px-0.5 transition ${
                    on ? "justify-end bg-petrol" : "justify-start bg-ink/20"
                  }`}
                >
                  <span className="h-5 w-5 rounded-full bg-white" />
                </span>
                <span className="min-w-0">
                  <span className="block text-sm font-extrabold text-ink">
                    {copy.title}
                  </span>
                  <span className="block text-sm font-semibold text-muted">
                    {on ? copy.on : copy.off}
                  </span>
                </span>
              </button>
              {on && copy.note && (
                <p className="mt-1 px-1 text-xs leading-relaxed text-muted">
                  {copy.note}
                </p>
              )}
            </li>
          );
        })}
      </ul>

      {message && (
        <p role="status" className="mt-2 text-sm font-semibold text-petrol">
          {message}
        </p>
      )}
      {!message && pending.length > 0 && (
        <p role="status" className="mt-2 text-sm font-semibold text-petrol">
          {SHARING_LEVELS_COPY.pendingOff}
        </p>
      )}

      <p className="mt-3 text-[11px] leading-relaxed text-muted">
        Tus notas del diario no se comparten con nadie, nunca, en ninguna
        configuración.
      </p>
    </section>
  );
}
