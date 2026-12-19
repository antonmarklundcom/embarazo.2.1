// Screen text for the public due-date calculator, /semana/calculadora
// (plan 4.2). It says no more about health than the onboarding date step
// does: the date questions and hints come from ./fechas.ts, and a due date is
// always "probable". docs/CONTENT-COUNTRY-RULE.md §3.

import { APP_NAME } from "@/lib/brand";

export const CALCULATOR_COPY = {
  metaTitle: "Calculadora de semanas de embarazo",
  metaDescription:
    "Poné el primer día de tu última menstruación o tu fecha probable de parto y mirá en qué semana estás. Se calcula en tu teléfono: no guardamos ni enviamos la fecha.",
  title: "¿De cuántas semanas estás?",
  intro: "Poné una de las dos fechas y te decimos tu semana de embarazo y tu fecha probable de parto.",
  methodLegend: "¿Qué fecha sabés?",
  privacy: "Se calcula en tu dispositivo. No guardamos ni enviamos la fecha.",
  resultLabel: "Tu semana y tu fecha probable de parto",
  resultLead: "Estás de",
  resultWeek: (week: number) => `(semana ${week}).`,
  resultDue: "Fecha probable de parto:",
  weekLink: (week: number) => `Ver la semana ${week}`,
  invite: `Si querés, guardá tu embarazo en ${APP_NAME} y te acompañamos semana a semana.`,
  inviteLink: `Empezar en ${APP_NAME}`,
} as const;
