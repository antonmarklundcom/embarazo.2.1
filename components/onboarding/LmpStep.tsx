"use client";

import { useState } from "react";

import {
  MAX_WEEK,
  formatCompletedGestation,
  getCompletedGestation,
  getDueDate,
  getRawWeek,
  type DueDateMethod,
} from "@/lib/pregnancy";
import type { OnboardingAnswers } from "@/lib/onboarding/progress";
import { ROLE_LABELS } from "@/lib/roleCopy";

import { BackButton, FIELD_CLASS, PrimaryButton } from "./controls";

const METHOD_LABELS: Record<DueDateMethod, string> = {
  lmp: "Última menstruación",
  ecografia: "Ecografía (fecha probable de parto)",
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
  saving = false,
  onPlanning,
  onInvited,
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
  /** Absent when this is her first screen (plan 2.1). */
  onBack?: () => void;
  /**
   * Night run item 10 — present when the role question was stepped over
   * ("Estoy embarazada" defaults it to mamá). Opens the role step, so the
   * answer that was assumed stays visible and one tap from changing.
   */
  onChangeRole?: () => void;
  /** Plan 2.1: the device row is written on "Empezar". */
  saving?: boolean;
  /** Plan 2.1: the planning and invitation entrances, from the old first screen. */
  onPlanning?: () => void;
  onInvited?: () => void;
}) {
  // Plan 2.1: the two dates most women have, as two buttons; "No sé" opens
  // the other ways to work it out (the full list, FIV and concepción too).
  const primary = answers.method === "lmp" || answers.method === "ecografia";
  const [others, setOthers] = useState(!primary);
  const choose = (method: DueDateMethod) => {
    onChange({ method });
    setOthers(false);
  };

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
      <h2 className="text-lg font-black text-ink">Tu fecha</h2>
      <p className="mt-1 text-sm text-muted">¿Qué fecha sabés?</p>
      <div role="group" aria-label="¿Qué fecha sabés?" className="mt-3 grid grid-cols-2 gap-2">
        {(
          [
            ["lmp", "Primer día de tu última regla"],
            ["ecografia", "Fecha probable de parto"],
          ] as const
        ).map(([method, label]) => (
          <button
            key={method}
            type="button"
            aria-pressed={!others && answers.method === method}
            onClick={() => choose(method)}
            className={`min-h-[56px] rounded-tile border px-3 py-2 text-left text-sm font-extrabold transition ${
              !others && answers.method === method
                ? "border-petrol bg-petrol text-white"
                : "border-line bg-white text-ink"
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      {!others && (
        <button
          type="button"
          aria-expanded={false}
          onClick={() => setOthers(true)}
          className="mt-2 min-h-[44px] px-1 text-sm font-extrabold text-petrol underline underline-offset-4"
        >
          No sé
        </button>
      )}

      {others && (
        <div className="mt-4 rounded-tile bg-cream p-3">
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
          <p className="mt-2 text-xs text-muted">
            Si todavía no sabés ninguna fecha, poné una aproximada: la podés
            corregir cuando quieras en Ajustes.
          </p>
        </div>
      )}

      {answers.method === "lmp" && (
        <>
          <label htmlFor="lmp" className="mt-4 block text-sm font-extrabold text-ink">
            ¿Cuándo fue el primer día de tu última regla?
          </label>
          <p className="mt-1 text-xs text-muted">
            Con esto calculamos tu semana de embarazo. Si no la recordás
            exacta, poné lo más aproximado posible.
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
            ¿Cuál es tu fecha probable de parto?
          </label>
          <p className="mt-1 text-xs text-muted">
            La que te dio tu médico/a en la ecografía. Calculamos tu semana
            a partir de ahí.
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

      <PrimaryButton
        disabled={!canContinue || saving}
        onClick={onContinue}
        label={saving ? "Guardando…" : "Empezar"}
      />
      {onBack && <BackButton onClick={onBack} />}

      {(onPlanning || onInvited) && (
        <div className="mt-5 space-y-2 border-t border-line pt-4">
          <p className="px-1 text-xs font-bold text-muted">¿Otra situación?</p>
          {onPlanning && (
            <button
              type="button"
              onClick={onPlanning}
              className="block min-h-[44px] w-full rounded-tile border border-line bg-white px-4 py-2.5 text-left text-sm font-extrabold text-ink"
            >
              Estoy planeando / buscando
            </button>
          )}
          {onInvited && (
            <button
              type="button"
              onClick={onInvited}
              className="block min-h-[44px] w-full rounded-tile border border-line bg-pastel-celeste px-4 py-2.5 text-left text-sm font-extrabold text-ink"
            >
              Me invitaron / tengo un código
            </button>
          )}
        </div>
      )}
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
  if (lmp === null || Number.isNaN(lmp)) return null;
  const now = Date.now();
  if (lmp > now || getRawWeek(lmp, now) > MAX_WEEK) return null;

  const gestation = getCompletedGestation(lmp, now);
  const due = new Date(getDueDate(lmp)).toLocaleDateString("es-PY", {
    day: "numeric",
    month: "long",
    year: "numeric",
  });

  return (
    <p
      className="mt-4 rounded-tile bg-pastel-salvia px-3 py-2.5 text-sm text-ink"
      aria-live="polite"
    >
      Estás de <strong>{formatCompletedGestation(gestation)}</strong>
      {" "}(semana {gestation.weeks + 1}). Fecha probable de parto:{" "}
      <strong>{due}</strong>.
    </p>
  );
}
