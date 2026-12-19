import { describe, expect, it } from "vitest";

import { chooseOptionalCard, type Availability } from "./optionalCard";

// The "one optional card on Hoy" rule, as a table.

const CASES: { name: string; available: Availability; expected: ReturnType<typeof chooseOptionalCard> }[] = [
  { name: "all three: the setup question", available: { setup: true, todo: true, photo: true }, expected: "setup" },
  { name: "no setup question left: the to-do", available: { setup: false, todo: true, photo: true }, expected: "todo" },
  { name: "nothing to do: the photo", available: { setup: false, todo: false, photo: true }, expected: "photo" },
  { name: "nothing at all", available: { setup: false, todo: false, photo: false }, expected: null },
  { name: "setup still reading: nothing yet, even with a to-do", available: { setup: null, todo: true, photo: true }, expected: null },
  { name: "to-do still reading after no setup: nothing yet", available: { setup: false, todo: null, photo: true }, expected: null },
  { name: "a known winner does not wait for lower ones", available: { setup: true, todo: null, photo: null }, expected: "setup" },
  { name: "the to-do does not wait for the photo", available: { setup: false, todo: true, photo: null }, expected: "todo" },
];

describe("chooseOptionalCard", () => {
  for (const c of CASES) it(c.name, () => expect(chooseOptionalCard(c.available)).toBe(c.expected));

  it("never returns more than one card", () => {
    const values = [true, false, null] as const;
    for (const setup of values) for (const todo of values) for (const photo of values) {
      const chosen = chooseOptionalCard({ setup, todo, photo });
      expect(chosen === null || typeof chosen === "string").toBe(true);
    }
  });
});
