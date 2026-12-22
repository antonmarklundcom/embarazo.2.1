import { describe, expect, it } from "vitest";

import { AFTER_BIRTH_HELP_LANG, PUBLISHED_AFTER_BIRTH_HELP, afterBirthHelp } from "./afterBirthHelp";
import { BANNED_TERMS } from "./familyBannedTerms";
import { MAX_BABY_AGE_WEEKS } from "../../sharing/birth";

// The family lines' list, plus what only comes up after a birth.
const AFTER_BIRTH_TERMS = ["mamadera", "teta", "cólico", "puerper", "posparto", "depres", "cicatri", "punto", "pañal", "boca arriba", "duerm", "dormir", "sueño", "pediatra"];
const texts = PUBLISHED_AFTER_BIRTH_HELP.flatMap((band) => [band.pareja, band.familia]);

describe("how to help after the birth", () => {
  it("is tagged es-PY and covers every age the server accepts, with no gap or overlap", () => {
    expect(AFTER_BIRTH_HELP_LANG).toBe("es-PY");
    for (let week = 0; week <= MAX_BABY_AGE_WEEKS; week += 1) {
      expect(PUBLISHED_AFTER_BIRTH_HELP.filter((b) => week >= b.fromWeek && week <= b.toWeek), `semana ${week}`).toHaveLength(1);
      expect(afterBirthHelp(week)).not.toBeNull();
    }
    expect(afterBirthHelp(-1)).toBeNull();
    expect(afterBirthHelp(MAX_BABY_AGE_WEEKS + 1)).toBeNull();
  });

  it("carries no health content", () => {
    for (const text of texts) {
      for (const term of [...BANNED_TERMS, ...AFTER_BIRTH_TERMS]) {
        expect(text.toLowerCase().includes(term), `«${term}» en: ${text}`).toBe(false);
      }
    }
  });

  it("never repeats itself, and has no emojis and no tuteo", () => {
    expect(new Set(texts).size).toBe(texts.length);
    const all = texts.join(" ").toLowerCase();
    expect(all).not.toMatch(/\p{Extended_Pictographic}/u);
    for (const tuteo of [" tienes ", " puedes ", " contigo", " tú "]) expect(all).not.toContain(tuteo);
  });
});
