import { describe, expect, it } from "vitest";

import {
  NOTHING_OPTIONAL,
  OPTIONAL_FIELDS,
  applyFieldChoices,
  isReservedTaskKey,
  leftOutKey,
  parseFieldChoices,
  type FieldChoices,
} from "./choices";
import { SHARED_TASK_KEYS, buildSnapshot, emptySnapshot } from "./fields";

const SNAPSHOT = buildSnapshot({ week: 24, dueDate: 2, nextAppointmentAt: 3, babyName: "Silvia", now: 4 });

describe("the fields she can leave out", () => {
  it("passes on only a field whose choice is exactly true", () => {
    expect(applyFieldChoices({ babyName: true, nextAppointmentAt: true, birth: false }, SNAPSHOT)).toEqual(SNAPSHOT);
    expect(applyFieldChoices(NOTHING_OPTIONAL, SNAPSHOT)).toEqual({ ...SNAPSHOT, babyName: null, nextAppointmentAt: null });
    // Missing or malformed counts as left out.
    expect(applyFieldChoices({} as FieldChoices, SNAPSHOT)).toMatchObject({ babyName: null, nextAppointmentAt: null });
    expect(applyFieldChoices({ babyName: "true" } as unknown as FieldChoices, SNAPSHOT).babyName).toBeNull();
  });

  it("reads an absent answer as unknown and a partial one as left out", () => {
    expect(parseFieldChoices(undefined)).toBeNull();
    expect(parseFieldChoices("x")).toBeNull();
    expect(parseFieldChoices({ babyName: true })).toEqual({ babyName: true, nextAppointmentAt: false, birth: false });
    expect(parseFieldChoices({ babyName: 1, nextAppointmentAt: "yes" })).toEqual(NOTHING_OPTIONAL);
  });

  it("plan 2.2: a birth is all or nothing, and only with an exact yes", () => {
    const born = buildSnapshot({ week: 42, dueDate: 2, nextAppointmentAt: 3, babyName: "Silvia", babyAgeWeeks: 5, now: 4 });
    expect(born).toEqual({ week: null, dueDate: null, nextAppointmentAt: null, babyName: "Silvia", born: true, babyAgeWeeks: 5, updatedAt: 4 });
    const on = { babyName: true, nextAppointmentAt: true };
    expect(applyFieldChoices({ ...on, birth: true }, born)).toEqual(born);
    expect(applyFieldChoices({ ...on, birth: true, babyName: false }, born)).toEqual({ ...born, babyName: null });
    for (const choices of [{ ...on, birth: false }, on, { ...on, birth: "true" }]) {
      expect(applyFieldChoices(choices as FieldChoices, born)).toEqual(emptySnapshot(4));
    }
  });

  it("stores under keys no client can name: none is a checklist key, and none could be", () => {
    for (const field of OPTIONAL_FIELDS) {
      expect(isReservedTaskKey(leftOutKey(field))).toBe(true);
      expect(leftOutKey(field).length).toBeLessThanOrEqual(64); // the column
      expect(SHARED_TASK_KEYS).not.toContain(leftOutKey(field));
    }
    expect(SHARED_TASK_KEYS.filter(isReservedTaskKey)).toEqual([]);
  });
});
