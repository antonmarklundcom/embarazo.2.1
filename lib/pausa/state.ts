// Piece 0.13 — "Pausar el seguimiento", the pure half (from PR 186).
//
// Rebuilt on the server-authority design: the pause is NOT a profile field any
// more (a synced field let an unsynced phone pause or resume her). It lives on
// the server (`pregnancies.pausedAt`) and in this phone's own state
// (`lib/pausa/client.ts`, `mibebe.pause.state`). What stays here are the pure
// rules: where the action is offered, what a pause silences, and the weekly
// schedule that reads the mode and the pause. Unit-testable, no storage.

import type { AppMode } from "@/lib/db";
import type { PushCategory } from "@/lib/push/categories";
import { normaliseCategories } from "@/lib/push/categories";
import { weekStartTimes } from "@/lib/push/weekly";
import { babyAgeTimes } from "@/lib/baby/push";

/**
 * 0.13 — this phone's pause state (`lib/pausa/client.ts`). A new key, per
 * account, never synced, not in the backup. Cleared by device wipe and by an
 * acknowledged account deletion (`clearPauseState`).
 */
export const PAUSE_STATE_KEY = "mibebe.pause.state";
/** Fired on `window` whenever this phone's pause state changes. */
export const PAUSE_CHANGED_EVENT = "mibebe:pause-changed";

export function clearPauseState(): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(PAUSE_STATE_KEY);
      // The push client's note that it sent empty schedules (lib/push/client.ts).
      localStorage.removeItem("mibebe.push.pauseApplied");
    }
    if (typeof window !== "undefined") window.dispatchEvent(new Event(PAUSE_CHANGED_EVENT));
  } catch {
    // Storage blocked: nothing stored to clear.
  }
}

/**
 * Where the action is offered.
 *
 * Only in pregnancy mode, with a pregnancy on the phone, before the birth is
 * recorded. Planning mode has no pregnancy notices or family week to quiet,
 * and baby mode ("ya nació") is a different stage the pause was not designed
 * for. RESUMING is always offered while a pause is stored, whatever the mode,
 * so a pause can never get stuck.
 */
export function canOfferPause(input: {
  mode: AppMode;
  hasPregnancy: boolean;
  birthDate?: number;
}): boolean {
  return input.mode === "embarazada" && input.hasPregnancy && input.birthDate === undefined;
}

/**
 * The push categories a pause silences: the weekly "tu semana nueva", the
 * control reminders, and the mimos from her family. Her stored opt-ins are
 * NOT changed — only what this phone publishes to the server and to its own
 * service worker — so resuming brings back exactly what her settings ask for
 * without asking permission again.
 */
export const PAUSE_SILENCED_CATEGORIES: readonly PushCategory[] = [
  "consejos",
  "recordatorios",
  "mimos",
];

/** What this phone may actually be poked for, given her opt-ins and the pause. */
export function categoriesWhilePaused(
  categories: readonly PushCategory[],
  paused: boolean,
): PushCategory[] {
  const selected = normaliseCategories(categories);
  if (!paused) return selected;
  return selected.filter((category) => !PAUSE_SILENCED_CATEGORIES.includes(category));
}

/**
 * Her OWN weekly schedule ("semana nueva" or, after the birth, the baby's
 * birthdays), deciding from BOTH the mode and the pause.
 *
 *   * paused                              → [] (nothing)
 *   * baby born                           → the baby's birthdays
 *   * planning mode with a pregnancy row  → [] (planning has no pregnancy week)
 *   * pregnancy mode                      → her week turnovers
 *   * no pregnancy of her own             → null: the caller falls through to
 *     the pregnancy she accompanies, or the plain weekly slot.
 */
export function ownWeeklyTimes(
  input: {
    paused: boolean;
    mode?: AppMode;
    lmpDate?: number;
    birthDate?: number;
  },
  now: number = Date.now(),
): number[] | null {
  if (input.paused) return [];
  if (typeof input.birthDate === "number") return babyAgeTimes(input.birthDate, now);
  if (typeof input.lmpDate === "number") {
    return input.mode === "planeando" ? [] : weekStartTimes(input.lmpDate, now);
  }
  return null;
}

/**
 * Fix round 1 (finding 12): the accompanied pregnancy a companion's own
 * schedule (weekly tip, control reminder) is built from. The phone schedules
 * one; it is the first one that is NOT paused, so a companion of one paused
 * and one active pregnancy keeps the active one's reminders and gets none for
 * the paused one. Only when every accompanied pregnancy is paused is a paused
 * one returned (and the caller schedules nothing for it).
 */
export function accompaniedView<T extends { role: string; paused?: boolean }>(views: readonly T[]): T | undefined {
  const companions = views.filter((view) => view.role !== "owner");
  return companions.find((view) => view.paused !== true) ?? companions[0];
}
