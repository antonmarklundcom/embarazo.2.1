import "server-only";

import { and, desc, eq, gt, isNull, or, sql } from "drizzle-orm";

import type { Database } from "./db";
import {
  companionCheers,
  companionSnapshots,
  companionTasks,
  invites,
  pregnancies,
  pregnancyMembers,
} from "./schema";
import type { MemberRole } from "@/lib/sharing/fields";

// BUILD-PLAN V2 — the storage half of family sharing.
//
// Same shape as A3's `SyncBackend` (`lib/server/sync.ts`) and for the same
// reason: `lib/server/sharing.ts` holds the decisions — who may read whose
// pregnancy, which fields a role is entitled to, what a second acceptance of an
// invite means — and those decisions were the only part of this app with no
// unit tests at all, because reaching them meant reaching MySQL. Everything
// below is the part that talks to the database; everything in `sharing.ts` is
// the part worth asserting, and `sharing.test.ts` runs it over a Map.
//
// **This file is the only place under `lib/server/` that queries the sharing
// tables.** `sharing.test.ts` asserts that as text, the way `admin.test.ts`
// asserts its own privacy scan — an "optimisation" that reaches around the
// interface would take the rules out of the tests without failing any of them.
//
// Two rules about what belongs here:
//
//   1. **No policy.** Nothing here checks a role or decides what a companion
//      may see. A backend method that took a `MemberRole` and returned
//      different data for different roles would be a rule hiding in the
//      storage layer, untested and duplicated in every future backend.
//
//   2. **`revokedAt IS NULL` is the exception, and it stays in the query.**
//      E1's promise is that revoking access is immediate rather than eventually
//      — there is no cache and no session copy of a role to go stale — and that
//      holds because a revoked membership is not *readable*, not because
//      something remembers to filter it afterwards. Applying it in `sharing.ts`
//      instead would move the one thing in this file that is load-bearing into
//      a place where a caller could forget it.

/** A membership as stored. Only ever handed out when it is live. */
export interface StoredMembership {
  pregnancyId: string;
  userId: string;
  role: MemberRole;
  /** K8 — the control this member said they would come to, if any. */
  accompanyingAt: number | null;
  createdAt: Date;
}

/**
 * An invite as stored, with every field the acceptance rules look at.
 *
 * 0.7: no code. `codeDigest` is how it was found; `publicId` is how support
 * and the owner name it.
 */
export interface StoredInvite {
  codeDigest: string;
  publicId: string;
  pregnancyId: string;
  role: MemberRole;
  expiresAt: Date;
  acceptedAt: Date | null;
  acceptedByUserId: string | null;
  revokedAt: Date | null;
}

/**
 * A snapshot row, flags and all.
 *
 * The K3 flags travel with the values deliberately: `readSnapshotFor` re-applies
 * the levels from what is *stored*, so switching a level off takes effect even
 * if the owner's device never publishes again.
 */
export interface StoredSnapshot {
  pregnancyId: string;
  week: number | null;
  dueDate: number | null;
  nextAppointmentAt: number | null;
  babyName: string | null;
  updatedAt: number;
  sharePeso: boolean;
  sharePataditas: boolean;
  shareFotos: boolean;
  weightGrams: number | null;
  weightAt: number | null;
  kickCount: number | null;
  kickAt: number | null;
}

export interface StoredTask {
  itemKey: string;
  doneAt: number | null;
  updatedAt: number;
}

export interface StoredCheer {
  cheerId: string;
  createdAt: number;
  seenAt: number | null;
}

/**
 * `insertPregnancy` rejected because this owner already has a pregnancy.
 *
 * Part of the `SharingBackend` contract, not an implementation detail:
 * `ensurePregnancyForOwner` recovers from the read-then-insert race only when
 * it catches *this* class. A backend that swallowed the duplicate, or threw a
 * generic Error for it, would turn a harmless lost race into a 500.
 */
