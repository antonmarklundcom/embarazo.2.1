"use client";

import { formatCompletedGestation, type DueDateMethod } from "@/lib/pregnancy";
import { formatDueDate, gestationSummary } from "@/lib/onboarding/dates";
import { DATE_STEP_COPY } from "@/lib/i18n/es-PY/fechas";
import type { OnboardingAnswers } from "@/lib/onboarding/progress";
import { ROLE_LABELS } from "@/lib/roleCopy";

import { BackButton, FIELD_CLASS, PrimaryButton } from "./controls";

const METHOD_LABELS: Record<DueDateMethod, string> = {
  lmp: DATE_STEP_COPY.methodLmp,
  ecografia: DATE_STEP_COPY.methodEcografia,
  fiv: "FIV (transferencia de embrión)",
  conception: "Fecha de concepción conocida",
};

/**
 * "¿Cómo sabés tu fecha?" (B3's four methods).
 *
 * Since K9-F5 this step is reached only by somebody tracking her own
 * pregnancy: a companion arriving on an invite code never sees it, which is
 * what stops the app asking a papá for the first day of his last period.
 */
export function LmpStep({
  answers,
  error,
  today,
  minLmp,
  canContinue,
  resolvedLmp,
  onChange,
  onContinue,
  onBack,
  onChangeRole,
}: {
  answers: OnboardingAnswers;
  error: string;
  today: string;
  minLmp: string;
  canContinue: boolean;
  /** The LMP the current answers resolve to, for the live preview. */
  resolvedLmp: number | null;
  onChange: (patch: Partial<OnboardingAnswers>) => void;
  onContinue: () => void;
  onBack: () => void;
  /**
   * Night run item 10 — present when the role question was stepped over
   * ("Estoy embarazada" defaults it to mamá). Opens the role step, so the
   * answer that was assumed stays visible and one tap from changing.
   */
  onChangeRole?: () => void;
}) {
  return (
    <div className="rounded-card bg-white p-5 shadow-soft">
      {onChangeRole && (
        <p className="mb-4 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-tile bg-cream px-3 py-2 text-sm text-ink">
          <span>
            Usás la app como <strong>{ROLE_LABELS[answers.role]}</strong>
          </span>
          <button
            type="button"
            onClick={onChangeRole}
            aria-label="Cambiar cómo te describís"
            className="min-h-[44px] cursor-pointer px-1 text-sm font-extrabold text-petrol underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-petrol"
          >
            Cambiar
          </button>
        </p>
      )}
      <label htmlFor="method" className="block text-sm font-extrabold text-ink">
        ¿Cómo sabés tu fecha?
      </label>
      <select
        id="method"
        value={answers.method}
        onChange={(e) => onChange({ method: e.target.value as DueDateMethod })}
        className={`mt-2 ${FIELD_CLASS}`}
      >
        {(Object.keys(METHOD_LABELS) as DueDateMethod[]).map((m) => (
          <option key={m} value={m}>
            {METHOD_LABELS[m]}
          </option>
        ))}
      </select>

      {answers.method === "lmp" && (
        <>
          <label htmlFor="lmp" className="mt-4 block text-sm font-extrabold text-ink">
            {DATE_STEP_COPY.lmpQuestion}
          </label>
          <p className="mt-1 text-xs text-muted">
            {DATE_STEP_COPY.lmpHint}
          </p>
          <input
            id="lmp"
            type="date"
            value={answers.lmp}
            min={minLmp}
            max={today}
            onChange={(e) => onChange({ lmp: e.target.value })}
            className={`mt-3 ${FIELD_CLASS}`}
          />
        </>
      )}

      {answers.method === "ecografia" && (
        <>
          <label htmlFor="due" className="mt-4 block text-sm font-extrabold text-ink">
            {DATE_STEP_COPY.dueQuestion}
          </label>
          <p className="mt-1 text-xs text-muted">
            {DATE_STEP_COPY.dueHint}
          </p>
          <input
            id="due"
            type="date"
            value={answers.dueDateInput}
            onChange={(e) => onChange({ dueDateInput: e.target.value })}
            className={`mt-3 ${FIELD_CLASS}`}
          />
        </>
      )}

      {answers.method === "fiv" && (
        <>
          <label htmlFor="fivDate" className="mt-4 block text-sm font-extrabold text-ink">
            ¿Cuándo fue la transferencia del embrión?
          </label>
          <input
            id="fivDate"
            type="date"
            value={answers.fivTransferDate}
            max={today}
            onChange={(e) => onChange({ fivTransferDate: e.target.value })}
            className={`mt-2 ${FIELD_CLASS}`}
          />
          <label htmlFor="fivDay" className="mt-4 block text-sm font-extrabold text-ink">
            ¿Embrión de qué día?
          </label>
          <select
            id="fivDay"
            value={answers.fivEmbryoDay}
            onChange={(e) =>
              onChange({ fivEmbryoDay: Number(e.target.value) as 3 | 5 })
            }
            className={`mt-2 ${FIELD_CLASS}`}
          >
            <option value={5}>Día 5 (blastocisto)</option>
            <option value={3}>Día 3</option>
          </select>
        </>
      )}

      {answers.method === "conception" && (
        <>
          <label
            htmlFor="conception"
            className="mt-4 block text-sm font-extrabold text-ink"
          >
            ¿Cuál fue la fecha de concepción?
          </label>
          <p className="mt-1 text-xs text-muted">
            Por ejemplo, si seguiste tu ovulación con precisión.
          </p>
          <input
            id="conception"
            type="date"
            value={answers.conceptionDateInput}
            max={today}
            onChange={(e) => onChange({ conceptionDateInput: e.target.value })}
            className={`mt-3 ${FIELD_CLASS}`}
          />
        </>
      )}

      <GestationPreview lmp={resolvedLmp} />

      {error && <p className="mt-2 text-sm text-terracotta">{error}</p>}

      <PrimaryButton disabled={!canContinue} onClick={onContinue} label="Continuar" />
      <BackButton onClick={onBack} />
    </div>
  );
}

/**
 * The first moment the app gives something back: her week and due date,
 * live, as soon as the date resolves — instead of five steps later on Hoy.
 * It also lets her catch a mistyped year before it becomes "semana 3".
 * Silent for a date the Continuar check would reject anyway.
 */
function GestationPreview({ lmp }: { lmp: number | null }) {
  // Same summary the public calculator shows (lib/onboarding/dates.ts).
  const summary = gestationSummary(lmp);
  if (!summary) return null;

  return (
    <p
      className="mt-4 rounded-tile bg-pastel-salvia px-3 py-2.5 text-sm text-ink"
      aria-live="polite"
    >
      Estás de <strong>{formatCompletedGestation(summary.gestation)}</strong>
      {" "}(semana {summary.week}). Fecha probable de parto:{" "}
      <strong>{formatDueDate(summary.dueDate)}</strong>.
    </p>
  );
}
