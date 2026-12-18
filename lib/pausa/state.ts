// Piece 0.13 — "Pausar el seguimiento", the pure half.
//
// The pause is ONE optional field on the profile row, `pausedAt`:
//   * a number (epoch ms) while the pregnancy tracking is paused;
//   * `null` once she resumed (null, not absent: the sync payload drops
//     `undefined` keys, and an explicit null is what tells a second phone the
//     pause is over);
//   * absent on every row written before this piece, which reads as "not
//     paused" — nobody's app goes quiet because they updated.
//
// It is plain, un-indexed data on an existing record, so it rides the profile
// row's sync and the backup file with no Dexie version bump and no server
// column. Nothing here touches storage, so every rule is unit-testable.

import type { AppMode } from "@/lib/db";
import type { PushCategory } from "@/lib/push/categories";
import { normaliseCategories } from "@/lib/push/categories";
import { weekStartTimes } from "@/lib/push/weekly";
import { babyAgeTimes } from "@/lib/baby/push";

/** The stored shape this piece adds to `Profile`. */
export interface PauseFields {
  pausedAt?: number | null;
}

/** True while tracking is paused. Anything but a number means "not paused". */
export function isTrackingPaused(profile: PauseFields | null | undefined): boolean {
  return typeof profile?.pausedAt === "number" && Number.isFinite(profile.pausedAt);
}

/** The patch that pauses (stamped now) or resumes (explicit null). */
export function pausePatch(paused: boolean, now: number = Date.now()): { pausedAt: number | null } {
  return { pausedAt: paused ? now : null };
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
