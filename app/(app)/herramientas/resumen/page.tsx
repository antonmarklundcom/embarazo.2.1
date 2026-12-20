"use client";

import { useEffect, useMemo, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { useCalendarClock } from "@/lib/useCalendarClock";
import { db, notDeleted, type Mood } from "@/lib/db";
import {
  getCurrentWeek,
  getCompletedGestation,
  formatCompletedGestation,
} from "@/lib/pregnancy";
import { departmentName } from "@/lib/departments";
import {
  isPinSet,
  isUnlocked,
  unlock,
} from "@/lib/crypto";
import { Notes } from "@/components/resumen/Notes";
import { defaults, fmtDate, isPicked, showRecent, toggleNote, type DiaryNote, type Sections } from "@/lib/resumen/selection";
import { PrivacyLine } from "@/components/PrivacyLine";
import { isBirthStory } from "@/lib/journal/birthStory";
import {
  ControlPrepPanel,
  ControlQuestionsReport,
  RecentReport,
} from "@/components/control/ControlPrep";
import {
  readPicks,
  summarizeRecent,
  writePicks,
  type ControlPicks,
} from "@/lib/controlPrep";

const MOOD_LABELS: Record<Mood, string> = {
  muy_bien: "Muy bien",
  bien: "Bien",
  regular: "Regular",
  mal: "Mal",
  muy_mal: "Muy mal",
};

function fmtDateTime(ts: number): string {
  return new Date(ts).toLocaleString("es-PY", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function ResumenPage() {
  const calendarNow = useCalendarClock();
  const [pinNeeded, setPinNeeded] = useState(false);
  const [pinInput, setPinInput] = useState("");
  const [pinError, setPinError] = useState("");
  const [sections, setSections] = useState(defaults);
  const [pickedNotes, setPickedNotes] = useState<DiaryNote[]>([]);

  function option(key: keyof Sections, label: string) {
    return (
      <Choice label={label} checked={sections[key]} onChange={(checked) => {
        setSections((current) => ({ ...current, [key]: checked }));
        if (key === "notes" && !checked) {
          setPickedNotes([]);
          setPinInput("");
          setPinError("");
        }
      }} />
    );
  }
  // "Preparar mi control": what she picked to ask, and her own questions.
  const [picks, setPicks] = useState<ControlPicks>({ picked: [], own: [] });

  useEffect(() => {
    if (isPinSet() && !isUnlocked()) setPinNeeded(true);
    setPicks(readPicks());
  }, []);

  function changePicks(next: ControlPicks) {
    setPicks(next);
    writePicks(next);
  }

  const data = useLiveQuery(async () => {
    // Every read here is filtered through notDeleted: since A3 these stores
    // are soft-deleted, and a tombstone must never reach the summary a user
    // hands to their obstetra.
    const profile = notDeleted(await db().profile.toArray())[0] ?? null;
    const pregnancy = notDeleted(await db().pregnancy.toArray())[0] ?? null;
    const weights = notDeleted(
      await db().weightEntries.orderBy("date").toArray(),
    );
    // Plan 4.3: the birth story never goes into the control summary.
    const journal = notDeleted(
      await db().journalEntries.orderBy("createdAt").toArray(),
    ).filter((entry) => !isBirthStory(entry));
    const kicks = notDeleted(
      await db().kickSessions.orderBy("startedAt").toArray(),
    );
    const contractions = notDeleted(
      await db().contractionEntries.orderBy("startedAt").toArray(),
    );
    return { profile, pregnancy, weights, journal, kicks, contractions };
  }, []);

  // Calendar snapshots deliberately keep the same timestamp within a day.
  // A report needs the actual generation time: include records saved after
  // another mounted consumer (for example BottomNav) started that clock.
  // Keep the label stable through local question edits, but regenerate when
  // the report's records or calendar context change.
  const generatedAt = useMemo(() => data ? Date.now() : calendarNow, [data, calendarNow]);

  const symptomCounts = useMemo(() => {
    const c = new Map<string, number>();
    for (const e of data?.journal ?? [])
      for (const s of e.symptoms) c.set(s, (c.get(s) ?? 0) + 1);
    return [...c.entries()].sort((a, b) => b[1] - a[1]);
  }, [data?.journal]);

  const recent = useMemo(
    () =>
      data && sections.recent
        ? summarizeRecent(
            {
              weights: sections.recentWeight ? data.weights : [],
              journal: sections.recentSymptoms
                ? data.journal.filter((e) => e.mood || e.symptoms.length)
                    .map((e) => ({ ...e, note: "" }))
                : [],
              kicks: sections.recentKicks ? data.kicks : [],
              contractions: sections.recentContractions ? data.contractions : [],
            },
            generatedAt,
          )
        : null,
    [data, generatedAt, sections],
  );

  const moodCounts = useMemo(() => {
    const c = new Map<Mood, number>();
    for (const e of data?.journal ?? [])
      if (e.mood) c.set(e.mood, (c.get(e.mood) ?? 0) + 1);
    return c;
  }, [data?.journal]);

  async function tryUnlock() {
    const ok = await unlock(pinInput);
    if (ok) {
      setPinNeeded(false);
      setPinInput("");
      setPinError("");
    } else {
      setPinError("PIN incorrecto.");
    }
  }

  if (!data) {
    return (
      <div className="space-y-4">
        <div className="h-10 w-2/3 animate-pulse rounded-tile bg-black/5" />
        <div className="h-40 animate-pulse rounded-card bg-black/5" />
      </div>
    );
  }

  const { profile, pregnancy, weights, journal, kicks, contractions } = data;
  const lmp = pregnancy?.lmpDate;
  const week = lmp !== undefined ? getCurrentWeek(lmp, calendarNow) : undefined;
  const completed =
    lmp !== undefined ? formatCompletedGestation(getCompletedGestation(lmp, calendarNow)) : undefined;

  const firstWeight = weights[0];
  const lastWeight = weights[weights.length - 1];
  const weightDiff =
    firstWeight && lastWeight
      ? Math.round((lastWeight.kg - firstWeight.kg) * 10) / 10
      : null;

  const notesWithText = journal.filter((e) => e.note);
  const symptomEntries = journal.filter((e) => e.mood || e.symptoms.length);
  const needsPin = pinNeeded && notesWithText.some((entry) => entry.noteEncrypted);

  return (
    <div className="space-y-5 print:space-y-3">
      {/* Action bar (not printed) */}
      <div className="no-print flex items-center justify-between gap-2">
        <h1 className="text-2xl font-black tracking-tight text-ink">
          Resumen para mi control
        </h1>
        <button
          type="button"
          onClick={() => window.print()}
          className="min-h-[44px] rounded-tile bg-petrol px-4 py-2.5 text-sm font-medium text-white transition active:scale-[0.98]"
        >
          Imprimir / Guardar PDF
        </button>
      </div>

      <div className="no-print rounded-card border border-sage/30 bg-sage/5 p-4">
        <PrivacyLine />
        <p className="mt-1 text-xs leading-relaxed text-muted">
          Este resumen organiza tus datos para que se los muestres a tu médico/a.
          Se arma en tu teléfono y solo se comparte cuando vos lo mostrás o
          imprimís. No es un diagnóstico.
        </p>
      </div>

      <div className="no-print space-y-4">
        <ControlPrepPanel
          week={week}
          nextAppointment={profile?.nextAppointment}
          picks={picks}
          onChange={changePicks}
        />

        <fieldset className="rounded-card bg-white p-4 shadow-soft">
          <legend className="text-base font-bold text-ink">Elegí qué incluir</legend>
          {option("recent", "Observaciones de las últimas 4 semanas")}
          {sections.recent && (
            <div className="ml-3 border-l border-sage/30 pl-3">
              {option("recentWeight", "Peso reciente")}
              {option("recentSymptoms", "Síntomas y ánimo recientes")}
              {option("recentKicks", "Pataditas recientes")}
              {option("recentContractions", "Contracciones recientes")}
            </div>
          )}
          <fieldset className="mt-3">
            <legend className="text-sm font-bold text-ink">Datos e historial adicional</legend>
            {option("pregnancy", "Fechas del embarazo y edad gestacional")}
            {option("location", "Departamento y ciudad")}
            {option("weight", "Historial completo de peso")}
            {option("symptoms", "Totales de síntomas y ánimo")}
            {option("kicks", "Últimos 10 registros de pataditas")}
            {option("contractions", "Total y última sesión de contracciones")}
            {option("notes", "Notas que escribiste")}
            {sections.notes && (
              <div className="ml-3 border-l border-sage/30 pl-3">
                <p className="text-sm text-muted">
                  {notesWithText.length ? "Al marcar una nota, aparece abajo para que la revises antes de mostrarla." : "No tenés notas."}
                </p>
                {needsPin && (
                  <form
                    className="no-print rounded-card border border-sage/30 bg-sage/5 p-4"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void tryUnlock();
                    }}
                  >
                    <p id="diary-pin-prompt" className="text-sm text-ink">
                      Ingresá tu PIN para poder elegir las notas cifradas.
                    </p>
                    <input
                      aria-label="PIN del diario"
                      type="password"
                      inputMode="numeric"
                      value={pinInput}
                      onChange={(e) => setPinInput(e.target.value.replace(/\D/g, ""))}
                      placeholder="PIN"
                      className="mt-2 min-h-[44px] w-full rounded-tile border border-black/10 bg-white px-3 focus:border-petrol focus:outline-none"
                    />
                    <button
                      type="submit"
                      className="mt-2 min-h-[44px] w-full rounded-tile bg-petrol px-4 py-2.5 text-sm font-medium text-white"
                    >
                      Desbloquear
                    </button>
                    {pinError && <p className="mt-2 text-sm text-terracotta">{pinError}</p>}
                  </form>
                )}
                {notesWithText.map((entry, index) => (
                  <Choice
                    key={entry.id}
                    label={`Nota ${index + 1} · ${fmtDateTime(entry.createdAt)} · Semana ${entry.week}${entry.noteEncrypted ? " · Con PIN" : ""}`}
                    disabled={Boolean(entry.noteEncrypted && needsPin)}
                    describedBy={entry.noteEncrypted && needsPin ? "diary-pin-prompt" : undefined}
                    checked={isPicked(entry, pickedNotes)}
                    onChange={() => setPickedNotes((current) => toggleNote(entry, current))}
                  />
                ))}
              </div>
            )}
          </fieldset>
        </fieldset>
        <h2 className="text-lg font-black text-ink">Esto es lo que va a ver tu médico/a</h2>
      </div>

      {/* This single preview is also the print document. */}
      <article className="space-y-5 rounded-card bg-white p-5 shadow-soft print:rounded-none print:p-0 print:shadow-none">
        <header className="border-b border-black/10 pb-3">
          <h2 className="text-lg font-black text-ink">
            Resumen para mi control prenatal
          </h2>
          <p className="mt-0.5 text-xs text-muted">
            Generado el {fmtDateTime(generatedAt)}
          </p>
          <p className="mt-1 text-xs leading-relaxed text-muted">
            Generado por la app — para uso informativo, no reemplaza la
            evaluación médica.
          </p>
        </header>

        <ControlQuestionsReport picks={picks} />
        {recent && showRecent(sections, recent) && <RecentReport summary={recent} />}

        {(sections.pregnancy || sections.location) && (
          <ReportSection title="Datos del embarazo">
            {sections.pregnancy && <>
              <Field label="FUM (última regla)" value={lmp ? fmtDate(lmp) : "—"} />
              <Field
                label="FPP (fecha probable de parto)"
                value={pregnancy?.dueDate ? fmtDate(pregnancy.dueDate) : "—"}
              />
              <Field
                label="Edad gestacional"
                value={
                  week !== undefined
                    ? `Semana ${week} · ${completed} (completas)`
                    : "—"
                }
              />
            </>}
            {sections.location && <Field
              label="Departamento"
              value={
                profile?.department
                  ? `${departmentName(profile.department)}${profile.city ? ` · ${profile.city}` : ""}`
                  : "—"
              }
            />}
          </ReportSection>
        )}

        {sections.weight && (
          <ReportSection title="Peso registrado">
            {weights.length === 0 ? (
              <Empty />
            ) : (
              <>
                <Field
                  label="Tendencia"
                  value={
                    weightDiff !== null
                      ? `${firstWeight!.kg} kg → ${lastWeight!.kg} kg (${weightDiff >= 0 ? "+" : ""}${weightDiff} kg)`
                      : `${lastWeight!.kg} kg`
                  }
                />
                <ul className="mt-1 grid grid-cols-2 gap-x-4 gap-y-1 text-sm text-ink">
                  {weights.map((w) => (
                    <li key={w.id} className="flex justify-between">
                      <span className="text-muted">{fmtDate(w.date)}</span>
                      <span>{w.kg} kg</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </ReportSection>
        )}

        {sections.symptoms && (
          <ReportSection title="Controles registrados (síntomas y ánimo)">
            {symptomEntries.length === 0 ? (
              <Empty />
            ) : (
              <>
                <Field label="Registros en total" value={String(symptomEntries.length)} />
                {symptomCounts.length > 0 && (
                  <div className="mt-1">
                    <p className="text-xs font-medium text-muted">Síntomas más frecuentes</p>
                    <p className="text-sm text-ink">
                      {symptomCounts
                        .map(([s, n]) => `${s} (${n})`)
                        .join(", ")}
                    </p>
                  </div>
                )}
                {moodCounts.size > 0 && (
                  <div className="mt-1">
                    <p className="text-xs font-medium text-muted">Ánimo</p>
                    <p className="text-sm text-ink">
                      {[...moodCounts.entries()]
                        .map(([m, n]) => `${MOOD_LABELS[m]} (${n})`)
                        .join(", ")}
                    </p>
                  </div>
                )}
              </>
            )}
          </ReportSection>
        )}

        {sections.kicks && (
          <ReportSection title="Movimientos fetales (pataditas)">
            {kicks.length === 0 ? (
              <Empty />
            ) : (
              <ul className="space-y-1 text-sm text-ink">
                {kicks
                  .slice()
                  .reverse()
                  .slice(0, 10)
                  .map((k) => (
                    <li key={k.id} className="flex justify-between">
                      <span className="text-muted">{fmtDateTime(k.startedAt)}</span>
                      <span>
                        {k.count} {k.count === 1 ? "movimiento" : "movimientos"}
                      </span>
                    </li>
                  ))}
              </ul>
            )}
          </ReportSection>
        )}

        {/* Contracciones */}
        {sections.contractions && contractions.length > 0 && (
          <ReportSection title="Contracciones registradas">
            <Field
              label="Sesiones registradas"
              value={String(contractions.length)}
            />
            <p className="text-xs text-muted">
              Última: {fmtDateTime(contractions[contractions.length - 1]!.startedAt)}
            </p>
          </ReportSection>
        )}

        <Notes enabled={sections.notes} entries={notesWithText} picked={pickedNotes} />

        <footer className="border-t border-black/10 pt-3 text-xs leading-relaxed text-muted">
          Generado por la app — para uso informativo, no reemplaza la evaluación
          médica. Este resumen organiza los datos que la persona registró; no
          interpreta resultados ni indica si algo es normal o anormal.
        </footer>
      </article>
    </div>
  );
}

function ReportSection({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section className="space-y-1 break-inside-avoid">
      <h3 className="text-sm font-extrabold uppercase tracking-[1.6px] text-petrol">
        {title}
      </h3>
      {children}
    </section>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <p className="flex flex-wrap justify-between gap-x-3 text-sm">
      <span className="text-muted">{label}</span>
      <span className="font-medium text-ink">{value}</span>
    </p>
  );
}

function Empty() {
  return <p className="text-sm text-muted">Sin registros.</p>;
}

function Choice({ label, checked, onChange, disabled, describedBy }: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  describedBy?: string;
}) {
  return (
    <label className="flex min-h-[44px] items-center gap-3 py-2 text-sm text-ink">
      <input
        type="checkbox"
        className="h-5 w-5 shrink-0 accent-petrol"
        checked={checked}
        disabled={disabled}
        aria-describedby={describedBy}
        onChange={(event) => onChange(event.target.checked)}
      />
      {label}
    </label>
  );
}
