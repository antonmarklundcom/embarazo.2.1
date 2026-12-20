// The onboarding date step's questions and hints, shared with the public
// due-date calculator (plan 4.2) so both say exactly the same thing about how
// a date is used and how sure it is. docs/CONTENT-COUNTRY-RULE.md §3.

export const DATE_STEP_COPY = {
  methodLmp: "Última menstruación",
  methodEcografia: "Ecografía (fecha probable de parto)",
  lmpQuestion: "¿Cuándo fue el primer día de tu última menstruación?",
  lmpHint: "Con esto calculamos tu semana de embarazo. Si no la recordás exacta, poné lo más aproximado posible.",
  dueQuestion: "¿Cuál es tu fecha probable de parto?",
  dueHint: "La que te dio tu médico/a en la ecografía. Calculamos tu semana a partir de ahí.",
} as const;
