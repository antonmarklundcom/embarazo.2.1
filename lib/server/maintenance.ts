import "server-only";

import { and, asc, eq, inArray, isNull, lt, sql } from "drizzle-orm";

import type { Database } from "./db";
import { finishMaintenanceDeletions } from "./account";
import { pruneErrorStats } from "./errorStats";
import { drizzleRetentionStore, runRetention, type RetentionDeps } from "./accountActivity";
import { isEmailConfigured, sendInactiveAccountWarningEmail } from "./email";
import { getFlag, invalidateFlagCache } from "./flags";
import { deleteObject } from "./photoStorage";
import { photoBlobs, users, verificationTokens } from "./schema";
import { expireDeletionMarkers, retryRetiredGenerations, retryUploadIntents } from "./photoUploadIntents";
import { PHOTO_STORES } from "@/lib/photos/keys";

// Both authenticated cron modes share these independent, bounded queues.
// - F02: an account erasure that was interrupted (crash, timeout) is left
//   marked `deletedAt`; its sessions are already revoked. This completes it.
//   The 10-minute grace keeps it from racing a deletion still in progress.
// - F19: expired reset/confirmation tokens hold an email address in clear
//   text. Nothing used to delete one that was never clicked.
// - F03: a photo whose object the storage provider failed to delete during an
//   account erasure keeps its row after the user row is gone. Those rows are
//   the retry list; each goes once the provider confirms. The wait (longer
//   than the 15-minute upload URL) also catches a late PUT to a known key.

const PENDING_DELETION_GRACE_MS = 10 * 60 * 1000;

// - 1.8: error counts older than 30 days (`errorStats`, days only, no rows
//   about anyone) are forgotten. 0 while the table does not exist yet.
// - 4.5: inactive-account retention (lib/server/accountActivity.ts). Does
//   nothing at all unless the `inactive_account_retention` flag is on.
type Step = "deletionsCompleted" | "expiredTokens" | "errorStatsPruned" | "inactiveAccounts" | "uploadIntents" | "orphanPhotosDeleted" | "retiredGenerations";

/** The real mail path and flag store; tests pass their own. */
export const RETENTION_DEPS: RetentionDeps = {
  enabled: async () => {
    // Read fresh, not from the 60-second cache: switching it off must stop the
    // very next run. Any read failure falls back to the default, false.
    invalidateFlagCache();
    return (await getFlag("inactive_account_retention")) === true;
  },
  sendWarning: sendInactiveAccountWarningEmail,
  canSend: isEmailConfigured,
  appUrl: () => {
    const configured = (process.env.NEXT_PUBLIC_APP_URL ?? process.env.AUTH_URL ?? "").trim();
    return /^https?:\/\//.test(configured) ? configured.replace(/\/+$/, "") : null;
  },
};
type StepResult = { ok: true; count: number } | { ok: false; step: Step };
export type MaintenanceResult = Record<Step, StepResult>;

const ORPHAN_PHOTO_GRACE_MS = 20 * 60 * 1000;

function affected(result: unknown): number {
  const header = Array.isArray(result) ? result[0] : result;
  const rows = (header as { affectedRows?: number } | undefined)?.affectedRows;
  return typeof rows === "number" ? rows : 0;
}

// Bound the response even during a lock wait. A driver call already in flight
// can settle later, so each loop also checks the deadline before new work.
async function report(step: Step, deadline: number, work: () => Promise<number>): Promise<StepResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return { ok: false, step };
    const count = await Promise.race([
      work(),
      new Promise<never>((_, reject) => { timer = setTimeout(reject, Math.ceil(remaining)); }),
    ]);
    return { ok: true, count };
  } catch {
    return { ok: false, step };
  } finally {
    clearTimeout(timer);
  }
}

