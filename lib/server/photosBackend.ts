import "server-only";

import { and, eq, gt, isNull, like, sql } from "drizzle-orm";

import type { Database } from "./db";
import { photoBackupConsent, photoBlobs } from "./schema";
import { intentPhotoStore, rememberUploadIntent } from "./photoUploadIntents";
import { isMissingTableError, PhotoConsentUnavailable } from "./photos";
import type { PhotoStore } from "@/lib/photos/keys";

// BUILD-PLAN K4, W5 — the storage half of the photo backup index.
//
// Same cut as V2's `sharingBackend.ts`: `photos.ts` holds the decisions —
// last-write-wins on `updatedAt`, and that a deleted photo's payload is
// nulled in the same write as its tombstone — and this file holds every query
// against `photoBlobs`. `photos.test.ts` runs the real `photos.ts` over a Map.
//
// No policy: nothing here decides what a payload contains or whether a
// deletion is allowed. It runs the query it is handed.

export interface StoredPhotoRow {
  store: string;
  recordId: string;
  objectKey: string;
  contentType: string;
  bytes: number;
  payload: unknown;
  updatedAt: number;
  deletedAt: number | null;
  serverUpdatedAt: number;
}

export interface PhotosBackend {
  upsert(row: {
    userId: string;
    store: string;
    recordId: string;
    objectKey: string;
    contentType: string;
    bytes: number;
    payload: unknown;
    updatedAt: number;
    deletedAt: number | null;
    serverUpdatedAt: number;
  }): Promise<void>;
  /** The live object key for one photo, or null. */
  findObjectKey(userId: string, store: string, recordId: string): Promise<string | null>;
  /** The row's state, or null when there is none (F03). */
  findRow(
    userId: string,
    store: string,
    recordId: string,
  ): Promise<{ objectKey: string; deletedAt: number | null } | null>;
  /** Drop one LIVE row (after its object is confirmed gone); a tombstone is never dropped. */
  deleteRow(userId: string, store: string, recordId: string, objectKey?: string): Promise<boolean>;
  markDeleted(
    userId: string,
    store: string,
    recordId: string,
    fields: { deletedAt: number; payload: null; bytes: number; serverUpdatedAt: number },
  ): Promise<void>;
  listSince(userId: string, since: number): Promise<StoredPhotoRow[]>;
  allKeys(
    userId: string,
  ): Promise<{ store: string; recordId: string; objectKey: string; deletedAt?: number | null }[]>;
  deleteAllRows(userId: string): Promise<void>;

  // Wave 0 item 0.6 — the server-held consent and the upload intents.
  /** The consent row, or null when none exists yet. Throws PhotoConsentUnavailable without the table. */
  readConsent(userId: string): Promise<PhotoConsentRow | null>;
  /** Insert or replace the consent row. Throws PhotoConsentUnavailable without the table. */
  writeConsent(userId: string, row: PhotoConsentRow & { updatedAt: number }): Promise<void>;
  /** Whether this account has at least one live (not deleted) photo row. */
  hasLivePhoto(userId: string): Promise<boolean>;
  /** One upload intent row (store is the intent store, e.g. `upload:photoEntries:g2`). */
  findIntent(userId: string, intentStore: string, recordId: string): Promise<{ objectKey: string; updatedAt: number } | null>;
  /** Every upload intent for one record, across generations. */
  intentKeysFor(userId: string, store: string, recordId: string): Promise<string[]>;
  /** Record a signed upload's cleanup obligation (lib/server/photoUploadIntents.ts). */
  rememberIntent(userId: string, store: string, recordId: string, objectKey: string, generation: number, now: number): Promise<void>;
  /** A payload-free deletion marker for a record that has no row yet (A06). */
  insertMarker(row: {
    userId: string;
    store: string;
    recordId: string;
    objectKey: string;
    contentType: string;
    deletedAt: number;
  }): Promise<void>;
}

export interface PhotoConsentRow {
  enabled: boolean;
  generation: number;
}

async function consentQuery<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (isMissingTableError(error)) throw new PhotoConsentUnavailable();
    throw error;
  }
}

function toStored(row: typeof photoBlobs.$inferSelect): StoredPhotoRow {
  return {
    store: row.store,
    recordId: row.recordId,
    objectKey: row.objectKey,
    contentType: row.contentType,
    bytes: row.bytes,
    payload: row.payload,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
    serverUpdatedAt: row.serverUpdatedAt,
  };
}

