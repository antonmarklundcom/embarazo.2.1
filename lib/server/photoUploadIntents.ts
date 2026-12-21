import "server-only";

import { and, asc, eq, gt, inArray, isNull, like, lt, sql } from "drizzle-orm";
import { generationOfKey, PHOTO_STORES, type PhotoStore } from "@/lib/photos/keys";
import type { Database } from "./db";
import { deleteObject, UPLOAD_URL_TTL_SECONDS } from "./photoStorage";
import { photoBackupConsent, photoBlobs, users } from "./schema";
import { DELETION_MARKER_CONTENT_TYPE, isMissingTableError } from "./photos";

// A payload-free cleanup obligation in the existing varchar store. Never
// returned as photo metadata. Keep it even after successful DELETE: an old PUT
// may have started before URL expiry and finish afterwards. A provider maximum
// request duration has not been established, so a fixed grace is not permission
// to discard the only key that can clean up that late completion.
//
// Wave 0 item 0.6: one obligation per (record, generation). Object keys differ
// per backup generation (lib/photos/keys.ts), so the obligation for an upload
// signed before a switch-off must not be overwritten by one signed after it.
// Generation 0 keeps the pre-0.6 store name `upload:<store>`; later
// generations are `upload:<store>:g<N>` (at most 30 characters, the column
// holds 32).
const PREFIX = "upload:";
export const UPLOAD_COMPLETION_GRACE_MS = 20 * 60 * 1000;
export const UPLOAD_CLEANUP_RETRY_MS = 20 * 60 * 1000;
/**
 * 0.6: a confirm must follow its signed URL's expiry within this window. It
 * is shorter than UPLOAD_COMPLETION_GRACE_MS on purpose: maintenance deletes
 * an unconfirmed upload's object from expiry + grace on, so a confirm accepted
 * later would index a photo whose bytes are already gone. A later confirm is
 * refused ("upload-expired") and the phone signs and uploads again.
 */
export const CONFIRM_WINDOW_MS = 10 * 60 * 1000;
/**
 * 0.6: a deletion that arrived before the first confirm leaves a payload-free
 * marker. Maintenance removes it after this long — longer than
 * CONFIRM_WINDOW_MS, so no confirm can still be valid for that record by then.
 * The upload intents (the cleanup pointers for late PUTs) are NOT removed with
 * it.
 */
export const DELETION_MARKER_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export { DELETION_MARKER_CONTENT_TYPE };
/** 0.6: rows of a switched-off generation are retried after this grace. */
export const RETIRED_GENERATION_GRACE_MS = 20 * 60 * 1000;

const INTENT_STORE = /^upload:(photoEntries|carnePhotos)(?::g(\d{1,15}))?$/;

export const uploadIntentStore = (store: PhotoStore, generation = 0): string =>
  generation === 0 ? `${PREFIX}${store}` : `${PREFIX}${store}:g${generation}`;
export const isUploadIntentStore = (store: string): boolean => intentPhotoStore(store) !== null;
/** The photo store an intent store belongs to, or null for a non-intent store. */
export function intentPhotoStore(store: string): PhotoStore | null {
  const match = INTENT_STORE.exec(store);
  if (!match) return null;
  const photoStore = match[1] as PhotoStore;
  return PHOTO_STORES.includes(photoStore) ? photoStore : null;
}
/** Earliest cleanup attempt, not a safe compaction deadline. */
export const uploadRetentionUntil = (expiresAt: number): number => expiresAt + UPLOAD_COMPLETION_GRACE_MS;

/** Called in the account write transaction BEFORE returning any signed URL. */
export async function rememberUploadIntent(
  database: Database,
  userId: string,
  store: PhotoStore,
  recordId: string,
  objectKey: string,
  now: number,
  generation = 0,
): Promise<void> {
  await database.insert(photoBlobs).values({
    userId, store: uploadIntentStore(store, generation), recordId, objectKey,
    contentType: "application/x-mibebe-upload-intent", bytes: 0, payload: null,
    updatedAt: now + UPLOAD_URL_TTL_SECONDS * 1000,
    deletedAt: now, serverUpdatedAt: now,
  }).onDuplicateKeyUpdate({ set: {
    updatedAt: sql`greatest(${photoBlobs.updatedAt}, values(${photoBlobs.updatedAt}))`,
    serverUpdatedAt: sql`greatest(${photoBlobs.serverUpdatedAt}, values(${photoBlobs.serverUpdatedAt}))`,
  } });
}

