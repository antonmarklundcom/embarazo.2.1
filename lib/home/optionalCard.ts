// Plan 2.1 follow-up — Hoy shows at most ONE optional card. Three things can
// offer one: a setup question onboarding no longer asks (SetupCards), this
// trimester's open to-do ("Para hacer", TrimesterToDoCard) and this week's
// photo ("Para hoy", TodayAction). Stacked, they grow Hoy past its owner-set
// height budget (e2e/home-sections.spec.ts), so only the first one shows.
// Pure, so the rule is a table (lib/home/optionalCard.test.ts).
//
// The rule, in order:
//   1. A setup question, while one is left: it is answered or dismissed once
//      and then gone for good, so it waits the shortest.
//   2. Otherwise this trimester's next to-do.
//   3. Otherwise the photo of the week (only for a woman who already keeps one).
//   4. Otherwise nothing.
// A near control is not optional: it is the próximo control card moved to the
// top (plan 2.11), not an extra card, and it is never held back by this rule.
//
// Each source reports `true` (has a card), `false` (has none) or `null` (still
// reading the phone). A card never shows while a source above it is still
// unknown, so nothing flashes in and is then replaced.

export type OptionalCard = "setup" | "todo" | "photo";
export const OPTIONAL_ORDER: readonly OptionalCard[] = ["setup", "todo", "photo"];

export type Availability = Record<OptionalCard, boolean | null>;

export function chooseOptionalCard(available: Availability): OptionalCard | null {
  for (const card of OPTIONAL_ORDER) {
    const has = available[card];
    if (has === null) return null;
    if (has) return card;
  }
  return null;
}
