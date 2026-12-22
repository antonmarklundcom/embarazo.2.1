"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { db } from "@/lib/db";
import { useProfile } from "@/lib/useProfile";
import { WhatsAppButton } from "@/components/WhatsAppButton";
import { waLink } from "@/lib/whatsapp";
import {
  formatCompletedGestation,
  getCompletedGestation,
  type CompletedGestation,
} from "@/lib/pregnancy";
import { MedicalReviewByline } from "@/components/MedicalReviewByline";
import {
  assess511,
  showPretermLine,
  CONTRACTIONS_PRETERM_LINE,
  CONTRACTIONS_511_HINT,
  CONTRACTIONS_PRETERM_ALERT,
} from "@/lib/tools/contractions";

// C8 — this button said "Contactar a mi sanatorio" and opened a chat with
// `+595000000000`: the app's own (unset) business number, on the screen a woman
// uses while timing contractions. Two things were wrong, and both are fixed
// below: the number was a placeholder, and *our* number was never the right
// destination for "mi sanatorio" in the first place. It now uses the sanatorio
// number the user saved herself (/emergencia), and falls back to the emergency
// screen — which carries the national numbers — when she has not saved one.
// Never the business number: that fallback came back once the
// NEXT_PUBLIC_BUSINESS_WHATSAPP env var was set, which CI never sets.
// F05: the sanatorio reads gestation the way the carné writes it — completed
// weeks and days. "Estoy de 37 semanas" at 36+2 was the display week, one
// week ahead of what any clinician would understand by it.
function laborPrefill(completed?: CompletedGestation): string {
  return completed
    ? `Hola, estoy embarazada de ${formatCompletedGestation(completed)} y estoy teniendo contracciones. ¿Qué me recomiendan hacer?`
    : "Hola, estoy embarazada y estoy teniendo contracciones. ¿Qué me recomiendan hacer?";
}