/** The account's current backup generation, or null when unknown (no row or no table). */
async function currentGeneration(transaction: Database, userId: string): Promise<number | null> {
  try {
    const rows = await transaction.select({ generation: photoBackupConsent.generation })
      .from(photoBackupConsent).where(eq(photoBackupConsent.userId, userId)).limit(1);
    return rows[0]?.generation ?? null;
  } catch (error) {
    if (isMissingTableError(error)) return null;
    throw error;
  }
}

/** Retry cleanup fairly; retain every capability's key, including live photos. */
export async function retryUploadIntents(
  database: Database, now: number, limit = 20, deadline = Infinity,
): Promise<number> {
  function checkDeadline() {
    if (performance.now() >= deadline) throw new Error("deadline");
  }
  checkDeadline();
  const candidates = await database.select({ userId: photoBlobs.userId, store: photoBlobs.store, recordId: photoBlobs.recordId })
    .from(photoBlobs).where(and(
      like(photoBlobs.store, `${PREFIX}%`),
      lt(photoBlobs.updatedAt, now - UPLOAD_COMPLETION_GRACE_MS),
      lt(photoBlobs.serverUpdatedAt, now - UPLOAD_CLEANUP_RETRY_MS),
    )).orderBy(asc(photoBlobs.serverUpdatedAt)).limit(limit);
  let cleaned = 0;
  let failed = false;
  for (const candidate of candidates) {
    // 0.6: per-generation store names (`upload:<store>:g<N>`).
    const photoStore = intentPhotoStore(candidate.store);
    if (!photoStore) continue;
    if (performance.now() + 10_000 >= deadline) throw new Error("deadline");
    try {
      cleaned += await database.transaction(async (transaction) => {
        // Same user -> photo lock order as signing/confirmation, including a
        // deleting account. One provider DELETE is bounded to ten seconds.
        checkDeadline();
        const owners = await transaction.select({ deletedAt: users.deletedAt }).from(users)
          .where(eq(users.id, candidate.userId)).limit(1).for("update");
        const key = and(eq(photoBlobs.userId, candidate.userId), eq(photoBlobs.store, candidate.store), eq(photoBlobs.recordId, candidate.recordId));
        checkDeadline();
        const rows = await transaction.select().from(photoBlobs).where(key).limit(1).for("update");
        const intent = rows[0];
        if (!intent || uploadRetentionUntil(intent.updatedAt) > now || intent.serverUpdatedAt >= now - UPLOAD_CLEANUP_RETRY_MS) return 0;
        checkDeadline();
        const photos = await transaction.select({ deletedAt: photoBlobs.deletedAt, objectKey: photoBlobs.objectKey }).from(photoBlobs)
          .where(and(eq(photoBlobs.userId, candidate.userId), eq(photoBlobs.store, photoStore), eq(photoBlobs.recordId, candidate.recordId))).limit(1);
        // 0.6: live only when the live photo IS this intent's object, and its
        // generation has not been switched off. A live copy under another
        // generation's key does not protect this one.
        checkDeadline();
        const generation = owners[0] ? await currentGeneration(transaction, candidate.userId) : null;
        const retired = generation !== null && generationOfKey(intent.objectKey) < generation;
        const live = owners[0]?.deletedAt === null && photos[0]?.deletedAt === null
          && (photos[0]?.objectKey ?? intent.objectKey) === intent.objectKey && !retired;
        let deleted = false;
        if (!live) {
          if (performance.now() + 10_000 >= deadline) throw new Error("deadline");
          try {
            deleted = await deleteObject(candidate.userId, intent.objectKey);
          } catch {
            // Commit the rotation even when the provider throws.
          }
          if (!deleted) failed = true;
        }
        // Rotate successful, failed and live checks alike, so the first twenty
        // keys cannot starve later obligations. Never remove this retry pointer.
        checkDeadline();
        await transaction.update(photoBlobs).set({ serverUpdatedAt: now }).where(key);
        return deleted ? 1 : 0;
      });
    } catch {
      failed = true;
    }
  }
  if (failed) throw new Error("upload-intents");
  return cleaned;
}