export class DuplicatePregnancyError extends Error {
  constructor(
    public readonly ownerUserId: string,
    options?: { cause?: unknown },
  ) {
    super("This owner already has a pregnancy.", options);
    this.name = "DuplicatePregnancyError";
  }
}

/**
 * Is this a MySQL duplicate-key failure (ER_DUP_ENTRY / errno 1062)?
 *
 * Drizzle 0.45 wraps driver errors in `DrizzleQueryError` and keeps the mysql2
 * error on `.cause`, so the code is looked for along the cause chain rather
 * than on the top-level error only. Pure, so it is unit-tested without MySQL.
 */
export function isMysqlDuplicateEntry(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth++) {
    const fields = current as { code?: unknown; errno?: unknown; cause?: unknown };
    if (fields.code === "ER_DUP_ENTRY" || fields.errno === 1062) return true;
    current = fields.cause;
  }
  return false;
}

/**
 * 0.7 — the database is behind the code: migration 0019 has not run, so a
 * column (or table) this code names does not exist yet (ER_BAD_FIELD_ERROR
 * 1054, ER_NO_SUCH_TABLE 1146). Sharing and the support console answer a calm
 * "no disponible" instead of a 500 loop; login and the rest of admin never
 * touch these columns.
 */
export function isSchemaBehindError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth++) {
    const fields = current as { code?: unknown; errno?: unknown; cause?: unknown };
    if (fields.code === "ER_BAD_FIELD_ERROR" || fields.errno === 1054) return true;
    if (fields.code === "ER_NO_SUCH_TABLE" || fields.errno === 1146) return true;
    current = fields.cause;
  }
  return false;
}

/** 0.7 — the pareja's sharing levels as the server holds them. */
export interface StoredSharingAuthority {
  revision: number;
  sharePeso: boolean;
  sharePataditas: boolean;
  shareFotos: boolean;
}

/** 0.13 — the pause as the server holds it. */
export interface StoredPause {
  pausedAt: number | null;
  revision: number;
  lastPauseId: string | null;
}

export interface SharingBackend {
  // -- 0.13: the pause, on the pregnancy ------------------------------------
  /** Null when the pregnancy does not exist. */
  findPause(pregnancyId: string): Promise<StoredPause | null>;
  /**
   * Write the pause state, ONLY if the stored revision is still
   * `expectedRevision` (in the UPDATE itself). True when it applied.
   */
  writePause(
    pregnancyId: string,
    expectedRevision: number,
    next: { pausedAt: number; lastPauseId: string },
  ): Promise<boolean>;
  /** Resume: clears `pausedAt` and bumps the revision; never touches `lastPauseId`. */
  writeResume(pregnancyId: string, expectedRevision: number): Promise<boolean>;

  // -- 0.7: the sharing-level authority, on the pregnancy -------------------
  /** Null when the pregnancy does not exist. */
  findSharingAuthority(pregnancyId: string): Promise<StoredSharingAuthority | null>;
  /**
   * Replace the levels and bump the revision, ONLY if the stored revision is
   * still `expectedRevision` (the condition is in the UPDATE itself). True
   * when it applied.
   */
  writeSharingAuthority(
    pregnancyId: string,
    expectedRevision: number,
    levels: { sharePeso: boolean; sharePataditas: boolean; shareFotos: boolean },
  ): Promise<boolean>;
  /**
   * Project the levels onto the snapshot row, if there is one: the flags, and
   * for every level that is OFF its stored values AND their timestamps nulled,
   * in the same statement. OFF then ON never shows an old value.
   */
  projectSnapshotLevels(
    pregnancyId: string,
    levels: { sharePeso: boolean; sharePataditas: boolean; shareFotos: boolean },
  ): Promise<void>;

