// Screen text for the plain week link on /semana/N (components/WeekLinkShare.tsx,
// plan item 4.7). docs/CONTENT-COUNTRY-RULE.md §3.

export const WEEK_LINK_COPY = {
  /** "Compartir el enlace de la semana 20" */
  button: (week: number) => `Compartir el enlace de la semana ${week}`,
  /** Title handed to the phone's share sheet: "Semana 20". */
  shareTitle: (week: number) => `Semana ${week}`,
  copied: "Enlace copiado. Pegalo donde quieras.",
  manual: "Copiá este enlace:",
  note: "Abre la página pública de esta semana. No es una invitación: no da acceso a tu embarazo.",
} as const;
