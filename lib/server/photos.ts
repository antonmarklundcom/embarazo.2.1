import "server-only";

import type { PhotosBackend } from "./photosBackend";
import { generationOfKey, isPhotoStore, type PhotoStore } from "@/lib/photos/keys";

/**
 * Wave 0 item 0.6: the consent table does not exist (the code was deployed
 * before migration 0018 ran). Signing, confirming and enabling refuse;
 * listing, restoring, deleting and login keep working.
 */
export class PhotoConsentUnavailable extends Error {
  constructor() {
    super("photoBackupConsent table missing");
    this.name = "PhotoConsentUnavailable";
  }
}

/** MySQL ER_NO_SUCH_TABLE, raw or wrapped in a Drizzle query error's `cause`. */
export function isMissingTableError(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 4; depth++) {
    const value = current as { code?: unknown; errno?: unknown; cause?: unknown };
    if (value.code === "ER_NO_SUCH_TABLE" || value.errno === 1146) return true;
    current = value.cause;
  }
  return false;
}

/** 0.6: the contentType of a payload-free deletion marker (see `deletePhoto`). */
export const DELETION_MARKER_CONTENT_TYPE = "application/x-mibebe-delete-marker";

// BUILD-PLAN K4 — the index of what a user has backed up.
//
// The bytes live in object storage; this is the row that says one exists. It
// carries the photo's own metadata as an **opaque payload**, the same envelope
// `syncRecords` uses (§4.3) — a bump photo's week is health data, and the
// server has no reason to be able to read it.
//
// W5: every function below takes a `PhotosBackend` (`lib/server/
// photosBackend.ts`) rather than a `Database`, the same cut V2 gave
// `sharing.ts`. `photos.test.ts` runs these functions, unchanged, over a Map.

export interface PhotoBlobRecord {
  store: PhotoStore;
  recordId: string;
  objectKey: string;
  contentType: string;
  bytes: number;
  payload: unknown;
  updatedAt: number;
  deletedAt: number | null;
  serverUpdatedAt: number;
}

/**
 * Record an uploaded photo, or update the record of one.
 *
 * Last-write-wins on the client `updatedAt` is the backend's contract for
 * `upsert` — exactly like A3's sync — so a photo deleted on one phone and
 * re-added on another resolves the same way whichever order the requests
 * arrive in.
 */
export async function recordPhoto(
  backend: PhotosBackend,
  userId: string,
  input: {
    store: PhotoStore;
    recordId: string;
    objectKey: string;
    contentType: string;
    bytes: number;
    payload: unknown;
    updatedAt: number;
  },
  now: number,
): Promise<void> {
  await backend.upsert({
    userId,
    store: input.store,
    recordId: input.recordId,
    objectKey: input.objectKey,
    contentType: input.contentType,
    bytes: input.bytes,
    payload: input.payload ?? null,
    updatedAt: input.updatedAt,
    deletedAt: null,
    serverUpdatedAt: now,
  });
}

/**
 * Mark one photo deleted and forget its metadata.
 *
 * The row survives as a **tombstone** so a second device learns the photo is
 * gone instead of re-uploading it forever — but the payload is nulled in the
 * same statement. There is no reason for the server to keep the week of a
 * photo the user just deleted, which is the rule A3 already applies to a
 * deleted sync record.
 */
export async function markPhotoDeleted(
  backend: PhotosBackend,
  userId: string,
  store: PhotoStore,
  recordId: string,
  now: number,
): Promise<string | null> {
  const objectKey = await backend.findObjectKey(userId, store, recordId);
  if (!objectKey) return null;

  await backend.markDeleted(userId, store, recordId, {
    deletedAt: now,
    payload: null,
    bytes: 0,
    serverUpdatedAt: now,
  });

  return objectKey;
}

