// Screen text for the one "what today" action at the top of Hoy (plan 2.11,
// components/home/TodayAction.tsx). An offer, never a reminder of something
// missed. docs/CONTENT-COUNTRY-RULE.md §3.

export const TODAY_COPY = {
  /** Accessible name of the slot. */
  region: "Para hoy",
  photoTitle: (week: number) => `¿Sacás la foto de tu semana ${week}?`,
  photoLink: "Ir a Fotos",
} as const;