function fmtClock(ts: number): string {
  return new Date(ts).toLocaleTimeString("es-PY", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}
function fmtSec(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

/** "1 minuto y 5 segundos": the live region is heard, not read. */
function spokenDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  const secs = s === 1 ? "1 segundo" : `${s} segundos`;
  if (m === 0) return secs;
  const mins = m === 1 ? "1 minuto" : `${m} minutos`;
  return s === 0 ? mins : `${mins} y ${secs}`;
}

export default function ContraccionesPage() {
  const profile = useProfile();
  const [, setTick] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [announcement, setAnnouncement] = useState("");

  const entries = useLiveQuery(
    () => db().contractionEntries.orderBy("startedAt").reverse()
      .filter((entry) => !entry.deletedAt && !entry.inProgress).limit(20).toArray(),
    [],
  );
  const active = useLiveQuery(async () =>
    (await db().contractionEntries.orderBy("startedAt").reverse()
      .filter((entry) => !entry.deletedAt && entry.inProgress === true).first()) ?? null,
  []);
  const runningStart = active?.startedAt ?? null;

  // Re-render every second while timing.
  useEffect(() => {
    if (runningStart === null) return;
    const id = setInterval(() => setTick((t) => t + 1), 1000);
    return () => clearInterval(id);
  }, [runningStart]);

  async function start() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const instance = db();
      let started = false as boolean;
      await instance.transaction("rw", instance.contractionEntries, async () => {
        // A transaction also prevents a double tap/two tabs creating two timers.
        const existing = await instance.contractionEntries
          .filter((entry) => !entry.deletedAt && entry.inProgress === true).first();
        if (existing) return;
        started = true;
        const startedAt = Date.now();
        const last = await instance.contractionEntries.orderBy("startedAt").reverse()
          .filter((entry) => !entry.deletedAt && !entry.inProgress).first();
        await instance.contractionEntries.add({
          startedAt,
          durationSec: 0,
          intervalSec: last ? Math.max(0, Math.round((startedAt - last.startedAt) / 1000)) : 0,
          inProgress: true,
        });
      });
      if (started) setAnnouncement("Cronómetro en marcha.");
    } catch {
      setError("No pudimos guardar el cronómetro. Probá de nuevo.");
    } finally {
      setBusy(false);
    }
  }

  async function stop() {
    if (!active?.id || busy) return;
    setBusy(true);
    setError("");
    try {
      const instance = db();
      // `as`: assigned inside the transaction callback, so not narrowed to null here.
      let saved = null as number | null;
      await instance.transaction("rw", instance.contractionEntries, async () => {
        const row = await instance.contractionEntries.get(active.id!);
        if (!row || row.deletedAt || !row.inProgress) return;
        const durationSec = Math.max(0, Math.round((Date.now() - row.startedAt) / 1000));
        await instance.contractionEntries.update(row.id!, {
          durationSec,
          inProgress: false,
        });
        saved = durationSec;
      });
      if (saved !== null) setAnnouncement(`Contracción guardada: duró ${spokenDuration(saved)}.`);
    } catch {
      setError("No pudimos guardar la duración. El cronómetro sigue disponible; probá de nuevo.");
    } finally {
      setBusy(false);
    }
  }

  const elapsed =
    runningStart !== null ? Math.max(0, Math.round((Date.now() - runningStart) / 1000)) : 0;

  const now = Date.now();
  const completed =
    profile.lmpDate !== undefined ? getCompletedGestation(profile.lmpDate, now) : undefined;
  const pattern511 = entries
    ? assess511(
        entries.map((e) => ({ startedAt: e.startedAt, durationSec: e.durationSec })),
        now,
        {
          completedWeeks: completed?.weeks,
          inProgressStartedAt: runningStart ?? undefined,
        },
      )
    : null;

  const sanatorio = profile.sanatorioPhone?.trim();
  const waHref = sanatorio ? waLink(sanatorio, laborPrefill(completed)) : null;

  return (
    <div className="space-y-5">
      <header>
        <h1 className="text-2xl font-black tracking-tight text-ink">Contracciones</h1>
        <p className="text-sm text-muted">
          Tocá empezar cuando comience una contracción y parar cuando termine.
          Se registra la duración y el intervalo.
        </p>
      </header>

      {showPretermLine(completed?.weeks) && (
        <p className="rounded-card border-2 border-terracotta bg-terracotta/10 p-4 text-sm font-extrabold text-ink">
          {CONTRACTIONS_PRETERM_LINE}{" "}
          <a href="tel:141" className="whitespace-nowrap text-terracotta underline">
            Llamar al 141
          </a>
        </p>
      )}

      <div className="flex flex-col items-center gap-4 rounded-card bg-white p-6 shadow-soft">
        {runningStart === null ? (
          <button
            type="button"
            onClick={start}
            disabled={busy || active === undefined}
            className="flex h-40 w-40 items-center justify-center rounded-full bg-terracotta text-lg font-medium text-white transition active:scale-[0.97] disabled:opacity-60"
          >
            Empezar
          </button>
        ) : (
          // Plan 2.8: a stable name. The ticking seconds were part of the
          // button's name, so a screen reader re-read a new label every second.
          // The seconds sit on top of the button, not in it, so its visible
          // text ("Parar") stays inside its name (WCAG 2.5.3).
          <div className="relative h-40 w-40">
            <button
              type="button"
              onClick={stop}
              disabled={busy}
              aria-label="Parar el cronómetro"
              className="flex h-40 w-40 flex-col items-center justify-center rounded-full bg-petrol pt-12 text-white transition active:scale-[0.97] disabled:opacity-60"
            >
              <span className="text-sm text-white/80">Parar</span>
            </button>
            <span
              aria-hidden="true"
              data-testid="contraction-elapsed"
              className="pointer-events-none absolute inset-x-0 top-[3.25rem] text-center text-3xl font-black text-white"
            >
              {fmtSec(elapsed)}
            </span>
          </div>
        )}
        {/* Quiet: it speaks when the timer starts and when it stops, never
            on the seconds in between. */}
        <p role="status" aria-live="polite" className="sr-only">
          {announcement}
        </p>
        <p className="text-center text-xs text-muted">
          El cronómetro se guarda. Podés salir de esta pantalla y volver para pararlo.
        </p>
        {error && <p role="alert" className="text-sm text-terracotta">{error}</p>}
      </div>

      {/* The verdict sits directly under the timer, above the contact button
          and the log. It used to be the last thing on the page — under the
          log, the disclaimer and the byline — which after twenty rows meant
          scrolling past everything she had just recorded to find the one
          sentence that said what to do about it. `"preterm"` is the louder of
          the two (see lib/tools/contractions.ts): regular contractions before
          37 weeks are an alarm sign, so it carries its own way out — the
          emergency screen and a tap-to-call 141 — rather than depending on
          whether she has saved a sanatorio number. */}
      {pattern511?.pattern === "preterm" && (
        <div
          role="alert"
          className="space-y-3 rounded-card border-2 border-terracotta bg-terracotta/15 p-4 text-sm text-ink"
        >
          <p className="font-extrabold">{CONTRACTIONS_PRETERM_ALERT.es}</p>
          <div className="flex gap-2">
            <Link
              href="/emergencia"
              className="flex-1 rounded-tile bg-terracotta px-3 py-2.5 text-center text-sm font-extrabold text-white transition active:scale-[0.99]"
            >
              Ir a Emergencia
            </Link>
            <a
              href="tel:141"
              className="flex-1 rounded-tile border border-terracotta bg-white px-3 py-2.5 text-center text-sm font-extrabold text-terracotta transition active:scale-[0.99]"
            >
              Llamar al 141
            </a>
          </div>
        </div>
      )}
      {pattern511?.pattern === "5-1-1" && (
        <div
          role="alert"
          className="space-y-2 rounded-card border border-terracotta/30 bg-terracotta/10 p-4 text-sm text-ink"
        >
          <p className="font-extrabold">{CONTRACTIONS_511_HINT.es}</p>
        </div>
      )}

      {waHref ? (
        <WhatsAppButton
          href={waHref}
          label="Contactar a mi hospital o sanatorio"
          className="w-full"
        />
      ) : (
        <Link
          href="/emergencia"
          className="block w-full rounded-tile bg-terracotta px-4 py-3 text-center text-sm font-extrabold text-white transition active:scale-[0.99]"
        >
          Números de emergencia y qué decir
        </Link>
      )}

      {entries && entries.length > 0 && (
        <section>
          <h2 className="mb-2 text-sm font-extrabold text-ink">Registro</h2>
          <div className="overflow-hidden rounded-card bg-white shadow-soft">
            <div className="grid grid-cols-3 border-b border-line px-4 py-2 text-xs font-medium text-muted">
              <span>Hora</span>
              <span className="text-center">Duración</span>
              <span className="text-right">Intervalo</span>
            </div>
            <ul>
              {entries.map((e) => (
                <li
                  key={e.id}
                  className="grid grid-cols-3 border-b border-line px-4 py-2.5 text-sm last:border-0"
                >
                  <span className="text-muted">{fmtClock(e.startedAt)}</span>
                  <span className="text-center text-ink">{fmtSec(e.durationSec)}</span>
                  <span className="text-right text-ink">
                    {e.intervalSec > 0 ? fmtSec(e.intervalSec) : "—"}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </section>
      )}

      <p className="text-xs leading-relaxed text-muted">
        Esta herramienta es informativa. Si las contracciones son regulares y
        cada vez más seguidas, o ante cualquier duda, contactá a tu hospital o
        sanatorio.
      </p>
      <MedicalReviewByline />
    </div>
  );
}
