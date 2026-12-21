import { describe, expect, it } from "vitest";

import {
  PAUSE_SILENCED_CATEGORIES,
  accompaniedView,
  canOfferPause,
  categoriesWhilePaused,
  ownWeeklyTimes,
} from "./state";
import { PUSH_CATEGORIES } from "@/lib/push/categories";
import { weekStartTimes } from "@/lib/push/weekly";
import { babyAgeTimes } from "@/lib/baby/push";
import {
  PAUSA_COPY,
  PAUSA_SUPPORT_LINE,
  isPausaPlaceholder,
  pausaSupportLine,
} from "@/lib/i18n/es-PY/pausa";

// Piece 0.13 — "Pausar el seguimiento", the rules without storage.

const NOW = new Date(2026, 10, 4, 12, 0).getTime();
const LMP = new Date(2026, 6, 6).getTime();

// 0.13 rebuild: the two tests of the profile field (`isTrackingPaused`,
// `pausePatch`) were removed with the field; the pause is server-held now
// (lib/server/sharing.test.ts, test/db/pause.test.ts).
describe("where the pause is offered", () => {
  it("is offered only in pregnancy mode, with a pregnancy, before the birth", () => {
    expect(canOfferPause({ mode: "embarazada", hasPregnancy: true })).toBe(true);
    expect(canOfferPause({ mode: "planeando", hasPregnancy: true })).toBe(false);
    expect(canOfferPause({ mode: "embarazada", hasPregnancy: false })).toBe(false);
    expect(canOfferPause({ mode: "embarazada", hasPregnancy: true, birthDate: NOW })).toBe(false);
  });
});

describe("what a paused phone may be poked for", () => {
  it("silences the weekly notice, the control reminders and the mimos", () => {
    expect([...PAUSE_SILENCED_CATEGORIES].sort()).toEqual(["consejos", "mimos", "recordatorios"]);
    expect(categoriesWhilePaused(["recordatorios", "consejos", "mimos"], true)).toEqual([]);
  });

  it("leaves an unpaused mother every category she chose, untouched", () => {
    for (let bits = 0; bits < 16; bits += 1) {
      const chosen = PUSH_CATEGORIES.filter((_, i) => bits & (1 << i));
      expect(categoriesWhilePaused(chosen, false).sort()).toEqual([...chosen].sort());
    }
  });
});

describe("her own weekly schedule reads both the mode and the pause", () => {
  it("is nothing while paused", () => {
    expect(ownWeeklyTimes({ paused: true, mode: "embarazada", lmpDate: LMP }, NOW)).toEqual([]);
    expect(ownWeeklyTimes({ paused: true, birthDate: LMP }, NOW)).toEqual([]);
  });

  it("is nothing for the pregnancy in planning mode", () => {
    expect(ownWeeklyTimes({ paused: false, mode: "planeando", lmpDate: LMP }, NOW)).toEqual([]);
  });

  it("is her week turnovers in pregnancy mode — the normal schedule when resumed", () => {
    const times = ownWeeklyTimes({ paused: false, mode: "embarazada", lmpDate: LMP }, NOW);
    expect(times).toEqual(weekStartTimes(LMP, NOW));
    expect(times!.length).toBeGreaterThan(0);
    expect(ownWeeklyTimes({ paused: false, lmpDate: LMP }, NOW)).toEqual(weekStartTimes(LMP, NOW));
  });

  it("keeps the baby's birthdays after the birth", () => {
    const birth = new Date(2026, 9, 1).getTime();
    expect(ownWeeklyTimes({ paused: false, birthDate: birth, lmpDate: LMP }, NOW)).toEqual(babyAgeTimes(birth, NOW));
  });

  it("hands over (null) when there is no pregnancy of her own", () => {
    expect(ownWeeklyTimes({ paused: false }, NOW)).toBeNull();
  });
});

describe("fix round 1, finding 12: a companion's schedule follows an ACTIVE accompanied pregnancy", () => {
  it("one paused and one active: the active one, whatever the order", () => {
    const paused = { role: "partner", pregnancyId: "p1", paused: true };
    const active = { role: "family", pregnancyId: "p2" };
    expect(accompaniedView([paused, active])).toBe(active);
    expect(accompaniedView([{ role: "owner", pregnancyId: "own" }, active, paused])).toBe(active);
  });

  it("opposite: all paused gives a paused one (nothing is scheduled for it); none gives undefined", () => {
    const paused = { role: "partner", pregnancyId: "p1", paused: true };
    expect(accompaniedView([paused])).toBe(paused);
    expect(accompaniedView([{ role: "owner", pregnancyId: "own" }])).toBeUndefined();
  });
});

describe("the pause copy", () => {
  it("never lets the support placeholder reach a screen", () => {
    expect(isPausaPlaceholder(PAUSA_SUPPORT_LINE)).toBe(true);
    expect(pausaSupportLine()).toBeNull();
    expect(pausaSupportLine("")).toBeNull();
    expect(pausaSupportLine("Una línea aprobada.")).toBe("Una línea aprobada.");
  });

  it("carries no placeholder, no reason and no condolence in any shown string", () => {
    for (const [key, text] of Object.entries(PAUSA_COPY)) {
      expect(isPausaPlaceholder(text), key).toBe(false);
      expect(text.toLowerCase(), key).not.toMatch(/lo sentimos|pérdida|duelo|por qué|motivo/);
    }
  });
});
