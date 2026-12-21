import "server-only";

import { and, eq, inArray, isNotNull, lt, or, sql } from "drizzle-orm";

import type { Database } from "./db";
import { deleteObject } from "./photoStorage";
import { verificationIdentifier } from "./emailVerification";
import { ERASED_AI_USER } from "./aiBaby";
import { isUploadIntentStore } from "./photoUploadIntents";
import { isMissingTableError } from "./photos";
import {
  accountActivity,
  accounts,
  aiGenerations,
  companionSnapshots,
  companionTasks,
  photoBackupConsent,
  photoBlobs,
  communityQuestions,
  companionCheers,
  invites,
  pregnancies,
  pregnancyMembers,
  pushReminders,
  pushSubscriptions,
  schema,
  sessions,
  syncRecords,
  users,
  verificationTokens,
} from "./schema";

// BUILD-PLAN A5 — account deletion.
//
// ARCHITECTURE.md §8 makes this a hard requirement, not a feature: storing
// health data against an identity is only defensible if the user can take it
// back. "Delete" here means the rows are gone, not flagged.
//
// The shape of this file is deliberate. Deletion is expressed as a plan over an
// executor interface rather than as a sequence of Drizzle calls, for two
// reasons:
//
//   1. It makes "zero rows remain" provable in CI with no MySQL — the test
//      runs the real plan against an in-memory database and counts.
//   2. It makes coverage checkable. `TABLE_DISPOSITION` below names EVERY
//      table in the schema and what deletion does to it, and a test asserts
//      the list matches `schema` exactly. A future table added without a
//      deletion rule fails that test instead of quietly surviving a user's
//      "borrá todo".

/**
 * What account deletion does to each table. Every table in `schema` must
 * appear here — `account.test.ts` fails the build otherwise.
 */