/**
 * 0.6 — finish a switch-off whose storage deletions failed.
 *
 * A photo or tombstone row whose key belongs to a generation older than the
 * account's current one is logically deleted already (it is never listed or
 * signed again). Here its object is deleted and, once the provider confirms,
 * the row goes. Failures rotate to the back. Without the consent table this
 * is a no-op: nothing can have been switched off under 0.6.
 */
export async function retryRetiredGenerations(database: Database, now: number, limit = 20, deadline = Infinity): Promise<number> {
  if (performance.now() >= deadline) throw new Error("deadline");
  let candidates: { userId: string; store: string; recordId: string; objectKey: string; generation: number }[];
  try {
    candidates = await database.select({
      userId: photoBlobs.userId, store: photoBlobs.store, recordId: photoBlobs.recordId,
      objectKey: photoBlobs.objectKey, generation: photoBackupConsent.generation,
    }).from(photoBlobs)
      .innerJoin(photoBackupConsent, eq(photoBackupConsent.userId, photoBlobs.userId))
      .where(and(
        inArray(photoBlobs.store, [...PHOTO_STORES]),
        // Live copies only. A tombstone or deletion marker is final whatever
        // generation its key names: removing it would let a late confirm of
        // a photo she deleted create a live row again.
        isNull(photoBlobs.deletedAt),
        gt(photoBackupConsent.generation, 0),
        // Keys never name a generation newer than the account's, so "not the
        // current generation's suffix" is "an older generation".
        sql`${photoBlobs.objectKey} not like concat('%.g', ${photoBackupConsent.generation})`,
        lt(photoBlobs.serverUpdatedAt, now - RETIRED_GENERATION_GRACE_MS),
      )).orderBy(asc(photoBlobs.serverUpdatedAt)).limit(limit);
  } catch (error) {
    if (isMissingTableError(error)) return 0;
    throw error;
  }
  let deleted = 0;
  let failed = false;
  for (const row of candidates) {
    if (generationOfKey(row.objectKey) >= row.generation) continue;
    // Same bound as the other storage queues: one provider DELETE is at most
    // ten seconds, so stop before a call that could outlive the deadline.
    if (performance.now() + 10_000 >= deadline) throw new Error("deadline");
    const key = and(eq(photoBlobs.userId, row.userId), eq(photoBlobs.store, row.store), eq(photoBlobs.recordId, row.recordId), eq(photoBlobs.objectKey, row.objectKey));
    let gone = false;
    try {
      gone = await deleteObject(row.userId, row.objectKey);
    } catch {
      // Rotated below and reported, like the other queues (PR 191).
    }
    if (performance.now() >= deadline) throw new Error("deadline");
    try {
      if (gone) {
        // Fix round 1 (finding 4): this runs outside the account lock. A
        // deletion made meanwhile turned the row into a tombstone with the
        // same key; a tombstone is final, so only a still-live row goes.
        const result = await database.delete(photoBlobs).where(and(key, isNull(photoBlobs.deletedAt)));
        const header = Array.isArray(result) ? result[0] : result;
        if (((header as { affectedRows?: number } | undefined)?.affectedRows ?? 0) > 0) deleted += 1;
      } else {
        failed = true;
        await database.update(photoBlobs).set({ serverUpdatedAt: now }).where(key);
      }
    } catch {
      // One failed row write does not stop the rest of the batch; reported.
      failed = true;
    }
  }
  if (failed) throw new Error("retired-generations");
  return deleted;
}

/**
 * 0.6 — remove deletion markers older than DELETION_MARKER_TTL_MS. A marker
 * holds no payload; its objects were deleted when it was written, and the
 * upload intents for the same record stay behind as the cleanup pointers for
 * any late PUT.
 */
export async function expireDeletionMarkers(database: Database, now: number): Promise<number> {
  const result = await database.delete(photoBlobs).where(and(
    inArray(photoBlobs.store, [...PHOTO_STORES]),
    eq(photoBlobs.contentType, DELETION_MARKER_CONTENT_TYPE),
    lt(photoBlobs.deletedAt, now - DELETION_MARKER_TTL_MS),
  ));
  const header = Array.isArray(result) ? result[0] : result;
  const rows = (header as { affectedRows?: number } | undefined)?.affectedRows;
  return typeof rows === "number" ? rows : 0;
}
