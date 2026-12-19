import { describe, expect, it } from "vitest";

import { chooseTodayAction, controlLeads, type TodayAction } from "./todayAction";

// Plan 2.11 — the "what today" rule, as a table.

const now = new Date(2026, 11, 19, 10).getTime(); // Saturday 10:00
const day = (offset: number, hour = 9) => new Date(2026, 11, 19 + offset, hour).getTime();

const CASES: {
  name: string;
  appointmentAt?: number;
  selfCentered?: boolean;
  photoWeeks?: number[];
  expected: TodayAction | null;
}[] = [
  { name: "control earlier today (already past the hour) still counts as today", appointmentAt: day(0, 8), expected: { kind: "control", reason: "soon" } },
  { name: "control later today", appointmentAt: day(0, 15), expected: { kind: "control", reason: "soon" } },
  { name: "control tomorrow", appointmentAt: day(1), expected: { kind: "control", reason: "soon" } },
  { name: "control the day after tomorrow", appointmentAt: day(2, 23), expected: { kind: "control", reason: "soon" } },
  { name: "control in three days is not urgent", appointmentAt: day(3, 0), expected: null },
  { name: "control in ten days, no photos", appointmentAt: day(10), expected: null },
  { name: "no control saved: the card keeps its place", expected: null },
  { name: "the control was yesterday: the card keeps its place", appointmentAt: day(-1), expected: null },
  { name: "no control saved, photo habit: the photo", photoWeeks: [20], expected: { kind: "photo", week: 21 } },
  { name: "a near control beats the photo", appointmentAt: day(1), photoWeeks: [20], expected: { kind: "control", reason: "soon" } },
  { name: "photo saved last week, none this week", appointmentAt: day(10), photoWeeks: [19, 20], expected: { kind: "photo", week: 21 } },
  { name: "photo already saved this week", appointmentAt: day(10), photoWeeks: [20, 21], expected: null },
  { name: "never saved a photo: no new habit suggested", appointmentAt: day(10), photoWeeks: [], expected: null },
  { name: "only a photo from a later week (changed dates): nothing", appointmentAt: day(10), photoWeeks: [25], expected: null },
  { name: "a partner on his own phone is not asked for her photo", appointmentAt: day(10), photoWeeks: [20], selfCentered: false, expected: null },
];

describe("chooseTodayAction", () => {
  for (const c of CASES) {
    it(c.name, () => {
      expect(
        chooseTodayAction({
          now,
          appointmentAt: c.appointmentAt,
          week: 21,
          selfCentered: c.selfCentered ?? true,
          photoWeeks: c.photoWeeks ?? [],
        }),
      ).toEqual(c.expected);
    });
  }
});

describe("controlLeads", () => {
  it("is rule 1 of chooseTodayAction, and nothing else", () => {
    expect(controlLeads(day(1), now)).toEqual({ kind: "control", reason: "soon" });
    expect(controlLeads(undefined, now)).toBeNull();
    expect(controlLeads(day(-1), now)).toBeNull();
    expect(controlLeads(day(5), now)).toBeNull();
  });
});
