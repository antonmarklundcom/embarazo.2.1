import { describe, expect, it } from "vitest";

import { SETUP_CARDS_COPY } from "@/lib/i18n/es-PY/setupCards";

import { nextSetupCard, parseDismissed, type SetupFacts } from "./setupCards";

// Plan 2.1 — which question Hoy offers, one at a time.

const blank: SetupFacts = {
  profile: { role: "mama" },
  signedIn: true,
  avisosOffered: true,
  dismissed: [],
};
const facts = (over: Partial<SetupFacts> & { profile?: Partial<SetupFacts["profile"]> } = {}): SetupFacts => ({
  ...blank,
  ...over,
  profile: { ...blank.profile, ...over.profile },
});

describe("nextSetupCard", () => {
  const CASES: { name: string; facts: SetupFacts; expected: ReturnType<typeof nextSetupCard> }[] = [
    { name: "a new mamá is asked the perfil questions first", facts: facts(), expected: "perfil" },
    { name: "one perfil answer is enough", facts: facts({ profile: { careSetting: "ips" } }), expected: "department" },
    { name: "firstPregnancy false is an answer", facts: facts({ profile: { firstPregnancy: false } }), expected: "department" },
    { name: "a papá is never asked the perfil questions", facts: facts({ profile: { role: "papa" } }), expected: "department" },
    { name: "then the nickname", facts: facts({ profile: { careSetting: "ips", department: "capital" } }), expected: "bebe" },
    {
      name: "a blank nickname does not count",
      facts: facts({ profile: { careSetting: "ips", department: "capital", babies: [{ name: "  " }] } }),
      expected: "bebe",
    },
    {
      name: "then the invitation, when signed in",
      facts: facts({ profile: { careSetting: "ips", department: "capital", babies: [{ name: "Silvia" }] } }),
      expected: "invitar",
    },
    {
      name: "no invitation without an account",
      facts: facts({ signedIn: false, profile: { careSetting: "ips", department: "capital", babies: [{ name: "Silvia" }] } }),
      expected: "avisos",
    },
    {
      name: "no avisos card where this phone cannot have them, or already has them",
      facts: facts({ signedIn: false, avisosOffered: false, profile: { careSetting: "ips", department: "capital", babies: [{ name: "Silvia" }] } }),
      expected: null,
    },
    { name: "dismissed cards are skipped", facts: facts({ dismissed: ["perfil", "department"] }), expected: "bebe" },
    {
      name: "everything dismissed: nothing",
      facts: facts({ dismissed: ["perfil", "department", "bebe", "invitar", "avisos"] }),
      expected: null,
    },
    { name: "while the account is unknown, no invitation card", facts: facts({ signedIn: null, dismissed: ["perfil", "department", "bebe"] }), expected: "avisos" },
  ];
  for (const c of CASES) {
    it(c.name, () => expect(nextSetupCard(c.facts)).toBe(c.expected));
  }
});

describe("parseDismissed", () => {
  it("reads what was stored and refuses anything else", () => {
    expect(parseDismissed('["perfil","bebe"]')).toEqual(["perfil", "bebe"]);
    expect(parseDismissed(null)).toEqual([]);
    expect(parseDismissed("not json")).toEqual([]);
    expect(parseDismissed('{"a":1}')).toEqual([]);
    expect(parseDismissed('["perfil",3]')).toEqual(["perfil"]);
  });
});

describe("the copy", () => {
  it("has a title and a line for every card, and never scolds", () => {
    for (const card of Object.values(SETUP_CARDS_COPY.cards)) {
      expect(card.title.length).toBeGreaterThan(0);
      expect(`${card.title} ${card.text}`).not.toMatch(/\b(todavía no|olvidaste|falta|deberías)\b/i);
    }
  });
});