  // -- pregnancies ----------------------------------------------------------
  /** The owner's pregnancy id, or null. */
  findPregnancyByOwner(ownerUserId: string): Promise<string | null>;
  /**
   * Create one. **MUST reject with `DuplicatePregnancyError`** when the owner
   * already has a pregnancy — and with nothing else for that case. The unique
   * index is what settles the read-then-insert race (see schema.ts), and
   * `ensurePregnancyForOwner` recovers by checking `instanceof
   * DuplicatePregnancyError`; any other error is a real failure and is re-thrown.
   */
  insertPregnancy(row: {
    id: string;
    ownerUserId: string;
    updatedAt: number;
  }): Promise<void>;
  /** Who owns it, for the cheer that needs somebody to poke. */
  findPregnancyOwner(pregnancyId: string): Promise<string | null>;

  // -- memberships ----------------------------------------------------------
  insertMembership(row: {
    id: string;
    pregnancyId: string;
    userId: string;
    role: MemberRole;
  }): Promise<void>;
  /**
   * Insert, or update the existing row for this (pregnancy, user).
   *
   * Re-accepting an invite un-revokes rather than failing on the unique index.
   */
  upsertMembership(row: {
    id: string;
    pregnancyId: string;
    userId: string;
    role: MemberRole;
  }): Promise<void>;
  /** This user's live membership of this pregnancy, or null. */
  liveMembership(
    userId: string,
    pregnancyId: string,
  ): Promise<StoredMembership | null>;
  /** Every live membership this user holds. */
  liveMembershipsOf(userId: string): Promise<StoredMembership[]>;
  /** Everyone who currently has access to this pregnancy, owner included. */
  liveMembersOf(pregnancyId: string): Promise<StoredMembership[]>;
  /** How many live NON-owner memberships remain. */
  liveNonOwnerCount(pregnancyId: string): Promise<number>;
  revokeMembership(
    pregnancyId: string,
    userId: string,
    at: Date,
  ): Promise<void>;
  /** K8. Scoped to a live membership, so a revoked one cannot be written through. */
  setAccompanyingIfLive(
    userId: string,
    pregnancyId: string,
    appointmentAt: number | null,
  ): Promise<void>;

  // -- invites --------------------------------------------------------------
  // 0.7: every lookup by code goes through its digest. `code` on insert is the
  // non-redeemable surrogate the primary key still needs, never the code.
  insertInvite(row: {
    code: string;
    codeDigest: string;
    publicId: string;
    pregnancyId: string;
    role: MemberRole;
    createdByUserId: string;
    expiresAt: Date;
  }): Promise<void>;
  findInvite(codeDigest: string): Promise<StoredInvite | null>;
  /**
   * 0.7 mixed versions: a row the pre-0.7 code inserted after the migration's
   * backfill has the plain code and no digest. Fill its digest and public id,
   * once, conditionally (`codeDigest is null` in the UPDATE). Rows that already
   * have a digest are never matched by their plain column.
   */
  adoptLegacyInvite(code: string, codeDigest: string, publicId: string, pregnancyId?: string): Promise<boolean>;
  /**
   * Claim the invite for this user, atomically. True when the claim holds —
   * the code was unused, or already this user's — and false when somebody
   * else got there first.
   *
   * The condition lives in the UPDATE's WHERE clause, not in a read before it:
   * two people tapping one forwarded link at the same moment both *read* an
   * unused code, and only a conditional write can tell them apart.
   */
  markInviteAccepted(codeDigest: string, userId: string, at: Date): Promise<boolean>;
  /**
   * Undo a claim that this user made and whose membership write then failed,
   * so the code is not left spent on a membership that does not exist.
   * Scoped to this user's claim; anybody else's is left alone.
   */
  releaseInviteClaim(codeDigest: string, userId: string): Promise<void>;
  /** Scoped to the pregnancy, by digest (the owner's code) or by public id. */
  revokeInvite(pregnancyId: string, key: { codeDigest: string } | { publicId: string }, at: Date): Promise<void>;

