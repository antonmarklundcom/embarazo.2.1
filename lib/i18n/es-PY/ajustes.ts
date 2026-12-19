// Plan 2.6 — the four groups of Ajustes, in page order, with the anchor each
// one answers to. "avisos" is the id PushSettings already renders (and the
// target of `/ajustes?avisos=prueba` and AppointmentSettings' "Revisá tus
// avisos"), so it is reused, not renamed. docs/CONTENT-COUNTRY-RULE.md §3.

export const AJUSTES_GROUPS = [
  { id: "ajustes-embarazo", title: "Tu embarazo" },
  { id: "avisos", title: "Avisos" },
  { id: "ajustes-cuenta", title: "Cuenta y familia" },
  { id: "ajustes-datos", title: "Privacidad y datos" },
] as const;

export const AJUSTES_GROUP_TITLE = Object.fromEntries(
  AJUSTES_GROUPS.map((group) => [group.id, group.title]),
) as Record<(typeof AJUSTES_GROUPS)[number]["id"], string>;
