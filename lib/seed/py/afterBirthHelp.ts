import { MAX_BABY_AGE_WEEKS } from "../../sharing/birth";
import { AfterBirthHelpSchema, validateContentArray, type AfterBirthHelp } from "../../content/schemas";
import { publishedOnly } from "../gate";
import rawFile from "./afterBirthHelp.json";

// Plan 2.2 — "cómo ayudar esta semana" once the baby was born, for the pareja
// and for the family. Household and emotional help only: nothing about feeding,
// sleep, recovery, warning signs or what is normal. The banned-term guard in
// afterBirthHelp.test.ts holds it to that, the same list as the family lines.
//
// Same pattern as lib/seed/py/familyLines.ts. Bands of weeks since the birth,
// first match wins, and no gap up to the oldest age the server accepts.

const file = rawFile as { lang: string; items: unknown[] };
const { valid, errors } = validateContentArray(
  "lib/seed/py/afterBirthHelp.json",
  file.items,
  AfterBirthHelpSchema,
  (entry) => String(entry.fromWeek),
);
if (errors.length > 0) {
  throw new Error(`Contenido inválido en lib/seed/py/afterBirthHelp.json:\n${errors.join("\n")}`);
}

export const AFTER_BIRTH_HELP_LANG = file.lang;
export const PUBLISHED_AFTER_BIRTH_HELP: AfterBirthHelp[] = publishedOnly(valid);

/** The help for a baby's age in completed weeks, or `null` when there is none. */
export function afterBirthHelp(babyAgeWeeks: number): AfterBirthHelp | null {
  if (babyAgeWeeks > MAX_BABY_AGE_WEEKS) return null;
  return PUBLISHED_AFTER_BIRTH_HELP.find((band) => babyAgeWeeks >= band.fromWeek && babyAgeWeeks <= band.toWeek) ?? null;
}