export async function runMaintenance(
  database: Database,
  now: number = Date.now(),
  deadline = performance.now() + 25_000,
  retention: RetentionDeps = RETENTION_DEPS,
): Promise<MaintenanceResult> {
  const jobs: Record<Step, () => Promise<number>> = {
    inactiveAccounts: () => runRetention(drizzleRetentionStore(database, deadline), now, deadline, retention),
    expiredTokens: async () => affected(await database
      .delete(verificationTokens).where(lt(verificationTokens.expires, new Date(now)))),
    errorStatsPruned: () => pruneErrorStats(database, now),
    deletionsCompleted: () => finishMaintenanceDeletions(database, new Date(now - PENDING_DELETION_GRACE_MS), deadline),
    uploadIntents: () => retryUploadIntents(database, now, 20, deadline),
    orphanPhotosDeleted: () => retryOrphanPhotos(database, now, deadline),
    // Wave 0 item 0.6: copies of a switched-off backup generation whose
    // storage deletion failed during the switch-off, then expired deletion
    // markers (30 days; their cleanup pointers stay). Markers expire even
    // when a retired copy fails, so one bad object cannot keep them forever.
    retiredGenerations: async () => {
      let count = 0;
      let failure: unknown = null;
      try {
        count = await retryRetiredGenerations(database, now, 20, deadline);
      } catch (error) {
        failure = error;
      }
      // No new SQL after the cutoff (PR 191): a timed-out call that settles
      // late must not start the marker DELETE.
      if (performance.now() < deadline) await expireDeletionMarkers(database, now);
      if (failure) throw failure;
      return count;
    },
  };
  // Serialize so at most one call is in flight at cutoff. Rotate which
  // storage queue goes first on each quarter-hour maintenance tick.
  const queues: Step[] = ["deletionsCompleted", "uploadIntents", "orphanPhotosDeleted", "retiredGenerations"];
  const first = Math.floor(now / (15 * 60_000)) % queues.length;
  // 4.5 retention runs last: its e-mails are the slowest work, and it must not
  // starve the erasure and storage queues of the shared deadline.
  const order: Step[] = ["expiredTokens", "errorStatsPruned", ...queues.slice(first), ...queues.slice(0, first), "inactiveAccounts"];
  const result = {} as MaintenanceResult;
  for (const step of order) result[step] = await report(step, deadline, jobs[step]);
  return result;
}

/** Photo rows whose account no longer exists: delete the object, then the row. */
async function retryOrphanPhotos(database: Database, now: number, deadline: number): Promise<number> {
  const orphans = await database
    .select({
      userId: photoBlobs.userId,
      store: photoBlobs.store,
      recordId: photoBlobs.recordId,
      objectKey: photoBlobs.objectKey,
      serverUpdatedAt: photoBlobs.serverUpdatedAt,
    })
    .from(photoBlobs)
    .leftJoin(users, eq(users.id, photoBlobs.userId))
    .where(
      and(
        isNull(users.id),
        // Retained upload obligations have their own fair retry queue. Filter
        // them before LIMIT so they cannot occupy every ordinary-orphan slot.
        inArray(photoBlobs.store, [...PHOTO_STORES]),
        sql`${photoBlobs.serverUpdatedAt} < ${now - ORPHAN_PHOTO_GRACE_MS}`,
      ),
    )
    .orderBy(asc(photoBlobs.serverUpdatedAt), sql`rand()`)
    .limit(20);
  let deleted = 0;
  let failed = false;
  for (const row of orphans) {
    if (performance.now() + 10_000 >= deadline) throw new Error("deadline");
    const key = and(
      eq(photoBlobs.userId, row.userId),
      eq(photoBlobs.store, row.store),
      eq(photoBlobs.recordId, row.recordId),
      eq(photoBlobs.objectKey, row.objectKey),
      eq(photoBlobs.serverUpdatedAt, row.serverUpdatedAt),
    );
    try {
      if (!await deleteObject(row.userId, row.objectKey)) throw new Error("storage");
      if (performance.now() >= deadline) throw new Error("deadline");
      // Provider DELETE is idempotent. Only one racing DELETE affects a row.
      deleted += affected(await database.delete(photoBlobs).where(key));
    } catch {
      failed = true;
      if (performance.now() >= deadline) throw new Error("deadline");
      // Move a failing key behind other eligible rows. A concurrent winner
      // or a changed row no longer matches this exact snapshot.
      try {
        await database.update(photoBlobs).set({ serverUpdatedAt: now }).where(key);
      } catch { /* Keep processing independent rows even if rotation fails. */ }
    }
  }
  if (failed) throw new Error("orphan-photos");
  return deleted;
}
