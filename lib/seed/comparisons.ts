import type { Comparison } from "../content/schemas";
import rawComparisons from "./comparisons.json";

// Familiar seeds/fruits help imagine growth, but neither fruit shape nor market
// size is a measurement. Repeated fruit labels are intentional. Clinical cm/g
// stay in weeks.ts; from week 20 these references suggest weight, not length.
//
// Plan item 1.9: validated at BUILD time only (`npm run validate:content`, run
// by `prebuild`, and lib/seed/seedContent.test.ts). Hoy's week hero imports
// this file, so validating here put the schemas and zod in the first screen's
// JavaScript. `import type` above is erased; nothing from the schema module
// reaches the browser.
export const COMPARISONS = rawComparisons as Comparison[];
const BY_WEEK = new Map(COMPARISONS.map((entry) => [entry.week, entry]));
/** No fruit before week 4; week 3 is microscopic. Invalid/missing rows are null. */
export function comparisonFor(week: number): Comparison | null {
  return BY_WEEK.get(week) ?? null;
}
export function comparisonCaption(week: number): string | null {
  const row = comparisonFor(week);
  if (!row) return null;
  return row.basis === "weight"
    ? "Referencia de peso: " + row.item
    : "Referencia de longitud: " + row.item;
}
export const ILLUSTRATION_CAPTION = "Ilustración sin escala. Las frutas varían en tamaño y peso.";