  // -- the snapshot ---------------------------------------------------------
  upsertSnapshot(row: StoredSnapshot): Promise<void>;
  findSnapshot(pregnancyId: string): Promise<StoredSnapshot | null>;
  deleteSnapshot(pregnancyId: string): Promise<void>;

  // -- shared checklist items (K2) ------------------------------------------
  /** Assigning twice is the same assignment: `doneAt` is never reset. */
  upsertTask(row: {
    id: string;
    pregnancyId: string;
    itemKey: string;
    updatedAt: number;
  }): Promise<void>;
  deleteTask(pregnancyId: string, itemKey: string): Promise<void>;
  /** Scoped to (pregnancy, item): an unassigned key matches nothing. */
  setTaskDone(
    pregnancyId: string,
    itemKey: string,
    doneAt: number | null,
    updatedAt: number,
  ): Promise<void>;
  tasksOf(pregnancyId: string): Promise<StoredTask[]>;

  // -- ánimos (K2) ----------------------------------------------------------
  insertCheer(row: {
    id: string;
    pregnancyId: string;
    fromUserId: string;
    cheerId: string;
    createdAt: number;
  }): Promise<void>;
  /** Newest first, capped by the caller. */
  cheersOf(pregnancyId: string, limit: number): Promise<StoredCheer[]>;
  markCheersSeen(pregnancyId: string, seenAt: number): Promise<void>;
}

function toMembership(
  row: typeof pregnancyMembers.$inferSelect,
): StoredMembership {
  return {
    pregnancyId: row.pregnancyId,
    userId: row.userId,
    role: row.role,
    accompanyingAt: row.accompanyingAt,
    createdAt: row.createdAt,
  };
}

function toSnapshot(
  row: typeof companionSnapshots.$inferSelect,
): StoredSnapshot {
  return {
    pregnancyId: row.pregnancyId,
    week: row.week,
    dueDate: row.dueDate,
    nextAppointmentAt: row.nextAppointmentAt,
    babyName: row.babyName,
    updatedAt: row.updatedAt,
    sharePeso: row.sharePeso,
    sharePataditas: row.sharePataditas,
    shareFotos: row.shareFotos,
    weightGrams: row.weightGrams,
    weightAt: row.weightAt,
    kickCount: row.kickCount,
    kickAt: row.kickAt,
  };
}

/** mysql2 reports an UPDATE's row count here — same reading as `lib/server/account.ts`. */
function affectedRows(result: unknown): number {
  const header = Array.isArray(result) ? result[0] : result;
  const rows = (header as { affectedRows?: number } | undefined)?.affectedRows;
  return typeof rows === "number" ? rows : 0;
}

