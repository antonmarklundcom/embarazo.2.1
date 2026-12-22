import { emptySnapshot, type CompanionSnapshot } from "./fields";

// Plan 2.2 — "ya nació" in what companions are served.
//
// Companions learn two things: that the baby was born, and the age in
// completed weeks. Never the birth date: no field here or on the wire can
// carry one (`birthDate` is in FORBIDDEN_COMPANION_FIELDS).
//
// How it is stored without a new column: the snapshot row's `week` is an
// integer no client can set outside 1–45 (the route's schema), so the server
// uses values outside that range for the states that are not a pregnancy week:
//
//   1000 + n   born, n completed weeks old
//   0          the birth was shared and then withdrawn: serve nothing
//
// Only the functions below read or write those values. A row a server without
// this file wrote is always a plain week and reads as one.

export const MAX_BABY_AGE_WEEKS = 260;
const BORN_BASE = 1000;
const WITHDRAWN = 0;
const MAX_PREGNANCY_WEEK = 45;

/** What the phone says it is publishing. Absent: an app that cannot say. */
export const PUBLISH_PHASES = ["pregnancy", "born"] as const;
export type PublishPhase = (typeof PUBLISH_PHASES)[number];

export type StoredPhase = "pregnancy" | "born" | "withdrawn";

export function storedPhase(week: number | null): StoredPhase {
  if (week === WITHDRAWN) return "withdrawn";
  return week !== null && week >= BORN_BASE ? "born" : "pregnancy";
}

/** The three columns that hold a pregnancy, as they are stored for each state. */
export function bornColumns(babyAgeWeeks: number) {
  const weeks = Math.min(MAX_BABY_AGE_WEEKS, Math.max(0, Math.floor(babyAgeWeeks)));
  return { week: BORN_BASE + weeks, dueDate: null, nextAppointmentAt: null };
}
export const WITHDRAWN_COLUMNS = { week: WITHDRAWN, dueDate: null, nextAppointmentAt: null } as const;

/** A stored row as the snapshot companions are served. A value it does not recognise serves nothing. */
export function snapshotFromRow(row: {
  week: number | null;
  dueDate: number | null;
  nextAppointmentAt: number | null;
  babyName: string | null;
  updatedAt: number;
}): CompanionSnapshot {
  const { week, babyName, updatedAt } = row;
  if (week === null || (week >= 1 && week <= MAX_PREGNANCY_WEEK)) {
    return { week, dueDate: row.dueDate, nextAppointmentAt: row.nextAppointmentAt, babyName, born: false, babyAgeWeeks: null, updatedAt };
  }
  if (week >= BORN_BASE && week <= BORN_BASE + MAX_BABY_AGE_WEEKS) {
    return { ...emptySnapshot(updatedAt), babyName, born: true, babyAgeWeeks: week - BORN_BASE };
  }
  return emptySnapshot(updatedAt);
}
