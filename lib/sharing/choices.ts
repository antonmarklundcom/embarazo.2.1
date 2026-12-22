import { emptySnapshot, type CompanionSnapshot } from "./fields";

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
//
// Plan 2.2 adds a third choice, the birth. It works the other way round: it is
// NOT shared until she says yes. Nobody she invited to follow a pregnancy is
// told the baby was born just because she wrote the date down for herself.

export const OPTIONAL_FIELDS = ["babyName", "nextAppointmentAt"] as const satisfies readonly (keyof CompanionSnapshot)[];
export type OptionalField = (typeof OPTIONAL_FIELDS)[number];

/** Everything `set-field` can name. */
export const CHOICE_FIELDS = [...OPTIONAL_FIELDS, "birth"] as const;
export type ChoiceField = (typeof CHOICE_FIELDS)[number];

/** `true`: shared. `false`: she left it out (or, for the birth, has not said yes). */
export type FieldChoices = Record<ChoiceField, boolean>;

/** What a phone that does not know her choices may send of them: nothing. */
export const NOTHING_OPTIONAL: Readonly<FieldChoices> = { babyName: false, nextAppointmentAt: false, birth: false };

/** The snapshot with every field she left out removed. */
export function applyFieldChoices(choices: FieldChoices, snapshot: CompanionSnapshot): CompanionSnapshot {
  // Plan 2.2: a birth she has not agreed to share is not served in part.
  if (snapshot.born && choices.birth !== true) return emptySnapshot(snapshot.updatedAt);
  const out = { ...snapshot };
  for (const field of OPTIONAL_FIELDS) if (choices[field] !== true) out[field] = null;
  return out;
}

/** Read choices off the wire or out of storage. Not an object: unknown (null). A field that is not exactly `true`: left out. */
export function parseFieldChoices(value: unknown): FieldChoices | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  return { babyName: raw.babyName === true, nextAppointmentAt: raw.nextAppointmentAt === true, birth: raw.birth === true };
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

/** Plan 2.2: here the row means YES. No row: the birth is not shared. */
export const BIRTH_SHARED_KEY = `${RESERVED_PREFIX}share:birth`;

/** Reserved rows are never part of anybody's task list. */
export function isReservedTaskKey(itemKey: string): boolean {
  return itemKey.startsWith(RESERVED_PREFIX);
}
