import {
  MAX_WEEK,
  getCompletedGestation,
  getCurrentWeek,
  getDueDate,
  getRawWeek,
  lmpFromConception,
  lmpFromEcografia,
  lmpFromFiv,
  type CompletedGestation,
  type DueDateMethod,
} from "../pregnancy";

// The onboarding date step's logic, in one place (plan item 4.2).
//
// `components/Onboarding.tsx` (the date step) and the public due-date
// calculator (`/semana/calculadora`) both call these, so the same dates give
// the same week, the same due date and the same error everywhere.
// `lib/onboarding/dates.test.ts` pins the two together, edge dates included.

/** A `<input type="date">` value as local midnight, the way onboarding has always read it. */
export function dateInputToTime(value: string): number {
  return new Date(`${value}T00:00:00`).getTime();
}

export interface DateAnswers {
  method: DueDateMethod;
  lmp: string;
  dueDateInput: string;
  fivTransferDate: string;
  fivEmbryoDay: 3 | 5;
  conceptionDateInput: string;
}

/** The LMP the chosen method resolves to, or null while its date is empty. */
export function resolveLmp(answers: DateAnswers): number | null {
  switch (answers.method) {
    case "lmp":
      return answers.lmp ? dateInputToTime(answers.lmp) : null;
    case "ecografia":
      return answers.dueDateInput ? lmpFromEcografia(dateInputToTime(answers.dueDateInput)) : null;
    case "fiv":
      return answers.fivTransferDate
        ? lmpFromFiv(dateInputToTime(answers.fivTransferDate), answers.fivEmbryoDay)
        : null;
    case "conception":
      return answers.conceptionDateInput ? lmpFromConception(dateInputToTime(answers.conceptionDateInput)) : null;
  }
}

/** The date step's three refusals, in its own words. */
export const LMP_ERRORS = {
  invalid: "Elegí una fecha válida.",
  future: "Esa fecha no puede estar en el futuro.",
  pastTerm: "Según esta fecha, el embarazo ya habría llegado a término. Revisá la fecha.",
} as const;

/** Why the date step would refuse this LMP, or null when it would continue. */
export function lmpError(lmp: number | null, now: number = Date.now()): string | null {
  if (lmp === null || Number.isNaN(lmp)) return LMP_ERRORS.invalid;
  if (lmp > now) return LMP_ERRORS.future;
  if (getRawWeek(lmp, now) > MAX_WEEK) return LMP_ERRORS.pastTerm;
  return null;
}

export interface GestationSummary {
  /** Completed weeks and days (carné convention). */
  gestation: CompletedGestation;
  /** The week she is in, 1..42 — what Hoy and the week pages show. */
  week: number;
  /** Fecha probable de parto, local midnight. */
  dueDate: number;
}

/** Her week and probable due date for an LMP the date step accepts; null otherwise. */
export function gestationSummary(lmp: number | null, now: number = Date.now()): GestationSummary | null {
  if (lmpError(lmp, now) !== null) return null;
  const from = lmp as number;
  return { gestation: getCompletedGestation(from, now), week: getCurrentWeek(from, now), dueDate: getDueDate(from) };
}

/** "12 de agosto de 2027", as the date step's preview writes it. */
export function formatDueDate(dueDate: number): string {
  return new Date(dueDate).toLocaleDateString("es-PY", { day: "numeric", month: "long", year: "numeric" });
}
