// Screen text for "Tu semana en resumen" (plan 2.5), inside the "Semana nueva"
// card on Hoy (components/home/WeekSummaryCard.tsx). Warm and plain: it reads
// back what she did, never what she did not, and makes no health claim.
// docs/CONTENT-COUNTRY-RULE.md §3.

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

export const WEEK_SUMMARY_COPY = {
  title: "Tu semana en resumen",
  intro: (week: number) => `En tu semana ${week} anotaste:`,
  kicks: (n: number) => `${n} ${plural(n, "patadita contada", "pataditas contadas")}`,
  moodDays: (n: number) => `Cómo te sentías, ${n} ${plural(n, "día", "días")}`,
  photos: (n: number) => `${n} ${plural(n, "foto guardada", "fotos guardadas")}`,
  nextControl: (date: string) => `Tu próximo control: ${date}`,
  privacy: "Este resumen se arma en tu teléfono, con lo que vos anotaste.",
} as const;