export const TABLE_DISPOSITION = {
  // The account itself and everything hanging off it.
  users: "deleted",
  accounts: "deleted",
  sessions: "deleted",
  verificationTokens: "deleted",

  // Health data.
  syncRecords: "deleted",

  // Pregnancies the user owns, and every membership and invite attached to
  // them — deleting an owner must not leave a partner holding a live
  // membership to a pregnancy that no longer exists.
  pregnancies: "deleted",
  pregnancyMembers: "deleted",
  invites: "deleted",
  // E1. Keyed by pregnancy, so it goes with the owner's pregnancies. Leaving
  // it would keep serving a deleted account's week and due date to whoever
  // was still a member.
  companionSnapshots: "deleted",
  // K2. Both are keyed by pregnancy, so they go with the owner's pregnancies.
  // A leftover task would keep a deleted account's to-do list on a partner's
  // home screen; a leftover cheer would keep somebody sending encouragement
  // into an account that no longer exists.
  companionTasks: "deleted",
  // Also deleted by fromUserId: a companion who deletes *their own* account
  // should not leave their cheers standing on somebody else's home screen.
  companionCheers: "deleted",

  // K4. Photos are the one thing this app stores that is not text, and
  // "account deletion leaves zero blobs" is the task's own acceptance
  // criterion. The row goes AND the object goes — deleting the index while
  // leaving the bytes in a bucket would be the worst of both: unreachable
  // through the app, still sitting on somebody's disk. Signed-upload intents
  // are the explicit exception: their opaque user/key and null payload stay
  // solely for repeated DELETE of late PUTs until safe compaction is known.
  photoBlobs: "deleted (photo metadata and object bytes; payload-free upload cleanup keys retained)",
  // Wave 0 item 0.6: whether photo backup is on and its generation. Two
  // numbers and a flag about her account, so they go with it.
  photoBackupConsent: "deleted",
  // Plan item 4.5: when she last used the account and where its retention
  // warning stands. About her account, so it goes with it.
  accountActivity: "deleted",

  // Devices and paid-for work.
  pushSubscriptions: "deleted",
  // B5. Keyed by endpoint, not by user, so these are deleted via the user's
  // endpoints rather than by a userId column. Missing them would leave the
  // server poking a deleted account's phone on a schedule nobody can cancel.
  pushReminders: "deleted",
  // F16. ANONYMISED, not deleted: the rows are also the AI spend ledger the
  // global monthly ceiling sums. Deleting them un-spent money that was spent
  // and let generate → erase → sign up again walk past the ceiling. The owner
  // is replaced with `ERASED_AI_USER`; what is left is "one generation, this
  // month, this model, this cost" — nothing that says whose it was. The table
  // never held a prompt or a photo (§10).
  aiGenerations: "anonymised (spend ledger kept, owner removed)",

  // Carries no identity at all (ARCHITECTURE.md §4.5) — keyed
  // (week, contentId, day), so there is nothing here that belongs to anyone.
  contentStats: "no user data",

  // K15. Same as `contentStats` and for the same reason: the row is
  // (placementId, day, clicks) and carries no identity at all, so there is
  // nothing here belonging to the account being deleted. Deleting a woman's
  // account must not un-count a sponsor's month.
  placementClicks: "no user data",
  // Growth plan 16–18. Same shape and reason: `(metric, key, day, count)`
  // with no identity column, so there is no row of hers to delete.
  funnelStats: "no user data",
  // Plan item 1.8. Same shape and reason: `(day, routeGroup, kind, version,
  // count)` with no identity column, so there is no row of hers to delete.
  errorStats: "no user data",
  // Plan item 1.8. When the cron jobs last ran: a job name from a fixed list
  // and a timestamp. Deployment state, nobody's data.
  jobHeartbeats: "no user data",

  // K20. DELETED, and this was the decision worth arguing about.
  //
  // An approved question is public FAQ content by then, and deleting it takes
  // an answer off a page other women are reading. It still goes, for a reason
  // that outranks that: it is *her text*, she may have described her own
  // pregnancy in it, and /ajustes tells her "no nos queda nada tuyo en el
  // servidor". Retaining her words — even unattributed — would make that
  // sentence false, and a promise about deletion is worth more than an FAQ
  // entry.
  //
  // The answer is not lost, it is relocated: an answer worth keeping forever
  // belongs in `lib/seed/faq.json`, rewritten as a general question, where
  // content lives (D4) and where no user's account can take it away.
  communityQuestions: "deleted",

  // RETAINED, deliberately. This is the record of what an administrator did,
  // and it is what makes admin access to a health app defensible (§9). After
  // the user row is gone the ids in it resolve to nobody: they are opaque
  // UUIDs, and the table never holds health content. Deleting the audit trail
  // on request would mean a support-requested deletion could erase its own
  // evidence.
  adminAudit: "retained (audit trail, no identity, no content)",

  // I5/U1. RETAINED, for the same reasoning as `adminAudit`: this is
  // deployment configuration, not anybody's data. There is no health content
  // in it and no user in it — `updatedBy` is an opaque admin id that resolves
  // to nobody once that admin's account is gone. Deleting a user must not
  // silently turn a paused feature back on.
  appFlags: "retained (deployment config, no user data)",
} as const satisfies Record<keyof typeof schema, string>;

export interface DeletionCounts {
  [table: string]: number;
}

/**
 * The database operations deletion needs, and nothing more.
 *
 * `deleteAccountData` is written against this so the same plan runs against
 * Drizzle in production and against a Map in the tests.
 */
