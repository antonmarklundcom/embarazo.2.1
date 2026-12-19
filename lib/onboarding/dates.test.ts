import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { toDateInput } from "../appointments";
import { addCalendarDays } from "../calendarDate";
import { getCompletedGestation, getCurrentWeek, getDueDate, getRawWeek, lmpFromEcografia } from "../pregnancy";
import { LMP_ERRORS, dateInputToTime, gestationSummary, lmpError, resolveLmp, type DateAnswers } from "./dates";

afterEach(() => vi.unstubAllEnvs());

const answers = (patch: Partial<DateAnswers>): DateAnswers => ({
  method: "lmp", lmp: "", dueDateInput: "", fivTransferDate: "", fivEmbryoDay: 5, conceptionDateInput: "", ...patch,
});

/** What onboarding's date step does with these answers (Onboarding.tsx: continueFromLmp + markWeekSeen + preview). */
function onboardingWeek(a: DateAnswers, now: number): number | null {
  const lmp = resolveLmp(a);
  if (lmpError(lmp, now)) return null;
  return getCurrentWeek(lmp!, now);
}
/** What the calculator shows (DueDateCalculator.tsx). */
function calculatorWeek(a: DateAnswers, now: number): number | null {
  return gestationSummary(resolveLmp(a), now)?.week ?? null;
}

describe.each(["America/Asuncion", "America/New_York", "UTC"])("calculator and onboarding agree in %s (plan 4.2)", (zone) => {
  it("give the same week for the same last period, at every week boundary 1..42", () => {
    vi.stubEnv("TZ", zone);
    const lmpTime = new Date(2026, 0, 1).getTime();
    const lmp = toDateInput(lmpTime);
    for (let week = 1; week <= 42; week++) {
      const now = addCalendarDays(lmpTime, (week - 1) * 7);
      for (const at of [now, now + 23 * 60 * 60 * 1000]) {
        expect(calculatorWeek(answers({ lmp }), at)).toBe(week);
        expect(onboardingWeek(answers({ lmp }), at)).toBe(week);
      }
      if (week > 1) expect(calculatorWeek(answers({ lmp }), now - 1)).toBe(week - 1);
    }
  });

  it("give the same week for a due date as for the last period it implies, across DST and leap dates", () => {
    vi.stubEnv("TZ", zone);
    for (const [year, month, day] of [[2024, 1, 29], [2026, 2, 2], [2026, 9, 26]]) {
      const lmpTime = new Date(year!, month!, day!).getTime();
      const due = toDateInput(getDueDate(lmpTime));
      expect(resolveLmp(answers({ method: "ecografia", dueDateInput: due }))).toBe(lmpTime);
      expect(resolveLmp(answers({ method: "ecografia", dueDateInput: due }))).toBe(lmpFromEcografia(dateInputToTime(due)));
      for (const days of [0, 6, 7, 69, 70, 279, 280]) {
        const now = addCalendarDays(lmpTime, days);
        const byDue = answers({ method: "ecografia", dueDateInput: due });
        const byLmp = answers({ lmp: toDateInput(lmpTime) });
        expect(calculatorWeek(byDue, now)).toBe(onboardingWeek(byDue, now));
        expect(calculatorWeek(byDue, now)).toBe(calculatorWeek(byLmp, now));
        expect(gestationSummary(resolveLmp(byDue), now)?.gestation).toEqual(getCompletedGestation(lmpTime, now));
        expect(gestationSummary(resolveLmp(byDue), now)?.dueDate).toBe(dateInputToTime(due));
      }
    }
  });

  it("refuse the same dates with the date step's own words: empty, future, past term", () => {
    vi.stubEnv("TZ", zone);
    const today = new Date(2026, 5, 15).getTime();
    expect(lmpError(resolveLmp(answers({})), today)).toBe(LMP_ERRORS.invalid);
    expect(lmpError(dateInputToTime("not-a-date"), today)).toBe(LMP_ERRORS.invalid);
    expect(lmpError(addCalendarDays(today, 1), today)).toBe(LMP_ERRORS.future);
    // A due date more than 280 days ahead implies a last period in the future.
    expect(lmpError(resolveLmp(answers({ method: "ecografia", dueDateInput: toDateInput(addCalendarDays(today, 281)) })), today)).toBe(LMP_ERRORS.future);
    expect(lmpError(resolveLmp(answers({ method: "ecografia", dueDateInput: toDateInput(addCalendarDays(today, 280)) })), today)).toBeNull();
    // Day 293 is still week 42; day 294 is week 43, past term.
    expect(getRawWeek(addCalendarDays(today, -293), today)).toBe(42);
    expect(lmpError(addCalendarDays(today, -293), today)).toBeNull();
    expect(lmpError(addCalendarDays(today, -294), today)).toBe(LMP_ERRORS.pastTerm);
    for (const lmp of [addCalendarDays(today, 1), addCalendarDays(today, -294)]) {
      expect(gestationSummary(lmp, today)).toBeNull();
      expect(onboardingWeek(answers({ lmp: toDateInput(lmp) }), today)).toBeNull();
    }
  });
});

describe("onboarding's four methods resolve to the LMP they always did (pinned values)", () => {
  it("lmp, ecografía, FIV day 3 and day 5, and conception", () => {
    vi.stubEnv("TZ", "America/Asuncion");
    const lmp = new Date(2026, 2, 1).getTime();
    expect(resolveLmp(answers({ lmp: "2026-03-01" }))).toBe(lmp);
    // 280 days after 1 March 2026 is 6 December 2026.
    expect(resolveLmp(answers({ method: "ecografia", dueDateInput: "2026-12-06" }))).toBe(lmp);
    // Transfer day − (14 + embryo age): 20 March with a day-5 embryo, 18 March with a day-3 one.
    expect(resolveLmp(answers({ method: "fiv", fivTransferDate: "2026-03-20", fivEmbryoDay: 5 }))).toBe(lmp);
    expect(resolveLmp(answers({ method: "fiv", fivTransferDate: "2026-03-18", fivEmbryoDay: 3 }))).toBe(lmp);
    // Conception − 14 days.
    expect(resolveLmp(answers({ method: "conception", conceptionDateInput: "2026-03-15" }))).toBe(lmp);
    for (const method of ["lmp", "ecografia", "fiv", "conception"] as const) {
      expect(resolveLmp(answers({ method }))).toBeNull();
    }
    // Week 11 on 10 May 2026 (70 days), and the preview's due date.
    const may10 = new Date(2026, 4, 10).getTime();
    expect(gestationSummary(lmp, may10)).toEqual({ gestation: { weeks: 10, days: 0 }, week: 11, dueDate: new Date(2026, 11, 6).getTime() });
  });
});

describe("one implementation", () => {
  it("onboarding and the calculator both use lib/onboarding/dates, not their own date math", () => {
    const read = (file: string) => readFileSync(path.join(import.meta.dirname, "..", "..", file), "utf8");
    const onboarding = read("components/Onboarding.tsx");
    const step = read("components/onboarding/LmpStep.tsx");
    const calculator = read("components/calculator/DueDateCalculator.tsx");
    expect(onboarding).toMatch(/from "@\/lib\/onboarding\/dates"/);
    expect(step).toMatch(/from "@\/lib\/onboarding\/dates"/);
    expect(calculator).toMatch(/from "@\/lib\/onboarding\/dates"/);
    for (const source of [onboarding, step, calculator]) {
      expect(source).not.toMatch(/lmpFromEcografia\(|getRawWeek\(|T00:00:00/);
    }
  });
});