/** The real thing. Constructed once per request in `app/api/v1/sharing/route.ts`. */
export function drizzleSharingBackend(database: Database): SharingBackend {
  return {
    async findPause(pregnancyId) {
      const rows = await database
        .select({ pausedAt: pregnancies.pausedAt, revision: pregnancies.pauseRevision, lastPauseId: pregnancies.lastPauseId })
        .from(pregnancies)
        .where(eq(pregnancies.id, pregnancyId))
        .limit(1);
      return rows[0] ?? null;
    },

    async writePause(pregnancyId, expectedRevision, next) {
      const result = await database
        .update(pregnancies)
        .set({ pausedAt: next.pausedAt, lastPauseId: next.lastPauseId, pauseRevision: sql`${pregnancies.pauseRevision} + 1` })
        .where(and(eq(pregnancies.id, pregnancyId), eq(pregnancies.pauseRevision, expectedRevision)));
      return affectedRows(result) > 0;
    },

    async writeResume(pregnancyId, expectedRevision) {
      const result = await database
        .update(pregnancies)
        .set({ pausedAt: null, pauseRevision: sql`${pregnancies.pauseRevision} + 1` })
        .where(and(eq(pregnancies.id, pregnancyId), eq(pregnancies.pauseRevision, expectedRevision)));
      return affectedRows(result) > 0;
    },

    async findSharingAuthority(pregnancyId) {
      const rows = await database
        .select({
          revision: pregnancies.sharingRevision,
          sharePeso: pregnancies.sharePeso,
          sharePataditas: pregnancies.sharePataditas,
          shareFotos: pregnancies.shareFotos,
        })
        .from(pregnancies)
        .where(eq(pregnancies.id, pregnancyId))
        .limit(1);
      return rows[0] ?? null;
    },

    async writeSharingAuthority(pregnancyId, expectedRevision, levels) {
      const result = await database
        .update(pregnancies)
        .set({ ...levels, sharingRevision: sql`${pregnancies.sharingRevision} + 1` })
        .where(and(eq(pregnancies.id, pregnancyId), eq(pregnancies.sharingRevision, expectedRevision)));
      return affectedRows(result) > 0;
    },

    async projectSnapshotLevels(pregnancyId, levels) {
      await database
        .update(companionSnapshots)
        .set({
          sharePeso: levels.sharePeso,
          sharePataditas: levels.sharePataditas,
          shareFotos: levels.shareFotos,
          // OFF clears the value AND its timestamp in this same statement.
          ...(levels.sharePeso ? {} : { weightGrams: null, weightAt: null }),
          ...(levels.sharePataditas ? {} : { kickCount: null, kickAt: null }),
        })
        .where(eq(companionSnapshots.pregnancyId, pregnancyId));
    },

    async findPregnancyByOwner(ownerUserId) {
      const rows = await database
        .select({ id: pregnancies.id })
        .from(pregnancies)
        .where(eq(pregnancies.ownerUserId, ownerUserId))
        .limit(1);
      return rows[0]?.id ?? null;
    },

    async insertPregnancy(row) {
      try {
        await database.insert(pregnancies).values(row);
      } catch (error) {
        // `pregnancies_owner_idx` is UNIQUE: a duplicate owner is the lost
        // race, and the contract says it surfaces as this class.
        if (isMysqlDuplicateEntry(error)) {
          throw new DuplicatePregnancyError(row.ownerUserId, { cause: error });
        }
        throw error;
      }
    },

    async findPregnancyOwner(pregnancyId) {
      const rows = await database
        .select({ ownerUserId: pregnancies.ownerUserId })
        .from(pregnancies)
        .where(eq(pregnancies.id, pregnancyId))
        .limit(1);
      return rows[0]?.ownerUserId ?? null;
    },

    async insertMembership(row) {
      await database.insert(pregnancyMembers).values(row);
    },

    async upsertMembership(row) {
      await database
        .insert(pregnancyMembers)
        .values(row)
        .onDuplicateKeyUpdate({
          set: { role: row.role, revokedAt: null },
        });
    },

    async liveMembership(userId, pregnancyId) {
      const rows = await database
        .select()
        .from(pregnancyMembers)
        .where(
          and(
            eq(pregnancyMembers.userId, userId),
            eq(pregnancyMembers.pregnancyId, pregnancyId),
            isNull(pregnancyMembers.revokedAt),
          ),
        )
        .limit(1);
      return rows[0] ? toMembership(rows[0]) : null;
    },

    async liveMembershipsOf(userId) {
      const rows = await database
        .select()
        .from(pregnancyMembers)
        .where(
          and(
            eq(pregnancyMembers.userId, userId),
            isNull(pregnancyMembers.revokedAt),
          ),
        );
      return rows.map(toMembership);
    },

    async liveMembersOf(pregnancyId) {
      const rows = await database
        .select()
        .from(pregnancyMembers)
        .where(
          and(
            eq(pregnancyMembers.pregnancyId, pregnancyId),
            isNull(pregnancyMembers.revokedAt),
          ),
        );
      return rows.map(toMembership);
    },

    async liveNonOwnerCount(pregnancyId) {
      // `ne(role, "owner")` in SQL would be one fewer row over the wire and one
      // more thing the memory backend has to imitate exactly. The count is of
      // companions, which is a handful; this keeps the two implementations
      // agreeing by construction.
      const rows = await database
        .select({ role: pregnancyMembers.role })
        .from(pregnancyMembers)
        .where(
          and(
            eq(pregnancyMembers.pregnancyId, pregnancyId),
            isNull(pregnancyMembers.revokedAt),
          ),
        );
      return rows.filter((row) => row.role !== "owner").length;
    },

    async revokeMembership(pregnancyId, userId, at) {
      await database
        .update(pregnancyMembers)
        .set({ revokedAt: at })
        .where(
          and(
            eq(pregnancyMembers.pregnancyId, pregnancyId),
            eq(pregnancyMembers.userId, userId),
          ),
        );
    },

    async setAccompanyingIfLive(userId, pregnancyId, appointmentAt) {
      await database
        .update(pregnancyMembers)
        .set({ accompanyingAt: appointmentAt })
        .where(
          and(
            eq(pregnancyMembers.pregnancyId, pregnancyId),
            eq(pregnancyMembers.userId, userId),
            isNull(pregnancyMembers.revokedAt),
          ),
        );
    },

    async insertInvite(row) {
      await database.insert(invites).values(row);
    },

    async findInvite(codeDigest) {
      // 0.7: by digest only. The plain `code` column is not selected.
      const rows = await database
        .select({
          codeDigest: invites.codeDigest,
          publicId: invites.publicId,
          pregnancyId: invites.pregnancyId,
          role: invites.role,
          expiresAt: invites.expiresAt,
          acceptedAt: invites.acceptedAt,
          acceptedByUserId: invites.acceptedByUserId,
          revokedAt: invites.revokedAt,
        })
        .from(invites)
        .where(eq(invites.codeDigest, codeDigest))
        .limit(1);
      const row = rows[0];
      if (!row || !row.codeDigest || !row.publicId) return null;
      return {
        codeDigest: row.codeDigest,
        publicId: row.publicId,
        pregnancyId: row.pregnancyId,
        role: row.role,
        expiresAt: row.expiresAt,
        acceptedAt: row.acceptedAt,
        acceptedByUserId: row.acceptedByUserId,
        revokedAt: row.revokedAt,
      };
    },

    async adoptLegacyInvite(code, codeDigest, publicId, pregnancyId) {
      // The ONLY read of the plain column, and only for a row with no digest
      // yet (written by the pre-0.7 code during the rollout). Fix round 1
      // (finding 9): an owner's revoke adopts only a row of her pregnancy.
      const result = await database
        .update(invites)
        .set({ codeDigest, publicId })
        .where(and(
          eq(invites.code, code),
          isNull(invites.codeDigest),
          pregnancyId === undefined ? undefined : eq(invites.pregnancyId, pregnancyId),
        ));
      return affectedRows(result) > 0;
    },

    async markInviteAccepted(codeDigest, userId, at) {
      // Single-use, enforced by the row itself: InnoDB re-evaluates this WHERE
      // against the committed row once the lock is released, so of two racing
      // acceptances by different people exactly one matches. `affectedRows` is
      // rows *matched* here (mysql2 connects with CLIENT_FOUND_ROWS), so a
      // same-person re-tap that changes nothing still counts as held.
      //
      // F06: the same statement also requires the invite to be unrevoked and
      // unexpired. Those were checked by an earlier read only, so an owner's
      // revocation landing between that read and this claim used to let the
      // acceptance through.
      const result = await database
        .update(invites)
        .set({ acceptedAt: at, acceptedByUserId: userId })
        .where(
          and(
            eq(invites.codeDigest, codeDigest),
            or(isNull(invites.acceptedAt), eq(invites.acceptedByUserId, userId)),
            isNull(invites.revokedAt),
            gt(invites.expiresAt, at),
          ),
        );
      return affectedRows(result) > 0;
    },

    async releaseInviteClaim(codeDigest, userId) {
      await database
        .update(invites)
        .set({ acceptedAt: null, acceptedByUserId: null })
        .where(and(eq(invites.codeDigest, codeDigest), eq(invites.acceptedByUserId, userId)));
    },

    async revokeInvite(pregnancyId, key, at) {
      await database
        .update(invites)
        .set({ revokedAt: at })
        .where(
          and(
            "codeDigest" in key ? eq(invites.codeDigest, key.codeDigest) : eq(invites.publicId, key.publicId),
            eq(invites.pregnancyId, pregnancyId),
          ),
        );
    },

    async upsertSnapshot(row) {
      await database
        .insert(companionSnapshots)
        .values(row)
        // A publish is a full overwrite of all seven K3 columns, so switching a
        // level off clears the data in the same write that records the flag.
        .onDuplicateKeyUpdate({
          set: {
            week: row.week,
            dueDate: row.dueDate,
            nextAppointmentAt: row.nextAppointmentAt,
            babyName: row.babyName,
            updatedAt: row.updatedAt,
            sharePeso: row.sharePeso,
            sharePataditas: row.sharePataditas,
            shareFotos: row.shareFotos,
            weightGrams: row.weightGrams,
            weightAt: row.weightAt,
            kickCount: row.kickCount,
            kickAt: row.kickAt,
          },
        });
    },

    async findSnapshot(pregnancyId) {
      const rows = await database
        .select()
        .from(companionSnapshots)
        .where(eq(companionSnapshots.pregnancyId, pregnancyId))
        .limit(1);
      return rows[0] ? toSnapshot(rows[0]) : null;
    },

    async deleteSnapshot(pregnancyId) {
      await database
        .delete(companionSnapshots)
        .where(eq(companionSnapshots.pregnancyId, pregnancyId));
    },

    async upsertTask(row) {
      await database
        .insert(companionTasks)
        .values({ ...row, doneAt: null })
        // `doneAt` is deliberately NOT reset — re-tapping "para tu pareja" on an
        // item he already did should not un-do his work.
        .onDuplicateKeyUpdate({ set: { updatedAt: row.updatedAt } });
    },

    async deleteTask(pregnancyId, itemKey) {
      await database
        .delete(companionTasks)
        .where(
          and(
            eq(companionTasks.pregnancyId, pregnancyId),
            eq(companionTasks.itemKey, itemKey),
          ),
        );
    },

    async setTaskDone(pregnancyId, itemKey, doneAt, updatedAt) {
      await database
        .update(companionTasks)
        .set({ doneAt, updatedAt })
        .where(
          and(
            eq(companionTasks.pregnancyId, pregnancyId),
            eq(companionTasks.itemKey, itemKey),
          ),
        );
    },

    async tasksOf(pregnancyId) {
      return database
        .select({
          itemKey: companionTasks.itemKey,
          doneAt: companionTasks.doneAt,
          updatedAt: companionTasks.updatedAt,
        })
        .from(companionTasks)
        .where(eq(companionTasks.pregnancyId, pregnancyId));
    },

    async insertCheer(row) {
      await database.insert(companionCheers).values({ ...row, seenAt: null });
    },

    async cheersOf(pregnancyId, limit) {
      return database
        .select({
          cheerId: companionCheers.cheerId,
          createdAt: companionCheers.createdAt,
          seenAt: companionCheers.seenAt,
        })
        .from(companionCheers)
        .where(eq(companionCheers.pregnancyId, pregnancyId))
        .orderBy(desc(companionCheers.createdAt))
        .limit(limit);
    },

    async markCheersSeen(pregnancyId, seenAt) {
      await database
        .update(companionCheers)
        .set({ seenAt })
        .where(
          and(
            eq(companionCheers.pregnancyId, pregnancyId),
            isNull(companionCheers.seenAt),
          ),
        );
    },
  };
}