export interface AccountDeleteExecutor {
  /**
   * F02 — the first write, before any row is deleted: stamp `users.deletedAt`
   * and bump `sessionVersion`. From this moment every token for the account,
   * on every device, stops resolving (lib/server/auth.ts treats a deleting
   * account as gone), so no other device can keep writing into an account
   * that is being erased. Idempotent.
   */
  markDeleting(userId: string): Promise<void>;
  /** Ids of pregnancies this user owns. */
  ownedPregnancyIds(userId: string): Promise<string[]>;
  /** The account's email, needed to clear `verificationTokens`. */
  emailOf(userId: string): Promise<string | null>;
  /**
   * Every token row for this address, in every namespace: the password reset
   * (`<email>`) AND the email confirmation (`verify:<email>`). F19: only the
   * first was deleted, so a confirmation token — the address in clear text —
   * outlived the account.
   */
  /** Delete rows and return how many went. */
  deleteSyncRecords(userId: string): Promise<number>;
  deleteAccounts(userId: string): Promise<number>;
  deleteSessions(userId: string): Promise<number>;
  deleteVerificationTokens(email: string | null): Promise<number>;
  /** Endpoints this user's devices registered, needed to clear reminders. */
  pushEndpointsOf(userId: string): Promise<string[]>;
  deletePushReminders(endpoints: string[]): Promise<number>;
  deletePushSubscriptions(userId: string): Promise<number>;
  /** F16: hand this user's generations to `ERASED_AI_USER`; return how many. */
  anonymiseAiGenerations(userId: string): Promise<number>;
  /** Memberships held BY the user, plus every membership OF their pregnancies. */
  deleteMemberships(userId: string, pregnancyIds: string[]): Promise<number>;
  /** Invites they created, invites to their pregnancies, invites they accepted. */
  deleteInvites(userId: string, pregnancyIds: string[]): Promise<number>;
  deleteCompanionSnapshots(pregnancyIds: string[]): Promise<number>;
  /** K2: tasks belong to the pregnancy, so they go with it. */
  deleteCompanionTasks(pregnancyIds: string[]): Promise<number>;
  /**
   * K2: cheers go two ways — those sent *to* this user's pregnancies, and
   * those this user sent to somebody else's. Both must go.
   */
  deleteCompanionCheers(userId: string, pregnancyIds: string[]): Promise<number>;
  /**
   * K4: delete every stored photo — the object first, then the row.
   *
   * That order is deliberate, and it is the reasoning A5 used for running the
   * device wipe before the server call: if this is interrupted, an orphaned row
   * pointing at nothing is recoverable (the next attempt deletes it), while an
   * orphaned object nobody holds a pointer to is not.
   */
  deletePhotoBlobs(userId: string): Promise<number>;
  /** 0.6: the photo-backup consent row. 0 when the table does not exist yet. */
  deletePhotoBackupConsent(userId: string): Promise<number>;
  /** 4.5: the activity/retention row. 0 when the table does not exist yet. */
  deleteAccountActivity(userId: string): Promise<number>;
  deletePregnancies(pregnancyIds: string[]): Promise<number>;
  /** K20: questions she asked, in whatever state — pending, approved or not. */
  deleteCommunityQuestions(userId: string): Promise<number>;
  deleteUser(userId: string): Promise<number>;
}

/**
 * Delete everything belonging to one user.
 *
 * First the account is marked as deleting (F02), which revokes every session
 * at once. Then the rows go — order matters only for readability, there are no
 * foreign keys — with the user row last, so an interrupted deletion leaves a
 * marked row that `finishPendingDeletions` (and any later sign-in attempt for
 * the address) completes, rather than orphaned health data with no owner.
 * Every durable account writer holds a user-row lock in withAccountWrite.
 * markDeleting waits for those commits; later writers see deletedAt/missing.
 */
export async function deleteAccountData(
  executor: AccountDeleteExecutor,
  userId: string,
): Promise<DeletionCounts> {
  await executor.markDeleting(userId);
  const pregnancyIds = await executor.ownedPregnancyIds(userId);
  const email = await executor.emailOf(userId);
  // Read the endpoints before the subscriptions are deleted — afterwards
  // there is nothing left to look them up by.
  const endpoints = await executor.pushEndpointsOf(userId);

  const counts: DeletionCounts = {
    syncRecords: await executor.deleteSyncRecords(userId),
    pushReminders: await executor.deletePushReminders(endpoints),
    pushSubscriptions: await executor.deletePushSubscriptions(userId),
    aiGenerations: await executor.anonymiseAiGenerations(userId),
    invites: await executor.deleteInvites(userId, pregnancyIds),
    pregnancyMembers: await executor.deleteMemberships(userId, pregnancyIds),
    companionSnapshots: await executor.deleteCompanionSnapshots(pregnancyIds),
    companionTasks: await executor.deleteCompanionTasks(pregnancyIds),
    companionCheers: await executor.deleteCompanionCheers(userId, pregnancyIds),
    photoBlobs: await executor.deletePhotoBlobs(userId),
    photoBackupConsent: await executor.deletePhotoBackupConsent(userId),
    accountActivity: await executor.deleteAccountActivity(userId),
    communityQuestions: await executor.deleteCommunityQuestions(userId),
    pregnancies: await executor.deletePregnancies(pregnancyIds),
    accounts: await executor.deleteAccounts(userId),
    sessions: await executor.deleteSessions(userId),
    verificationTokens: await executor.deleteVerificationTokens(email),
    users: await executor.deleteUser(userId),
  };

  // Defensive idempotent sweep for legacy rows. Correctness comes from the
  // shared user-row write barrier, not from guessing how long requests take.
  counts.syncRecords! += await executor.deleteSyncRecords(userId);
  counts.photoBlobs! += await executor.deletePhotoBlobs(userId);
  counts.aiGenerations! += await executor.anonymiseAiGenerations(userId);
  const latePregnancies = await executor.ownedPregnancyIds(userId);
  counts.pregnancyMembers! += await executor.deleteMemberships(userId, latePregnancies);
  counts.pregnancies! += await executor.deletePregnancies(latePregnancies);

  return counts;
}

