// Plan 2.11 — Hoy answers "what today": one thing, at the top, chosen on the
// phone from her own records. Pure, so the whole rule is a table of cases
// (lib/home/todayAction.test.ts). Nothing about the choice leaves the device:
// no request, no counter, no stored flag.
//
// The rule, first match wins:
//   1. Her control is today, tomorrow or the day after → the control card
//      goes to the top.
//   2. She is the pregnant one, she has saved a photo in an earlier week and
//      none in this one → "¿Sacás la foto de tu semana N?".
//   3. Otherwise nothing: Hoy shows nothing new. There is no fallback nudge.
//
// The control comes first because it is the one thing with a date she cannot
// move. The photo only continues something she already does; the app never
// suggests a habit she has not started. With no control saved, or one that
// has passed, the card stays where it is (its "Anotar" / "¿ya fuiste?" is
// already on Hoy): leading with it would push "Hoy" past the owner's
// 1,000 px budget for every new user (e2e/home-sections.spec.ts).

export type TodayAction =
  | { kind: "control"; reason: "soon" }
  | { kind: "photo"; week: number };

/** Whole local days from `now` to `at` (negative once it has passed). */
function daysUntil(at: number, now: number): number {
  const day = (ms: number) => {
    const d = new Date(ms);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  };
  return Math.round((day(at) - day(now)) / 86_400_000);
}

/** Rule 1 alone: whether the control card leads Hoy. */
export function controlLeads(appointmentAt: number | undefined, now: number): TodayAction | null {
  if (appointmentAt === undefined) return null;
  const days = daysUntil(appointmentAt, now);
  return days >= 0 && days <= 2 ? { kind: "control", reason: "soon" } : null;
}

export function chooseTodayAction(input: {
  now: number;
  appointmentAt?: number;
  week: number;
  /** The pregnant woman herself, not a partner or family member on her own phone. */
  selfCentered: boolean;
  /** The pregnancy weeks of her saved photos. */
  photoWeeks: readonly number[];
}): TodayAction | null {
  const control = controlLeads(input.appointmentAt, input.now);
  if (control) return control;
  if (
    input.selfCentered &&
    input.photoWeeks.some((w) => w < input.week) &&
    !input.photoWeeks.includes(input.week)
  ) {
    return { kind: "photo", week: input.week };
  }
  return null;
}
