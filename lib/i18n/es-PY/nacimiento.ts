// Plan 2.2 — the family learns the baby was born. docs/CONTENT-COUNTRY-RULE.md §3.

/** "menos de una semana", "1 semana", "5 semanas", "más de un año". Weeks only: companions are never given a date. */
export function babyAgeInWeeks(weeks: number): string {
  if (weeks < 1) return "menos de una semana";
  if (weeks === 1) return "1 semana";
  return weeks < 53 ? `${weeks} semanas` : "más de un año";
}

/** What a companion sees after the birth (CompanionHome, /familia). */
export const AFTER_BIRTH_COPY = {
  bornTitle: (name: string | null) => (name ? `¡Nació ${name}!` : "¡Ya nació el bebé!"),
  age: (weeks: number) => `Tiene ${babyAgeInWeeks(weeks)}`,
  sharedNote:
    "Esto es todo lo que compartimos con vos. Sus notas, sus síntomas y sus fotos no salen de su teléfono.",
  helpPartner: "Cómo ayudar esta semana",
  helpFamily: "Cómo puede ayudar la familia",
  paperworkTitle: "Los papeles del bebé",
  paperworkBody: "Certificado de nacido vivo, Registro Civil y cédula, paso a paso.",
  paperworkLink: "Ver los trámites",
  emergencyBody: "Si algo del bebé o de ella les preocupa, los números para pedir ayuda están en Emergencia.",
} as const;

/** Her side: the yes, on Hoy and in Familia. */
export const TELL_FAMILY_COPY = {
  title: "¿Le contamos a tu familia que ya nació?",
  body: "Por ahora la app no se lo cuenta a las personas que invitaste. Si querés, van a ver que tu bebé nació y cuántas semanas tiene. La fecha de nacimiento no la compartimos.",
  button: "Sí, contarles",
  failed: "No pudimos hacerlo. Probá de nuevo cuando tengas internet.",
  done: "Listo. Lo van a ver cuando abran la app.",
} as const;
