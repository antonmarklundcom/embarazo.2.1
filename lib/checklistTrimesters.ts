import type { Trimester } from "./types";
import { getTrimester } from "./pregnancy.ts";
import { getWeek } from "./weeks.ts";

// The Checklist tab's view by trimester. It adds no content: each item is the
// "Para hacer esta semana" tip of one week in lib/weeks.ts, quoted as it is,
// and links back to that week's page. Picking a week here only says "this tip
// is a to-do", so a change to the tip's wording shows up here by itself.
//
// Weeks left out are the ones whose tip is a description or a conditional
// warning rather than something to do (week 1 is for before the pregnancy,
// week 7 only applies if the nausea is severe, week 29 is an alarm that
// already lives in Emergencia), so the list stays a list of things to do.

const TO_DO_WEEKS: readonly number[] = [
  // Primer trimestre
  3, 4, 8, 11, 13,
  // Segundo trimestre
  18, 20, 21, 23, 24, 26, 27,
  // Tercer trimestre
  28, 30, 32, 33, 34, 36, 38,
];

export interface TrimesterToDo {
  week: number;
  text: string;
  href: string;
  /** Her tick for this to-do lives in `checklistState` under this key. */
  key: string;
}

// Wave 3 item 3.5. Her ticks reuse the store every other checklist uses
// (`checklistState`, rows of `{ key, done }`), with keys of their own so they
// never collide with the bag list (`bolso-…`) or the preconception list
// (`preconcep-…`). They are not in `SHARED_TASK_KEYS`, so none of them can be
// assigned to, or read by, a companion; they travel only where every other
// checklist row already travels (her backup and her own sync).
const KEY_PREFIX = "trimestre-semana-";

/** The `checklistState` key for the to-do that comes from this week's tip. */
export function trimesterToDoKey(week: number): string {
  return `${KEY_PREFIX}${week}`;
}

/** The to-dos for one trimester, in week order. */
export function trimesterToDos(trimester: Trimester): TrimesterToDo[] {
  return TO_DO_WEEKS.filter((week) => getTrimester(week) === trimester).map((week) => ({
    week,
    text: getWeek(week).tip,
    href: `/semana/${week}`,
    key: trimesterToDoKey(week),
  }));
}

/**
 * The one open to-do Hoy shows, or `null` when her trimester has none left.
 *
 * Only her current trimester counts: a first-trimester task is not chased into
 * the third. Among the open ones, the most recent week she has already reached
 * comes first (the closest to what she is living now); when every reached one
 * is done, the next one ahead. Ticking it on Hoy brings up the next.
 */
export function openTrimesterToDo(
  trimester: Trimester,
  week: number,
  doneKeys: ReadonlySet<string>,
): TrimesterToDo | null {
  const open = trimesterToDos(trimester).filter((item) => !doneKeys.has(item.key));
  const reached = open.filter((item) => item.week <= week);
  if (reached.length > 0) return reached[reached.length - 1]!;
  return open[0] ?? null;
}