// ---------------------------------------------------------------------------
// Drizzle executor
// ---------------------------------------------------------------------------

/** MySQL DELETE reports affected rows here. */
function affected(result: unknown): number {
  const header = Array.isArray(result) ? result[0] : result;
  const rows = (header as { affectedRows?: number } | undefined)?.affectedRows;
  return typeof rows === "number" ? rows : 0;
}

export function drizzleAccountExecutor(
  database: Database,
  maintenance?: { deadline: number; failed: boolean },
): AccountDeleteExecutor {
  // Gate every statement, including the two-query cleanup methods. If a
  // driver call overruns, roll back instead of starting the next statement.
  function connection() {
    if (maintenance && performance.now() >= maintenance.deadline) throw new Error("deadline");
    return database;
  }
  return {
    async markDeleting(userId) {
      await connection()
        .update(users)
        .set({
          deletedAt: sql`coalesce(${users.deletedAt}, now(3))`,
          sessionVersion: sql`${users.sessionVersion} + 1`,
        })
        .where(eq(users.id, userId));
    },

    async ownedPregnancyIds(userId) {
      const rows = await connection()
        .select({ id: pregnancies.id })
        .from(pregnancies)
        .where(eq(pregnancies.ownerUserId, userId));
      return rows.map((r) => r.id);
    },

    async emailOf(userId) {
      const rows = await connection()
        .select({ email: users.email })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      return rows[0]?.email ?? null;
    },

    async deleteSyncRecords(userId) {
      return affected(
        await connection().delete(syncRecords).where(eq(syncRecords.userId, userId)),
      );
    },

    async deleteAccounts(userId) {
      return affected(
        await connection().delete(accounts).where(eq(accounts.userId, userId)),
      );
    },

    async deleteSessions(userId) {
      return affected(
        await connection().delete(sessions).where(eq(sessions.userId, userId)),
      );
    },

    async deleteVerificationTokens(email) {
      if (!email) return 0;
      return affected(
        await connection()
          .delete(verificationTokens)
          .where(
            inArray(verificationTokens.identifier, [
              email,
              verificationIdentifier(email),
            ]),
          ),
      );
    },

    async pushEndpointsOf(userId) {
      const rows = await connection()
        .select({ endpoint: pushSubscriptions.endpoint })
        .from(pushSubscriptions)
        .where(eq(pushSubscriptions.userId, userId));
      return rows.map((r) => r.endpoint);
    },

    async deletePushReminders(endpoints) {
      if (endpoints.length === 0) return 0;
      return affected(
        await connection()
          .delete(pushReminders)
          .where(inArray(pushReminders.endpoint, endpoints)),
      );
    },

    async deletePushSubscriptions(userId) {
      return affected(
        await connection()
          .delete(pushSubscriptions)
          .where(eq(pushSubscriptions.userId, userId)),
      );
    },

    async anonymiseAiGenerations(userId) {
      return affected(
        await connection()
          .update(aiGenerations)
          .set({ userId: ERASED_AI_USER })
          .where(eq(aiGenerations.userId, userId)),
      );
    },

    async deleteMemberships(userId, pregnancyIds) {
      const clause =
        pregnancyIds.length > 0
          ? or(
              eq(pregnancyMembers.userId, userId),
              inArray(pregnancyMembers.pregnancyId, pregnancyIds),
            )
          : eq(pregnancyMembers.userId, userId);
      return affected(await connection().delete(pregnancyMembers).where(clause));
    },

    async deleteInvites(userId, pregnancyIds) {
      const clauses = [
        eq(invites.createdByUserId, userId),
        eq(invites.acceptedByUserId, userId),
      ];
      if (pregnancyIds.length > 0) {
        clauses.push(inArray(invites.pregnancyId, pregnancyIds));
      }
      return affected(await connection().delete(invites).where(or(...clauses)));
    },

    async deleteCompanionSnapshots(pregnancyIds) {
      if (pregnancyIds.length === 0) return 0;
      return affected(
        await connection()
          .delete(companionSnapshots)
          .where(inArray(companionSnapshots.pregnancyId, pregnancyIds)),
      );
    },

    async deletePhotoBlobs(userId) {
      const rows = await connection()
        .select({
          store: photoBlobs.store,
          recordId: photoBlobs.recordId,
          objectKey: photoBlobs.objectKey,
          updatedAt: photoBlobs.updatedAt,
        })
        .from(photoBlobs)
        .where(eq(photoBlobs.userId, userId));

      // Objects first. An orphaned row is recoverable; an orphaned object with
      // nothing pointing at it is not.
      //
      // F03: and a row goes only when ITS object is confirmed gone. The result
      // of `deleteObject` used to be ignored and every row deleted, so a
      // provider error left bytes in the bucket with no key left to retry. A
      // kept row outlives the user row on purpose: it is the durable record
      // `runMaintenance` (lib/server/maintenance.ts) retries until the
      // provider confirms.
      let deleted = 0;
      for (const row of rows) {
        // The orphan and upload queues retain every unconfirmed key. Leave
        // room for the provider's ten-second timeout on a scheduled run.
        if (maintenance && performance.now() + 10_000 >= maintenance.deadline) {
          maintenance.failed = true;
          break;
        }
        try {
          if (!(await deleteObject(userId, row.objectKey))) {
            if (maintenance) maintenance.failed = true;
            continue;
          }
        } catch (error) {
          if (!maintenance) throw error;
          maintenance.failed = true;
          continue;
        }
        // DELETE is not revocation of an already issued PUT capability. Keep
        // its payload-free retry key even after expiry and a successful DELETE.
        if (isUploadIntentStore(row.store)) continue;
        deleted += affected(
          await connection()
            .delete(photoBlobs)
            .where(
              and(
                eq(photoBlobs.userId, userId),
                eq(photoBlobs.store, row.store),
                eq(photoBlobs.recordId, row.recordId),
              ),
            ),
        );
      }
      return deleted;
    },

    async deletePhotoBackupConsent(userId) {
      try {
        // connection(): gated by PR 191's maintenance deadline like the rest.
        return affected(await connection().delete(photoBackupConsent).where(eq(photoBackupConsent.userId, userId)));
      } catch (error) {
        // Code deployed before migration 0018: no table, so no row of hers.
        // Account deletion must never fail on that.
        if (isMissingTableError(error)) return 0;
        throw error;
      }
    },

    async deleteAccountActivity(userId) {
      try {
        return affected(await connection().delete(accountActivity).where(eq(accountActivity.userId, userId)));
      } catch (error) {
        // Code deployed before migration 0022: no table, so no row of hers.
        if (isMissingTableError(error)) return 0;
        throw error;
      }
    },

    async deleteCommunityQuestions(userId) {
      return affected(
        await connection()
          .delete(communityQuestions)
          .where(eq(communityQuestions.askedByUserId, userId)),
      );
    },

    async deleteCompanionTasks(pregnancyIds) {
      if (pregnancyIds.length === 0) return 0;
      return affected(
        await connection()
          .delete(companionTasks)
          .where(inArray(companionTasks.pregnancyId, pregnancyIds)),
      );
    },

    async deleteCompanionCheers(userId, pregnancyIds) {
      // `or` with an empty `inArray` is a SQL error, so the two halves are
      // issued separately when there is no pregnancy to match.
      const sent = affected(
        await connection()
          .delete(companionCheers)
          .where(eq(companionCheers.fromUserId, userId)),
      );
      if (pregnancyIds.length === 0) return sent;
      const received = affected(
        await connection()
          .delete(companionCheers)
          .where(inArray(companionCheers.pregnancyId, pregnancyIds)),
      );
      return sent + received;
    },

    async deletePregnancies(pregnancyIds) {
      if (pregnancyIds.length === 0) return 0;
      return affected(
        await connection().delete(pregnancies).where(inArray(pregnancies.id, pregnancyIds)),
      );
    },

    async deleteUser(userId) {
      return affected(
        await connection().delete(users).where(and(eq(users.id, userId))),
      );
    },
  };
}

