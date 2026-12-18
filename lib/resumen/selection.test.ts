import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { Notes } from "@/components/resumen/Notes";
import { defaults, showRecent, toggleNote, type DiaryNote } from "./selection";

vi.mock("@/lib/crypto", () => ({ isUnlocked: () => true, decryptNote: vi.fn() }));

const first = { id: 1, createdAt: 1, week: 20, note: "Texto privado" } satisfies DiaryNote;
const second = { ...first, id: 2, note: "Texto elegido" } satisfies DiaryNote;
const entries: DiaryNote[] = [first, second];

function markup(picked: DiaryNote[], enabled = true, available = entries) {
  return renderToStaticMarkup(createElement(Notes, { enabled, entries: available, picked }));
}

describe("control report", () => {
  it("defaults to recent observations and pregnancy dates, without location, full history or notes", () => {
    const enabled = Object.keys(defaults).filter((key) => defaults[key as keyof typeof defaults]);
    expect(new Set(enabled)).toEqual(new Set([
      "recent", "recentWeight", "recentSymptoms", "recentKicks", "recentContractions", "pregnancy",
    ]));
  });

  it("only reports an empty period when all recent categories are included and empty", () => {
    const empty = {
      empty: true, weight: null, topSymptoms: [], lowMoodDays: 0, kickSessions: 0, contractions: 0,
    };
    const partial = { ...defaults, recentWeight: false };
    const none = { ...partial, recentSymptoms: false, recentKicks: false, recentContractions: false };
    expect(showRecent(defaults, empty)).toBe(true);
    expect(showRecent(partial, empty)).toBe(false);
    expect(showRecent(none, empty)).toBe(false);
    expect(showRecent(partial, { ...empty, empty: false, kickSessions: 1 })).toBe(true);
    expect(showRecent(defaults, { ...empty, empty: false })).toBe(false);
  });

  it("keeps a pending encrypted note and its date in a nonprinting row", () => {
    const encrypted = { ...first, noteEncrypted: true };
    const html = markup([encrypted], true, [encrypted]);
    expect(html).toMatch(/<li class="no-print text-sm">.*Semana 20.*Abriendo nota….*<\/li>/);
    expect(html).not.toContain(encrypted.note);
  });

  it("omits unselected text from rendered markup even with notes enabled", () => {
    expect(markup([])).toBe("");
    const picked = toggleNote(second, []);
    expect(markup(picked)).toContain("Texto elegido");
    expect(markup(picked)).not.toContain("Texto privado");
    expect(markup(picked, false)).toBe("");
    expect(markup(toggleNote(second, picked))).toBe("");
  });

  it("does not disclose edited or deleted notes under an old selection", () => {
    expect(markup([first], true, [{ ...first, note: "Texto nuevo" }])).toBe("");
    expect(markup([first], true, [second])).toBe("");
  });

  it("does not mount an unlocked encrypted note without a selection", () => {
    expect(markup([], true, [{ ...first, noteEncrypted: true }])).toBe("");
  });
});
