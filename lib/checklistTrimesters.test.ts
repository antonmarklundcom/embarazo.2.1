import { describe, expect, it } from "vitest";

import { openTrimesterToDo, trimesterToDoKey, trimesterToDos } from "./checklistTrimesters";
import { CHECKLISTS } from "./checklists";
import { PRECONCEPTION_ITEMS } from "./preconception";
import { getTrimester } from "./pregnancy";
import { isSharedTaskKey } from "./sharing/fields";
import { getWeek } from "./weeks";

describe("the checklist by trimester", () => {
  it("has at least five to-dos in each trimester", () => {
    for (const trimester of [1, 2, 3] as const) {
      expect(trimesterToDos(trimester).length, `trimestre ${trimester}`).toBeGreaterThanOrEqual(5);
    }
  });

  it("only quotes live week tips, each in its own trimester, linking to its week", () => {
    for (const trimester of [1, 2, 3] as const) {
      for (const item of trimesterToDos(trimester)) {
        expect(getTrimester(item.week)).toBe(trimester);
        expect(item.text).toBe(getWeek(item.week).tip);
        expect(item.href).toBe(`/semana/${item.week}`);
      }
    }
  });

  it("gives each to-do its own tick key, apart from every other checklist and from the family's", () => {
    const keys = [1, 2, 3].flatMap((t) => trimesterToDos(t as 1 | 2 | 3).map((i) => i.key));
    expect(new Set(keys).size).toBe(keys.length);
    expect(trimesterToDoKey(32)).toBe("trimestre-semana-32");
    const otherKeys = new Set([
      ...CHECKLISTS.flatMap((group) => group.items.map((item) => item.key)),
      ...PRECONCEPTION_ITEMS.map((item) => item.key),
    ]);
    for (const key of keys) {
      expect(otherKeys.has(key), key).toBe(false);
      // Her ticks are hers: no key can be assigned to, or read by, a companion.
      expect(isSharedTaskKey(key), key).toBe(false);
    }
  });

  it("lists each week once, in order", () => {
    const weeks = [1, 2, 3].flatMap((t) => trimesterToDos(t as 1 | 2 | 3).map((i) => i.week));
    expect(new Set(weeks).size).toBe(weeks.length);
    expect([...weeks].sort((a, b) => a - b)).toEqual(weeks);
  });
});

describe("the one open to-do on Hoy", () => {
  const none = new Set<string>();

  it("is the latest to-do of her trimester she has already reached", () => {
    // First trimester to-dos: weeks 3, 4, 8, 11, 13.
    expect(openTrimesterToDo(1, 11, none)?.week).toBe(11);
    expect(openTrimesterToDo(1, 10, none)?.week).toBe(8);
  });

  it("moves to the one before once that is ticked, then to the next ahead", () => {
    const done = new Set([trimesterToDoKey(11), trimesterToDoKey(8)]);
    expect(openTrimesterToDo(1, 11, done)?.week).toBe(4);
    const allReached = new Set([3, 4, 8, 11].map(trimesterToDoKey));
    expect(openTrimesterToDo(1, 11, allReached)?.week).toBe(13);
  });

  it("shows the first one ahead when she has not reached any yet", () => {
    // Second trimester to-dos start at week 18.
    expect(openTrimesterToDo(2, 14, none)?.week).toBe(18);
  });

  it("is null once every to-do of her trimester is done, and ignores the other trimesters", () => {
    const allThird = new Set(trimesterToDos(3).map((item) => item.key));
    expect(openTrimesterToDo(3, 40, allThird)).toBeNull();
    // A first-trimester task left open does not follow her into the third.
    expect(openTrimesterToDo(3, 30, none)?.week).toBe(30);
  });

  it("is not hidden by ticks on other lists", () => {
    const otherLists = new Set(["bolso-cedula", "preconcep-acido-folico", "11"]);
    expect(openTrimesterToDo(1, 11, otherLists)?.week).toBe(11);
  });
});