// ---------------------------------------------------------------------------
// Interrupted deletions
// ---------------------------------------------------------------------------

/**
 * Finish deletions that were started and not completed (a crash, a timeout, a
 * provider error mid-plan). Sign-in and registration use this bounded,
 * numeric path for an address whose account is still marked. Scheduled
 * cleanup uses finishMaintenanceDeletions below.
 */
export async function finishPendingDeletions(
  database: Database,
  options: { email?: string; limit?: number; olderThanMs?: number } = {},
): Promise<number> {
  const { email, limit = 5, olderThanMs = 0 } = options;
  const conditions = [isNotNull(users.deletedAt)];
  if (email) conditions.push(eq(users.email, email));
  if (olderThanMs > 0) {
    conditions.push(lt(users.deletedAt, new Date(Date.now() - olderThanMs)));
  }
  const pending = await database
    .select({ id: users.id })
    .from(users)
    .where(and(...conditions))
    .limit(limit);
  for (const row of pending) {
    await deleteAccountData(drizzleAccountExecutor(database), row.id);
  }
  return pending.length;
}

/** Separate from the numeric, email-scoped sign-in/registration contract. */
export async function finishMaintenanceDeletions(database: Database, cutoff: Date, deadline: number): Promise<number> {
  // Fairness is probabilistic: shuffle on each tick, including after rollback,
  // so a broken batch has no fixed priority. Preserve the original erasure date.
  const pending = await database.select({ id: users.id }).from(users)
    .where(lt(users.deletedAt, cutoff)).orderBy(sql`rand()`).limit(5);
  const progress = { deadline, failed: false };
  let count = 0;
  for (const row of pending) {
    if (performance.now() >= deadline) throw new Error("deadline");
    try {
      const removed = await database.transaction(async tx => {
        if (performance.now() >= deadline) throw new Error("deadline");
        // Overlapping cron jobs must recheck membership after acquiring the
        // lock. Count only the transaction that actually removed this user.
        const [current] = await tx.select({ id: users.id }).from(users)
          .where(and(eq(users.id, row.id), lt(users.deletedAt, cutoff))).for("update");
        if (!current) return 0;
        if (performance.now() >= deadline) throw new Error("deadline");
        // Commit the database-only plan first. The photo rows themselves
        // are durable retry obligations, even if we crash before cleanup.
        // Neither the normal pass nor the defensive sweep may contact
        // storage while holding the user lock.
        const executor = drizzleAccountExecutor(tx as unknown as Database, progress);
        const counts = await deleteAccountData({ ...executor, deletePhotoBlobs: async () => 0 }, row.id);
        if (performance.now() >= deadline) throw new Error("deadline");
        return counts.users ?? 0;
      });
      if (!removed) continue;
      count += removed;
      // Only the winning transaction runs this pass. The independent orphan
      // sweep may also issue a harmless idempotent object DELETE.
      await drizzleAccountExecutor(database, progress).deletePhotoBlobs(row.id);
    } catch {
      progress.failed = true;
    }
  }
  if (progress.failed) throw new Error("deletions");
  return count;
}