/** Everything this user has, changed after `since`. */
export async function listPhotos(
  backend: PhotosBackend,
  userId: string,
  since = 0,
): Promise<PhotoBlobRecord[]> {
  const rows = await backend.listSince(userId, since);

  return rows.filter((row) => isPhotoStore(row.store)).map((row) => ({
    store: row.store as PhotoStore,
    recordId: row.recordId,
    objectKey: row.objectKey,
    contentType: row.contentType,
    bytes: row.bytes,
    payload: row.payload,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
    serverUpdatedAt: row.serverUpdatedAt,
  }));
}

/** Every live object key for this user — the opt-out and deletion paths. */
export async function allObjectKeys(
  backend: PhotosBackend,
  userId: string,
): Promise<{ store: string; recordId: string; objectKey: string; deletedAt: number | null }[]> {
  const rows = await backend.allKeys(userId);

  return rows.map((row) => ({
    store: row.store,
    recordId: row.recordId,
    objectKey: row.objectKey,
    deletedAt: row.deletedAt ?? null,
  }));
}

/** Drop every row for this user. Used by the opt-out, after the objects go. */
export async function deleteAllPhotoRows(
  backend: PhotosBackend,
  userId: string,
): Promise<void> {
  await backend.deleteAllRows(userId);
}

/** F03 — a row's state: null (never recorded), live, or a tombstone. */
export async function photoRow(
  backend: PhotosBackend,
  userId: string,
  store: PhotoStore,
  recordId: string,
): Promise<{ objectKey: string; deletedAt: number | null } | null> {
  return backend.findRow(userId, store, recordId);
}

// ---------------------------------------------------------------------------
// Wave 0 item 0.6 — "off means off", held by the server
// ---------------------------------------------------------------------------

export interface PhotoConsentState {
  enabled: boolean;
  /** Goes up by one every time backup is switched off. */
  generation: number;
}

/**
 * The default for an account that has no consent row yet (every account that
 * existed before migration 0018): backup counts as ON at generation 0 when the
 * account has at least one live photo, OFF otherwise. It is decided in code,
 * lazily, and written the first time a photo action takes the account lock, so
 * it cannot flip later when she deletes her last photo.
 */
async function defaultConsent(backend: PhotosBackend, userId: string): Promise<PhotoConsentState> {
  return { enabled: await backend.hasLivePhoto(userId), generation: 0 };
}

/** What the server would answer now, without writing. Null without the table. */
export async function readPhotoConsent(backend: PhotosBackend, userId: string): Promise<PhotoConsentState | null> {
  try {
    return (await backend.readConsent(userId)) ?? (await defaultConsent(backend, userId));
  } catch (error) {
    if (error instanceof PhotoConsentUnavailable) return null;
    throw error;
  }
}

/**
 * The account's consent, creating its row from the default if needed. Call
 * ONLY inside `withAccountWrite`, with that transaction's backend. Throws
 * `PhotoConsentUnavailable` when the table is missing.
 */
export async function ensurePhotoConsent(backend: PhotosBackend, userId: string, now: number): Promise<PhotoConsentState> {
  const existing = await backend.readConsent(userId);
  if (existing) return existing;
  const fresh = await defaultConsent(backend, userId);
  await backend.writeConsent(userId, { ...fresh, updatedAt: now });
  return fresh;
}

/**
 * May this request sign or confirm an upload? Only while backup is on AND the
 * request names the current generation. A client that names none (installed
 * before 0.6) is an old setting and is refused.
 */
export function uploadAllowed(consent: PhotoConsentState, generation: number | undefined): boolean {
  return consent.enabled && generation === consent.generation;
}

/** A row whose key belongs to a switched-off generation is logically deleted. */
export function isRetiredKey(objectKey: string, consent: PhotoConsentState | null): boolean {
  return consent !== null && generationOfKey(objectKey) < consent.generation;
}

/**
 * Switch backup on for the account, from the generation the phone saw. The
 * generation does not change.
 *
 * Fix round 1 (finding 1): a switch-on that names an older generation was
 * made before a newer switch-off (a delayed or replayed request). It is
 * refused with the current state and changes nothing: a switch-off is never
 * undone by a request older than it.
 */
