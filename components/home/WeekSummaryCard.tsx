"use client";

import { useLiveQuery } from "dexie-react-hooks";

import { db } from "@/lib/db";
import { weekSummary } from "@/lib/home/weekSummary";
import { WEEK_SUMMARY_COPY as COPY } from "@/lib/i18n/es-PY/weekSummary";
import { useProfile } from "@/lib/useProfile";

// Plan 2.5 — "Tu semana en resumen", shown inside the "Semana nueva" card, so
// it comes and goes with the week change and its "×" (no new stored flag).
// Read from this phone's own tables; no request, no counter. Renders nothing
// when she recorded nothing last week (see lib/home/weekSummary.ts).

export function WeekSummaryCard({ week, lmpDate }: { week: number; lmpDate: number }) {
  const profile = useProfile();
  const rows = useLiveQuery(async () => {
    const instance = db();
    const [kickSessions, journalEntries, photoEntries] = await Promise.all([
      instance.kickSessions.toArray(),
      instance.journalEntries.toArray(),
      instance.photoEntries.toArray(),
    ]);
    return { kickSessions, journalEntries, photoEntries };
  }, []);

  if (!rows || profile.loading) return null;
  const summary = weekSummary(rows, { week, lmpDate, nextAppointment: profile.nextAppointment });
  if (!summary) return null;

  const lines = [
    summary.kicks !== undefined && COPY.kicks(summary.kicks),
    summary.moodDays !== undefined && COPY.moodDays(summary.moodDays),
    summary.photos !== undefined && COPY.photos(summary.photos),
  ].filter((line): line is string => Boolean(line));

  return (
    <section aria-labelledby="semana-en-resumen" className="mt-3 rounded-tile bg-white/80 p-3">
      <h3 id="semana-en-resumen" className="text-sm font-extrabold text-ink">
        {COPY.title}
      </h3>
      <p className="mt-0.5 text-sm text-ink/80">{COPY.intro(summary.week)}</p>
      <ul className="mt-1.5 space-y-1 text-sm font-semibold text-ink">
        {lines.map((line) => (
          <li key={line} className="flex gap-2">
            <span aria-hidden="true" className="text-petrol">•</span>
            {line}
          </li>
        ))}
      </ul>
      {summary.nextControl !== undefined && (
        <p className="mt-2 text-sm text-ink/80">
          {COPY.nextControl(
            new Date(summary.nextControl).toLocaleDateString("es-PY", {
              weekday: "long",
              day: "numeric",
              month: "long",
            }),
          )}
        </p>
      )}
      <p className="mt-2 text-xs text-ink/75">{COPY.privacy}</p>
    </section>
  );
}
