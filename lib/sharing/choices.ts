import type { CompanionSnapshot } from "./fields";

// Plan 2.9 — the two snapshot fields she can leave out of what every companion
// sees: the baby's nickname and the date of her next control. The week and the
// due date are what an invitation is for, so they are not optional.
//
// The SERVER holds the choice and applies it when it stores a snapshot and
// again when it serves one, so an old installed app that still sends the
// nickname cannot bring it back. The phone also leaves the value out.
//
// On the phone, a choice it does not know counts as "left out": it sends
// nothing until the server has told it what she chose.

export const OPTIONAL_FIELDS = ["babyName", "nextAppointmentAt"] as const satisfies readonly (keyof CompanionSnapshot)[];
export type OptionalField = (typeof OPTIONAL_FIELDS)[number];

/** `true`: shared. `false`: she left it out. */
export type FieldChoices = Record<OptionalField, boolean>;

/** What a phone that does not know her choices may send of them: nothing. */
export const NOTHING_OPTIONAL: Readonly<FieldChoices> = { babyName: false, nextAppointmentAt: false };

/** The snapshot with every field she left out removed. */
export function applyFieldChoices(choices: FieldChoices, snapshot: CompanionSnapshot): CompanionSnapshot {
  const out = { ...snapshot };
  for (const field of OPTIONAL_FIELDS) if (choices[field] !== true) out[field] = null;
  return out;
}

/** Read choices off the wire or out of storage. Not an object: unknown (null). A field that is not exactly `true`: left out. */
export function parseFieldChoices(value: unknown): FieldChoices | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  return { babyName: raw.babyName === true, nextAppointmentAt: raw.nextAppointmentAt === true };
}

/**
 * How the server stores "left out", with no new column: a row in
 * `companionTasks` under a reserved key. Every key a client can name there is
 * checked against the checklist (`SHARED_TASK_KEYS`), and none contains `#`,
 * so no client can write, tick or delete one of these. The row belongs to the
 * pregnancy, not to the snapshot, so it outlives the last companion leaving,
 * and account deletion removes it with the rest of the table.
 */
const RESERVED_PREFIX = "#";

export function leftOutKey(field: OptionalField): string {
  return `${RESERVED_PREFIX}left-out:${field}`;
}

/** Reserved rows are never part of anybody's task list. */
export function isReservedTaskKey(itemKey: string): boolean {
  return itemKey.startsWith(RESERVED_PREFIX);
}