export async function switchPhotoBackupOn(
  backend: PhotosBackend,
  userId: string,
  seen: number,
  now: number,
): Promise<{ ok: true; consent: PhotoConsentState } | { ok: false; consent: PhotoConsentState }> {
  const current = await ensurePhotoConsent(backend, userId, now);
  if (seen !== current.generation) return { ok: false, consent: current };
  const next = { enabled: true, generation: current.generation };
  if (!current.enabled) await backend.writeConsent(userId, { ...next, updatedAt: now });
  return { ok: true, consent: next };
}

/**
 * Switch backup off, idempotently per generation.
 *
 * `requested` is the generation the phone is switching off. When it is the
 * current one, backup goes OFF and the generation goes up. When it is older,
 * that switch-off already happened: nothing changes, and only the copies of
 * generations up to `requested` are deleted, never a newer generation's. A
 * request with no generation (a client installed before 0.6, or its queued
 * retry) is a switch-off of the current generation: that client's opt-out is
 * honoured, even if it was queued before a newer switch-on elsewhere.
 *
 * Fix round 1 (finding 2), kept on purpose and listed for the owner: such a
 * switch-off deletes EVERY copy up to the current generation, including the
 * copies a 0.6 phone stored after a newer switch-on. The server cannot tell
 * an old client's fresh opt-out from its stale retry, and keeping those
 * copies would mean an opt-out that leaves photos on the server.
 *
 * Returns the state after it and the newest generation whose copies go, or
 * null for a generation the server never issued.
 */
export async function switchPhotoBackupOff(
  backend: PhotosBackend,
  userId: string,
  requested: number | undefined,
  now: number,
): Promise<{ consent: PhotoConsentState; cutoff: number } | null> {
  const current = await ensurePhotoConsent(backend, userId, now);
  const target = requested ?? current.generation;
  if (target > current.generation) return null;
  if (target < current.generation) return { consent: current, cutoff: target };
  const next = { enabled: false, generation: current.generation + 1 };
  await backend.writeConsent(userId, { ...next, updatedAt: now });
  return { consent: next, cutoff: target };
}

/**
 * Delete one photo, whether or not it was ever confirmed (A06).
 *
 * - live: tombstone it (payload nulled), as before;
 * - already a tombstone: nothing to write, its key is retried;
 * - no row, but an upload was signed for it: write a payload-free marker so a
 *   late confirm is refused. Without an intent nothing can be confirmed for
 *   it, so nothing is written.
 *
 * Returns every object key that must be deleted: the row's and every signed
 * upload's for this record, in every generation. Call under the account lock;
 * delete the objects AFTER it commits.
 */
export async function deletePhoto(
  backend: PhotosBackend,
  userId: string,
  store: PhotoStore,
  recordId: string,
  markerKey: string,
  now: number,
): Promise<string[]> {
  const row = await backend.findRow(userId, store, recordId);
  const intents = await backend.intentKeysFor(userId, store, recordId);
  const keys = new Set(intents);
  if (row) {
    if (row.deletedAt === null) await markPhotoDeleted(backend, userId, store, recordId, now);
    keys.add(row.objectKey);
  } else if (intents.length > 0) {
    await backend.insertMarker({
      // Always the current generation's key (review finding: an intent of an
      // older generation could be returned first and make the marker look
      // like a retired copy).
      userId, store, recordId, objectKey: markerKey,
      contentType: DELETION_MARKER_CONTENT_TYPE, deletedAt: now,
    });
  }
  return [...keys];
}

/** Drop one row — only once its object is confirmed gone. */
export async function forgetPhotoRow(
  backend: PhotosBackend,
  userId: string,
  store: string,
  recordId: string,
  /** 0.6: only while the row still points at this object (outside the lock). */
  objectKey?: string,
): Promise<boolean> {
  // True only when a live row went (a tombstone written meanwhile stays).
  return backend.deleteRow(userId, store, recordId, objectKey);
}
