"use client";

import { hasPersonalSetup } from "./onboarding/hasSetup";
import { useCalendarClock } from "./useCalendarClock";
import { useLiveQuery } from "dexie-react-hooks";
import { db, notDeleted } from "./db";
import {
  getCurrentWeek,
  getTrimester,
  getDaysRemainingForDueDate,
  getCompletedGestation,
  GESTATION_DAYS,
  type CompletedGestation,
} from "./pregnancy";
import type { Trimester } from "./types";
import type { AppMode, BabyIdentity, Pregnancy, Role } from "./db";
import type { PregnancyAnswers } from "./onboarding/personalisation";
import { isTrackingPaused } from "./pausa/state";

/**
 * K9-F5's three answers are spread into `ProfileState` rather than nested,
 * so that the state itself satisfies `PregnancyAnswers` and every consumer —
 * the article rail, `/derechos`, the checklist — can pass the profile straight
 * to a personalisation function without unpacking it first.
 */
export interface ProfileState extends PregnancyAnswers {
  /** Shared local calendar-clock snapshot for derived values in this render. */
  now: number;
  loading: boolean;
  hasProfile: boolean;
  hasPersonalSetup: boolean;
  /** "embarazada" (default) or "planeando" — see build spec §3. */
  mode: AppMode;
  /** Relationship role (B1). Defaults to "mama" — see lib/roleCopy.ts. */
  role: Role;
  /** Piece 0.13 — "Pausar el seguimiento" is on (`lib/pausa/state.ts`). */
  paused: boolean;
  hasPregnancy: boolean;
  /** Baby identity/twins (B2). Empty array when no nickname has been set. */
  babies: BabyIdentity[];
  department?: string;
  city?: string;
  nextAppointment?: number;
  /** C8: the sanatorio number the user saved on /emergencia, if any. */
  sanatorioPhone?: string;
  lmpDate?: number;
  dueDate?: number;
  week?: number;
  trimester?: Trimester;
  daysRemaining?: number;
  /** Medical completed-weeks gestation (carné convention, build spec §1). */
  completed?: CompletedGestation;
  /** B3: which method produced the stored LMP. Defaults to "lmp". */
  method?: NonNullable<Pregnancy["method"]>;
  /** B3: adjustable pregnancy length in days. Defaults to GESTATION_DAYS (280). */
  gestationDays?: number;
  /** B3: planned delivery date, separate from the estimated due date. */
  plannedDeliveryDate?: number;
  /** Growth plan item 9: the day the baby was born, once she has said so. */
  birthDate?: number;
  /** When she said so — the Ajustes undo lasts 30 days from it. */
  birthRecordedAt?: number;
}

/**
 * Live-reads the on-device profile + pregnancy and derives week/trimester.
 * Returns loading=true until the first IndexedDB read resolves.
 */
export function useProfile(): ProfileState {
  const now = useCalendarClock();
  const data = useLiveQuery(async () => {
    const profile = notDeleted(await db().profile.toArray());
    const pregnancy = notDeleted(await db().pregnancy.toArray());
    return {
      profile: profile[0] ?? null,
      pregnancy: pregnancy[0] ?? null,
    };
  }, []);

  if (data === undefined) {
    return {
      now,
      loading: true,
      hasProfile: false,
      hasPersonalSetup: false,
      mode: "embarazada",
      babies: [],
      role: "mama",
      paused: false,
      hasPregnancy: false,
    };
  }

  const { profile, pregnancy } = data;
  if (!profile) {
    return {
      now,
      loading: false,
      hasProfile: false,
      hasPersonalSetup: false,
      mode: "embarazada",
      babies: [],
      role: "mama",
      paused: false,
      hasPregnancy: false,
    };
  }

  const mode: AppMode = profile.mode ?? "embarazada";
  const role: Role = profile.role ?? "mama";
  const base = {
    now,
    loading: false,
    hasProfile: true,
    hasPersonalSetup: hasPersonalSetup(profile),
    mode,
    babies: profile.babies ?? [],
    role,
    paused: isTrackingPaused(profile),
    department: profile.department,
    city: profile.city,
    nextAppointment: profile.nextAppointment,
    sanatorioPhone: profile.sanatorioPhone,
    // K9-F5. Absent stays absent — no defaults here, because "she skipped the
    // question" and "she answered no" are different states downstream.
    firstPregnancy: profile.firstPregnancy,
    careSetting: profile.careSetting,
    workSituation: profile.workSituation,
  };

  // "Planeando" users (and any profile without a pregnancy record yet) have no
  // gestational week. Mode switching never deletes the pregnancy row, so a
  // returning user keeps her data.
  if (!pregnancy) {
    return { ...base, hasPregnancy: false };
  }

  const week = getCurrentWeek(pregnancy.lmpDate, now);
  const gestationDays = pregnancy.gestationDays ?? GESTATION_DAYS;
  return {
    ...base,
    hasPregnancy: true,
    lmpDate: pregnancy.lmpDate,
    dueDate: pregnancy.dueDate,
    week,
    trimester: getTrimester(week),
    // Legacy FPP values were saved using elapsed-day arithmetic. A DST edge
    // can make their displayed date differ from a fresh calendar calculation.
    // Keep her saved FPP until she explicitly edits the date or duration.
    daysRemaining: getDaysRemainingForDueDate(pregnancy.dueDate, now),
    completed: getCompletedGestation(pregnancy.lmpDate, now),
    method: pregnancy.method ?? "lmp",
    gestationDays,
    plannedDeliveryDate: pregnancy.plannedDeliveryDate,
    birthDate: pregnancy.birthDate,
    birthRecordedAt: pregnancy.birthRecordedAt,
  };
}
