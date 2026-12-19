// Screen text for the checklist's view by trimester (/herramientas/checklist).
// The items themselves are the week tips in lib/weeks.ts. docs/CONTENT-COUNTRY-RULE.md §3.

import type { Trimester } from "../../types";

export const CHECKLIST_TRIMESTER_COPY = {
  title: "Por trimestre",
  intro: "Lo que cada semana te propone hacer, juntado por trimestre. Tocá una para leer la semana.",
  filterLabel: "Trimestre",
  /** "Semana 20" */
  week: (week: number) => `Semana ${week}`,
  /** "2/5", read aloud as "2 de 5 hechas". */
  progressLabel: (done: number, total: number) => `${done} de ${total} hechas`,
  /** The tick's accessible name: "Hecha: semana 20". */
  tickLabel: (week: number) => `Hecha: semana ${week}`,
} as const;

// Wave 3 item 3.5 — the one open to-do on Hoy.
export const CHECKLIST_HOY_COPY = {
  title: "Para hacer",
  /** "Semana 11", a link to that week. */
  fromWeek: (week: number) => `Semana ${week}`,
  done: "Ya lo hice",
  seeAll: "Ver la lista",
} as const;

export const TRIMESTER_LABELS: Record<Trimester, string> = {
  1: "Primer trimestre",
  2: "Segundo trimestre",
  3: "Tercer trimestre",
};

/** Short names for the chips. */
export const TRIMESTER_CHIPS: Record<Trimester, string> = {
  1: "Primero",
  2: "Segundo",
  3: "Tercero",
};