/** The real thing. Constructed once per request. */
export function drizzlePhotosBackend(database: Database): PhotosBackend {
  return {
    async upsert(row) {
      // F03, then wave 0 item 0.6 (A06): a row is replaced only while it is
      // live. A tombstone is final. Record ids are never reused for a new
      // photo, so a write that meets a tombstone is always a late confirm of
      // the deleted photo; it used to win whenever its client `updatedAt` was
      // newer than the deletion, which resurrected a photo she had deleted.
      // `deletedAt` is assigned LAST: MySQL evaluates these left to right, and
      // every condition must read the stored value.
      const wins = sql`(${photoBlobs.deletedAt} is null)`;
      const pick = (column: typeof photoBlobs.objectKey | typeof photoBlobs.contentType | typeof photoBlobs.bytes | typeof photoBlobs.payload | typeof photoBlobs.updatedAt | typeof photoBlobs.serverUpdatedAt | typeof photoBlobs.deletedAt) =>
        sql`if(${wins}, values(${column}), ${column})`;
      await database
        .insert(photoBlobs)
        .values(row)
        .onDuplicateKeyUpdate({
          set: {
            objectKey: pick(photoBlobs.objectKey),
            contentType: pick(photoBlobs.contentType),
            bytes: pick(photoBlobs.bytes),
            payload: pick(photoBlobs.payload),
            updatedAt: pick(photoBlobs.updatedAt),
            serverUpdatedAt: pick(photoBlobs.serverUpdatedAt),
            deletedAt: pick(photoBlobs.deletedAt),
          },
        });
    },

    async findRow(userId, store, recordId) {
      const rows = await database
        .select({ objectKey: photoBlobs.objectKey, deletedAt: photoBlobs.deletedAt })
        .from(photoBlobs)
        .where(
          and(
            eq(photoBlobs.userId, userId),
            eq(photoBlobs.store, store),
            eq(photoBlobs.recordId, recordId),
          ),
        )
        .limit(1);
      return rows[0] ?? null;
    },

    async deleteRow(userId, store, recordId, objectKey) {
      const result = await database
        .delete(photoBlobs)
        .where(
          and(
            eq(photoBlobs.userId, userId),
            eq(photoBlobs.store, store),
            eq(photoBlobs.recordId, recordId),
            objectKey === undefined ? undefined : eq(photoBlobs.objectKey, objectKey),
            // Fix round 1 (finding 4): called outside the account lock. A
            // deletion made meanwhile is a tombstone with the same key; it is
            // final and must never be removed here.
            isNull(photoBlobs.deletedAt),
          ),
        );
      const header = Array.isArray(result) ? result[0] : result;
      return ((header as { affectedRows?: number } | undefined)?.affectedRows ?? 0) > 0;
    },

    async findObjectKey(userId, store, recordId) {
      const rows = await database
        .select({ objectKey: photoBlobs.objectKey })
        .from(photoBlobs)
        .where(
          and(
            eq(photoBlobs.userId, userId),
            eq(photoBlobs.store, store),
            eq(photoBlobs.recordId, recordId),
          ),
        )
        .limit(1);
      return rows[0]?.objectKey ?? null;
    },

    async markDeleted(userId, store, recordId, fields) {
      await database
        .update(photoBlobs)
        .set(fields)
        .where(
          and(
            eq(photoBlobs.userId, userId),
            eq(photoBlobs.store, store),
            eq(photoBlobs.recordId, recordId),
          ),
        );
    },

    async listSince(userId, since) {
      const rows = await database
        .select()
        .from(photoBlobs)
        .where(and(eq(photoBlobs.userId, userId), gt(photoBlobs.serverUpdatedAt, since)));
      return rows.map(toStored);
    },

    async allKeys(userId) {
      return database
        .select({
          store: photoBlobs.store,
          recordId: photoBlobs.recordId,
          objectKey: photoBlobs.objectKey,
          deletedAt: photoBlobs.deletedAt,
        })
        .from(photoBlobs)
        .where(eq(photoBlobs.userId, userId));
    },

    async deleteAllRows(userId) {
      await database.delete(photoBlobs).where(eq(photoBlobs.userId, userId));
    },

    async readConsent(userId) {
      const rows = await consentQuery(() => database
        .select({ enabled: photoBackupConsent.enabled, generation: photoBackupConsent.generation })
        .from(photoBackupConsent)
        .where(eq(photoBackupConsent.userId, userId))
        .limit(1));
      return rows[0] ?? null;
    },

    async writeConsent(userId, row) {
      await consentQuery(() => database
        .insert(photoBackupConsent)
        .values({ userId, enabled: row.enabled, generation: row.generation, updatedAt: row.updatedAt })
        .onDuplicateKeyUpdate({ set: { enabled: row.enabled, generation: row.generation, updatedAt: row.updatedAt } }));
    },

    async hasLivePhoto(userId) {
      // Intent rows always carry a deletedAt, so `deletedAt is null` is a photo.
      const rows = await database
        .select({ recordId: photoBlobs.recordId })
        .from(photoBlobs)
        .where(and(eq(photoBlobs.userId, userId), isNull(photoBlobs.deletedAt)))
        .limit(1);
      return rows.length > 0;
    },

    async findIntent(userId, intentStore, recordId) {
      const rows = await database
        .select({ objectKey: photoBlobs.objectKey, updatedAt: photoBlobs.updatedAt })
        .from(photoBlobs)
        .where(and(eq(photoBlobs.userId, userId), eq(photoBlobs.store, intentStore), eq(photoBlobs.recordId, recordId)))
        .limit(1);
      return rows[0] ?? null;
    },

    async intentKeysFor(userId, store, recordId) {
      const rows = await database
        .select({ store: photoBlobs.store, objectKey: photoBlobs.objectKey })
        .from(photoBlobs)
        .where(and(eq(photoBlobs.userId, userId), like(photoBlobs.store, `upload:${store}%`), eq(photoBlobs.recordId, recordId)));
      return rows.filter((row) => intentPhotoStore(row.store) === store).map((row) => row.objectKey);
    },

    async rememberIntent(userId, store, recordId, objectKey, generation, now) {
      await rememberUploadIntent(database, userId, store as PhotoStore, recordId, objectKey, now, generation);
    },

    async insertMarker(row) {
      await database
        .insert(photoBlobs)
        .values({ ...row, bytes: 0, payload: null, updatedAt: row.deletedAt, serverUpdatedAt: row.deletedAt })
        // Under the account lock there is no row; if one appeared anyway, keep it.
        .onDuplicateKeyUpdate({ set: { userId: sql`${photoBlobs.userId}` } });
    },
  };
}
