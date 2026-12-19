import { describe, expect, it } from "vitest";

import { WEEK_SUMMARY_COPY } from "@/lib/i18n/es-PY/weekSummary";

import { lastWeekBounds, weekSummary } from "./weekSummary";

// Plan 2.5 — what "Tu semana en resumen" may say.

const lmp = new Date(2026, 5, 1, 12).getTime(); // a Monday, noon
const at = (dayFromLmp: number, hour = 10) =>
  new Date(2026, 5, 1 + dayFromLmp, hour).getTime();
// Friendly week 11 starts on day 70; week 10 is days 63..69.
const WEEK = 11;
const now = at(71);
const empty = { kickSessions: [], journalEntries: [], photoEntries: [] };

describe("lastWeekBounds", () => {
  it("is the seven local days of the week that just ended", () => {
    const { start, end } = lastWeekBounds(lmp, WEEK);
    expect(start).toBe(new Date(2026, 5, 1 + 63).getTime());
    expect(end).toBe(new Date(2026, 5, 1 + 70).getTime());
  });
});

describe("weekSummary", () => {
  it("adds up kicks, mood days and photos from last week only", () => {
    const summary = weekSummary(
      {
        kickSessions: [
          { startedAt: at(64), count: 10 },
          { startedAt: at(66), count: 7 },
          { startedAt: at(70), count: 99 }, // this week: not last week's
          { startedAt: at(62), count: 99 }, // the week before
          { startedAt: at(65), count: 50, deletedAt: at(66) },
        ],
        journalEntries: [
          { createdAt: at(63, 8), mood: "bien" },
          { createdAt: at(63, 21), mood: "regular" }, // same day: one day
          { createdAt: at(68), mood: "muy_bien" },
          { createdAt: at(67) }, // a note without a mood
          { createdAt: at(69), mood: "mal", deletedAt: at(69) },
        ],
        photoEntries: [{ createdAt: at(65) }, { createdAt: at(71) }],
      },
      { week: WEEK, lmpDate: lmp, nextAppointment: at(75), now },
    );
    expect(summary).toEqual({ week: 10, kicks: 17, moodDays: 2, photos: 1, nextControl: at(75) });
  });

  it("does not appear when she recorded nothing last week", () => {
    expect(weekSummary(empty, { week: WEEK, lmpDate: lmp, now })).toBeNull();
    // Not even with a control date saved: that alone is not a summary.
    expect(weekSummary(empty, { week: WEEK, lmpDate: lmp, nextAppointment: at(75), now })).toBeNull();
    // Nor with records only from this week or older weeks.
    expect(
      weekSummary(
        { ...empty, photoEntries: [{ createdAt: at(70) }, { createdAt: at(50) }] },
        { week: WEEK, lmpDate: lmp, now },
      ),
    ).toBeNull();
  });

  it("leaves out what she did not use, never reporting a zero", () => {
    const summary = weekSummary(
      { ...empty, photoEntries: [{ createdAt: at(66) }] },
      { week: WEEK, lmpDate: lmp, nextAppointment: at(60), now },
    );
    // A control already past is not "próximo".
    expect(summary).toEqual({ week: 10, photos: 1 });
  });

  it("has no week before the first", () => {
    expect(
      weekSummary({ ...empty, photoEntries: [{ createdAt: at(1) }] }, { week: 1, lmpDate: lmp, now: at(2) }),
    ).toBeNull();
  });
});

describe("the copy", () => {
  it("says singular and plural plainly", () => {
    expect(WEEK_SUMMARY_COPY.kicks(1)).toBe("1 patadita contada");
    expect(WEEK_SUMMARY_COPY.kicks(17)).toBe("17 pataditas contadas");
    expect(WEEK_SUMMARY_COPY.moodDays(1)).toBe("Cómo te sentías, 1 día");
    expect(WEEK_SUMMARY_COPY.photos(3)).toBe("3 fotos guardadas");
  });

  it("never scolds: no line in it speaks of what is missing", () => {
    const all = [
      WEEK_SUMMARY_COPY.title,
      WEEK_SUMMARY_COPY.intro(10),
      WEEK_SUMMARY_COPY.kicks(2),
      WEEK_SUMMARY_COPY.moodDays(2),
      WEEK_SUMMARY_COPY.photos(2),
      WEEK_SUMMARY_COPY.nextControl("lunes 3 de agosto"),
      WEEK_SUMMARY_COPY.privacy,
    ].join(" ");
    expect(all).not.toMatch(/\b(no|nada|ningun[oa]?|olvidaste|deberías|falt)/i);
  });
});
