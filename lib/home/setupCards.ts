// Plan 2.1 — the questions onboarding stopped asking (perfil, departamento,
// apodo, invitación, avisos) become cards on Hoy she can answer or dismiss.
// Pure, so which card shows is decided here and tested
// (lib/home/setupCards.test.ts).
//
// One card at a time, in this order; a card is gone once it is answered (read
// back from her profile) or dismissed ("Ahora no", remembered on this phone).
// Nothing new is stored on the profile: an answer goes to the same field the
// onboarding step wrote, and a dismissal is a device preference.

import type { Profile } from "@/lib/db";

export const SETUP_CARDS = ["perfil", "department", "bebe", "invitar", "avisos"] as const;
export type SetupCardId = (typeof SETUP_CARDS)[number];

/** The localStorage key for dismissed cards (a JSON array of ids). */
export const SETUP_DISMISSED_KEY = "mibebe.setupCards.dismissed";

export interface SetupFacts {
  profile: Pick<Profile, "role" | "department" | "babies" | "firstPregnancy" | "careSetting" | "workSituation">;
  /** Signed in, so an invitation can be made. `null` while unknown. */
  signedIn: boolean | null;
  /**
   * This phone can receive avisos and is not subscribed yet. `null` while
   * unknown, `false` when it cannot (no push in this deployment, an iPhone
   * without the app installed is still offered: the step explains it).
   */
  avisosOffered: boolean | null;
  dismissed: readonly string[];
}

function answered(id: SetupCardId, facts: SetupFacts): boolean {
  const p = facts.profile;
  switch (id) {
    case "perfil":
      // Her own three questions; a partner or family member is never asked.
      return (
        p.role !== "mama" ||
        p.firstPregnancy !== undefined ||
        p.careSetting !== undefined ||
        p.workSituation !== undefined
      );
    case "department":
      return Boolean(p.department);
    case "bebe":
      return Boolean(p.babies?.some((baby) => baby.name?.trim()));
    case "invitar":
      return facts.signedIn !== true;
    case "avisos":
      return facts.avisosOffered !== true;
  }
}

/** The one card to show now, or null. */
export function nextSetupCard(facts: SetupFacts): SetupCardId | null {
  return SETUP_CARDS.find((id) => !facts.dismissed.includes(id) && !answered(id, facts)) ?? null;
}

export function parseDismissed(raw: string | null): string[] {
  try {
    const value: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}
