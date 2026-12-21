import type { PhotoConsentRow, PhotosBackend, StoredPhotoRow } from "@/lib/server/photosBackend";
import { PhotoConsentUnavailable } from "@/lib/server/photos";
import { intentPhotoStore, uploadIntentStore } from "@/lib/server/photoUploadIntents";
import type { PhotoStore } from "@/lib/photos/keys";

// Wave 0 item 0.6 — one in-memory `PhotosBackend` for the photo tests, so the
// unit tests, the real route handler tests and the device tests all run the
// same rules the SQL in lib/server/photosBackend.ts implements:
//
//   - the primary key is (userId, store, recordId);
//   - `upsert` replaces a row only while it is live (a tombstone is final);
//   - an upload intent never moves its objectKey and only extends its expiry;
//   - `consentMissing` models code running before migration 0018.

export type MemoryRow = StoredPhotoRow & { userId: string };

export interface MemoryPhotosBackend extends PhotosBackend {
  rows: Map<string, MemoryRow>;
  consent: Map<string, PhotoConsentRow & { updatedAt: number }>;
  /** Simulate the consent table not existing yet. */
  consentMissing: boolean;
}

const URL_TTL_MS = 15 * 60 * 1000;

export function memoryPhotosBackend(): MemoryPhotosBackend {
  const rows = new Map<string, MemoryRow>();
  const consent = new Map<string, PhotoConsentRow & { updatedAt: number }>();
  const key = (userId: string, store: string, recordId: string) => `${userId}|${store}|${recordId}`;
  const backend: MemoryPhotosBackend = {
    rows,
    consent,
    consentMissing: false,

    async upsert(row) {
      const existing = rows.get(key(row.userId, row.store, row.recordId));
      if (existing) {
        if (existing.deletedAt === null) Object.assign(existing, row);
        return;
      }
      rows.set(key(row.userId, row.store, row.recordId), { ...row });
    },
    async findObjectKey(userId, store, recordId) {
      return rows.get(key(userId, store, recordId))?.objectKey ?? null;
    },
    async findRow(userId, store, recordId) {
      const row = rows.get(key(userId, store, recordId));
      return row ? { objectKey: row.objectKey, deletedAt: row.deletedAt } : null;
    },
    async deleteRow(userId, store, recordId, objectKey) {
      const row = rows.get(key(userId, store, recordId));
      // Fix round 1 (finding 4): live rows only, like the SQL.
      if (row && row.deletedAt === null && (objectKey === undefined || row.objectKey === objectKey)) return rows.delete(key(userId, store, recordId));
      return false;
    },
    async markDeleted(userId, store, recordId, fields) {
      const row = rows.get(key(userId, store, recordId));
      if (row) Object.assign(row, fields);
    },
    async listSince(userId, since) {
      return [...rows.values()]
        .filter((row) => row.userId === userId && row.serverUpdatedAt > since)
        .map((row): StoredPhotoRow => {
          const { userId: _omit, ...rest } = row;
          void _omit;
          return { ...rest };
        });
    },
    async allKeys(userId) {
      return [...rows.values()]
        .filter((row) => row.userId === userId)
        .map(({ store, recordId, objectKey, deletedAt }) => ({ store, recordId, objectKey, deletedAt }));
    },
    async deleteAllRows(userId) {
      for (const [k, row] of rows) if (row.userId === userId) rows.delete(k);
    },

    async readConsent(userId) {
      if (backend.consentMissing) throw new PhotoConsentUnavailable();
      const row = consent.get(userId);
      return row ? { enabled: row.enabled, generation: row.generation } : null;
    },
    async writeConsent(userId, row) {
      if (backend.consentMissing) throw new PhotoConsentUnavailable();
      consent.set(userId, { ...row });
    },
    async hasLivePhoto(userId) {
      return [...rows.values()].some((row) => row.userId === userId && row.deletedAt === null);
    },
    async findIntent(userId, intentStore, recordId) {
      const row = rows.get(key(userId, intentStore, recordId));
      return row ? { objectKey: row.objectKey, updatedAt: row.updatedAt } : null;
    },
    async intentKeysFor(userId, store, recordId) {
      return [...rows.values()]
        .filter((row) => row.userId === userId && row.recordId === recordId && intentPhotoStore(row.store) === store)
        .map((row) => row.objectKey);
    },
    async rememberIntent(userId, store, recordId, objectKey, generation, now) {
      const intentStore = uploadIntentStore(store as PhotoStore, generation);
      const existing = rows.get(key(userId, intentStore, recordId));
      if (existing) {
        existing.updatedAt = Math.max(existing.updatedAt, now + URL_TTL_MS);
        existing.serverUpdatedAt = Math.max(existing.serverUpdatedAt, now);
        return;
      }
      rows.set(key(userId, intentStore, recordId), {
        userId, store: intentStore, recordId, objectKey, contentType: "application/x-mibebe-upload-intent",
        bytes: 0, payload: null, updatedAt: now + URL_TTL_MS, deletedAt: now, serverUpdatedAt: now,
      });
    },
    async insertMarker(row) {
      if (rows.has(key(row.userId, row.store, row.recordId))) return;
      rows.set(key(row.userId, row.store, row.recordId), {
        ...row, bytes: 0, payload: null, updatedAt: row.deletedAt, serverUpdatedAt: row.deletedAt,
      });
    },
  };
  return backend;
}
