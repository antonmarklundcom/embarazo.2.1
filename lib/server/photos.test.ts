import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  allObjectKeys,
  deleteAllPhotoRows,
  deletePhoto,
  DELETION_MARKER_CONTENT_TYPE,
  ensurePhotoConsent,
  isMissingTableError,
  isRetiredKey,
  listPhotos,
  markPhotoDeleted,
  readPhotoConsent,
  recordPhoto,
  switchPhotoBackupOff,
  switchPhotoBackupOn,
  uploadAllowed,
} from "./photos";
import { DELETION_MARKER_CONTENT_TYPE as INTENTS_MARKER_TYPE } from "./photoUploadIntents";
import type { PhotoStore } from "@/lib/photos/keys";
import { memoryPhotosBackend } from "@/test/support/memoryPhotosBackend";

// K4, W5 — what the photo backup index decides, asserted.
//
// These run the real `lib/server/photos.ts` — the same functions `/api/v1/
// photos` calls, unmodified — with a Map underneath instead of MySQL, the
// same cut A3's `sync.test.ts` and V2's `sharing.test.ts` use. `lib/photos/
// routeContract.test.ts` still watches the route's own properties (the key
// built from the session, the whitelist, the TTLs).

// 0.6: the shared Map backend (test/support/memoryPhotosBackend.ts), which
// mirrors the ON DUPLICATE KEY UPDATE: the primary key is (userId, store,
// recordId), and a row is replaced only while it is live.
const memoryBackend = memoryPhotosBackend;

const OWNER = "user-owner";
const STRANGER = "user-stranger";
const STORE: PhotoStore = "photoEntries";
const NOW = 1_760_000_000_000;

describe("recording a photo", () => {
  it("stores it live, with the given object key and payload", async () => {
    const backend = memoryBackend();

    await recordPhoto(
      backend,
      OWNER,
      { store: STORE, recordId: "r1", objectKey: "u/owner/r1.jpg", contentType: "image/jpeg", bytes: 1234, payload: { week: 20 }, updatedAt: NOW },
      NOW,
    );

    const row = backend.rows.get(`${OWNER}|${STORE}|r1`);
    expect(row).toMatchObject({
      objectKey: "u/owner/r1.jpg",
      payload: { week: 20 },
      deletedAt: null,
      serverUpdatedAt: NOW,
    });
  });

  it("stores a null payload when none is given", async () => {
    const backend = memoryBackend();

    await recordPhoto(
      backend,
      OWNER,
      { store: STORE, recordId: "r1", objectKey: "u/owner/r1.jpg", contentType: "image/jpeg", bytes: 1234, payload: undefined, updatedAt: NOW },
      NOW,
    );

    expect(backend.rows.get(`${OWNER}|${STORE}|r1`)?.payload).toBeNull();
  });

  it("replaces the same photo's row rather than adding a second one", async () => {
    const backend = memoryBackend();
    await recordPhoto(
      backend,
      OWNER,
      { store: STORE, recordId: "r1", objectKey: "old.jpg", contentType: "image/jpeg", bytes: 100, payload: null, updatedAt: NOW },
      NOW,
    );

    await recordPhoto(
      backend,
      OWNER,
      { store: STORE, recordId: "r1", objectKey: "new.jpg", contentType: "image/jpeg", bytes: 200, payload: null, updatedAt: NOW + 1000 },
      NOW + 1000,
    );

    expect(backend.rows.size).toBe(1);
    expect(backend.rows.get(`${OWNER}|${STORE}|r1`)?.objectKey).toBe("new.jpg");
  });

  // 0.6 (A06, correction 9) — CHANGED ON PURPOSE. This test used to be
  // "clears a previous tombstone when the same photo is re-uploaded": a
  // confirm whose client `updatedAt` was newer than the deletion revived the
  // row, so a phone with a wrong clock (or any confirm after a deletion made
  // with an older clock) resurrected a photo she had deleted. Record ids are
  // never reused for a new photo, so a tombstone is now final.
  it("never clears a tombstone, even for a confirm with a newer client time", async () => {
    const backend = memoryBackend();
    backend.rows.set(`${OWNER}|${STORE}|r1`, {
      userId: OWNER, store: STORE, recordId: "r1", objectKey: "old.jpg", contentType: "image/jpeg", bytes: 0, payload: null, updatedAt: NOW, deletedAt: NOW, serverUpdatedAt: NOW,
    });

    await recordPhoto(
      backend,
      OWNER,
      { store: STORE, recordId: "r1", objectKey: "new.jpg", contentType: "image/jpeg", bytes: 500, payload: { week: 22 }, updatedAt: NOW + 1000 },
      NOW + 1000,
    );

    expect(backend.rows.get(`${OWNER}|${STORE}|r1`)).toMatchObject({ deletedAt: NOW, payload: null, objectKey: "old.jpg" });
  });
});

describe("F03 — a late confirm cannot resurrect a deleted photo", () => {
  it("keeps the tombstone when the confirm carries the photo's (older) creation time", async () => {
    const backend = memoryBackend();
    const createdAt = NOW - 60_000;
    await recordPhoto(backend, OWNER, { store: STORE, recordId: "late", objectKey: "k", contentType: "image/jpeg", bytes: 1, payload: { week: 20 }, updatedAt: createdAt }, NOW - 50_000);
    await markPhotoDeleted(backend, OWNER, STORE, "late", NOW);

    // The slow upload's confirm arrives after the deletion.
    await recordPhoto(backend, OWNER, { store: STORE, recordId: "late", objectKey: "k", contentType: "image/jpeg", bytes: 1, payload: { week: 20 }, updatedAt: createdAt }, NOW + 5_000);

    const row = backend.rows.get(`${OWNER}|${STORE}|late`);
    expect(row?.deletedAt).toBe(NOW);
    expect(row?.payload).toBeNull();
  });
});

describe("deleting a photo", () => {
  async function seed(backend: ReturnType<typeof memoryBackend>): Promise<void> {
    await recordPhoto(
      backend,
      OWNER,
      { store: STORE, recordId: "r1", objectKey: "u/owner/r1.jpg", contentType: "image/jpeg", bytes: 1234, payload: { week: 20 }, updatedAt: NOW },
      NOW,
    );
  }

  it("tombstones the row and returns the object key to delete", async () => {
    const backend = memoryBackend();
    await seed(backend);

    const objectKey = await markPhotoDeleted(backend, OWNER, STORE, "r1", NOW + 1000);

    expect(objectKey).toBe("u/owner/r1.jpg");
    const row = backend.rows.get(`${OWNER}|${STORE}|r1`)!;
    expect(row.deletedAt).toBe(NOW + 1000);
    expect(row.payload).toBeNull();
    expect(row.bytes).toBe(0);
    expect(row.serverUpdatedAt).toBe(NOW + 1000);
  });

  it("keeps the row itself, as a tombstone, so a second device learns it is gone", async () => {
    const backend = memoryBackend();
    await seed(backend);

    await markPhotoDeleted(backend, OWNER, STORE, "r1", NOW + 1000);

    expect(backend.rows.has(`${OWNER}|${STORE}|r1`)).toBe(true);
  });

  it("reports a photo nobody uploaded as not found, not as an error", async () => {
    const backend = memoryBackend();

    expect(await markPhotoDeleted(backend, OWNER, STORE, "no-such-record", NOW)).toBeNull();
  });

  it("does not delete another account's photo of the same store and id", async () => {
    const backend = memoryBackend();
    await seed(backend);

    const objectKey = await markPhotoDeleted(backend, STRANGER, STORE, "r1", NOW + 1000);

    expect(objectKey).toBeNull();
    expect(backend.rows.get(`${OWNER}|${STORE}|r1`)?.deletedAt).toBeNull();
  });
});

describe("listing what an account has", () => {
  it("returns only what changed after the given cursor", async () => {
    const backend = memoryBackend();
    await recordPhoto(backend, OWNER, { store: STORE, recordId: "old", objectKey: "old.jpg", contentType: "image/jpeg", bytes: 1, payload: null, updatedAt: NOW - 5000 }, NOW - 5000);
    await recordPhoto(backend, OWNER, { store: STORE, recordId: "new", objectKey: "new.jpg", contentType: "image/jpeg", bytes: 1, payload: null, updatedAt: NOW }, NOW);

    const rows = await listPhotos(backend, OWNER, NOW - 1000);

    expect(rows.map((r) => r.recordId)).toEqual(["new"]);
  });

  it("never returns another account's photos", async () => {
    const backend = memoryBackend();
    await recordPhoto(backend, STRANGER, { store: STORE, recordId: "theirs", objectKey: "x.jpg", contentType: "image/jpeg", bytes: 1, payload: null, updatedAt: NOW }, NOW);

    const rows = await listPhotos(backend, OWNER, 0);

    expect(rows).toEqual([]);
  });

  it("includes a tombstone, so a second device learns a photo is gone", async () => {
    const backend = memoryBackend();
    await recordPhoto(backend, OWNER, { store: STORE, recordId: "r1", objectKey: "x.jpg", contentType: "image/jpeg", bytes: 1, payload: null, updatedAt: NOW }, NOW);
    await markPhotoDeleted(backend, OWNER, STORE, "r1", NOW + 1000);

    const rows = await listPhotos(backend, OWNER, 0);

    expect(rows).toEqual([expect.objectContaining({ recordId: "r1", deletedAt: NOW + 1000 })]);
  });
});

describe("the opt-out", () => {
  it("lists only this account's live object keys", async () => {
    const backend = memoryBackend();
    await recordPhoto(backend, OWNER, { store: STORE, recordId: "r1", objectKey: "mine.jpg", contentType: "image/jpeg", bytes: 1, payload: null, updatedAt: NOW }, NOW);
    await recordPhoto(backend, STRANGER, { store: STORE, recordId: "r2", objectKey: "theirs.jpg", contentType: "image/jpeg", bytes: 1, payload: null, updatedAt: NOW }, NOW);

    const keys = await allObjectKeys(backend, OWNER);

    // 0.6: with deletedAt, so a switch-off keeps tombstones while deleting their objects.
    expect(keys).toEqual([{ store: STORE, recordId: "r1", objectKey: "mine.jpg", deletedAt: null }]);
  });

  it("drops every row for the account, and none of another's", async () => {
    const backend = memoryBackend();
    await recordPhoto(backend, OWNER, { store: STORE, recordId: "r1", objectKey: "mine.jpg", contentType: "image/jpeg", bytes: 1, payload: null, updatedAt: NOW }, NOW);
    await recordPhoto(backend, STRANGER, { store: STORE, recordId: "r2", objectKey: "theirs.jpg", contentType: "image/jpeg", bytes: 1, payload: null, updatedAt: NOW }, NOW);

    await deleteAllPhotoRows(backend, OWNER);

    expect(await listPhotos(backend, OWNER, 0)).toEqual([]);
    expect(await listPhotos(backend, STRANGER, 0)).toHaveLength(1);
  });
});

describe("0.6 — the server holds whether backup is on, and its generation", () => {
  const live = (backend: ReturnType<typeof memoryBackend>) => backend.rows.set(`${OWNER}|${STORE}|old`, {
    userId: OWNER, store: STORE, recordId: "old", objectKey: `fotos/${OWNER}/${STORE}/old`, contentType: "image/jpeg",
    bytes: 1, payload: null, updatedAt: NOW, deletedAt: null, serverUpdatedAt: NOW,
  });

  it("defaults an existing account with a live photo to ON at generation 0, and keeps its photos", async () => {
    const backend = memoryBackend();
    live(backend);
    expect(await ensurePhotoConsent(backend, OWNER, NOW)).toEqual({ enabled: true, generation: 0 });
    expect(backend.consent.get(OWNER)).toMatchObject({ enabled: true, generation: 0 });
    expect(await listPhotos(backend, OWNER)).toHaveLength(1);
    expect(isRetiredKey(`fotos/${OWNER}/${STORE}/old`, { enabled: true, generation: 0 })).toBe(false);
  });

  it("defaults an account with no live photo to OFF, and does not flip once written", async () => {
    const backend = memoryBackend();
    expect(await ensurePhotoConsent(backend, OWNER, NOW)).toEqual({ enabled: false, generation: 0 });
    live(backend);
    expect(await ensurePhotoConsent(backend, OWNER, NOW)).toEqual({ enabled: false, generation: 0 });
  });

  it("refuses an upload unless backup is on AND the request names the current generation", () => {
    expect(uploadAllowed({ enabled: true, generation: 2 }, 2)).toBe(true);
    expect(uploadAllowed({ enabled: true, generation: 2 }, 1)).toBe(false);
    expect(uploadAllowed({ enabled: true, generation: 2 }, undefined)).toBe(false); // pre-0.6 client
    expect(uploadAllowed({ enabled: false, generation: 2 }, 2)).toBe(false);
  });

  it("switching off bumps the generation once; a delayed retry of it changes nothing", async () => {
    const backend = memoryBackend();
    await switchPhotoBackupOn(backend, OWNER, 0, NOW);
    expect(await switchPhotoBackupOff(backend, OWNER, 0, NOW)).toEqual({ consent: { enabled: false, generation: 1 }, cutoff: 0 });
    await switchPhotoBackupOn(backend, OWNER, 1, NOW + 1);
    expect(await readPhotoConsent(backend, OWNER)).toEqual({ enabled: true, generation: 1 });
    // The first switch-off's retry arrives after the switch back on.
    expect(await switchPhotoBackupOff(backend, OWNER, 0, NOW + 2)).toEqual({ consent: { enabled: true, generation: 1 }, cutoff: 0 });
    expect(await switchPhotoBackupOff(backend, OWNER, 7, NOW + 2)).toBeNull();
  });

  it("a switch-off with no generation (pre-0.6 client) switches off the current one", async () => {
    const backend = memoryBackend();
    await switchPhotoBackupOn(backend, OWNER, 0, NOW);
    expect(await switchPhotoBackupOff(backend, OWNER, undefined, NOW)).toEqual({ consent: { enabled: false, generation: 1 }, cutoff: 0 });
  });

  it("switching on again does not bring back an old generation", async () => {
    const backend = memoryBackend();
    await switchPhotoBackupOn(backend, OWNER, 0, NOW);
    await switchPhotoBackupOff(backend, OWNER, 0, NOW);
    const on = (await switchPhotoBackupOn(backend, OWNER, 1, NOW)).consent;
    expect(uploadAllowed(on, 0)).toBe(false);
    expect(uploadAllowed(on, 1)).toBe(true);
  });

  it("fix round 1, finding 1: a switch-on naming an older generation changes nothing and reports the current state", async () => {
    const backend = memoryBackend();
    await switchPhotoBackupOn(backend, OWNER, 0, NOW);
    await switchPhotoBackupOff(backend, OWNER, 0, NOW + 1);
    expect(await switchPhotoBackupOn(backend, OWNER, 0, NOW + 2)).toEqual({ ok: false, consent: { enabled: false, generation: 1 } });
    expect(await readPhotoConsent(backend, OWNER)).toEqual({ enabled: false, generation: 1 });
    // A generation the server never issued is refused the same way.
    expect((await switchPhotoBackupOn(backend, OWNER, 9, NOW + 3)).ok).toBe(false);
  });

  it("without the consent table, reading answers null and writing throws (signing refuses)", async () => {
    const backend = memoryBackend();
    backend.consentMissing = true;
    expect(await readPhotoConsent(backend, OWNER)).toBeNull();
    await expect(ensurePhotoConsent(backend, OWNER, NOW)).rejects.toThrow("photoBackupConsent");
  });

  it("recognises MySQL's missing-table error raw and wrapped by Drizzle", () => {
    expect(isMissingTableError({ code: "ER_NO_SUCH_TABLE" })).toBe(true);
    expect(isMissingTableError(Object.assign(new Error("Failed query"), { cause: { errno: 1146 } }))).toBe(true);
    expect(isMissingTableError(new Error("ER_LOCK_DEADLOCK"))).toBe(false);
  });
});

describe("0.6 (A06) — a deletion before the first confirm", () => {
  it("leaves a payload-free marker when an upload was signed, and returns every key to delete", async () => {
    const backend = memoryBackend();
    await backend.rememberIntent(OWNER, STORE, "r9", `fotos/${OWNER}/${STORE}/r9.g2`, 2, NOW);
    const keys = await deletePhoto(backend, OWNER, STORE, "r9", `fotos/${OWNER}/${STORE}/r9`, NOW + 1);
    expect(keys).toEqual([`fotos/${OWNER}/${STORE}/r9.g2`]);
    expect(backend.rows.get(`${OWNER}|${STORE}|r9`)).toMatchObject({
      deletedAt: NOW + 1, payload: null, bytes: 0, contentType: DELETION_MARKER_CONTENT_TYPE,
    });
    // The late confirm cannot overwrite it.
    await recordPhoto(backend, OWNER, { store: STORE, recordId: "r9", objectKey: "k", contentType: "image/jpeg", bytes: 1, payload: { week: 9 }, updatedAt: NOW + 9 }, NOW + 9);
    expect(backend.rows.get(`${OWNER}|${STORE}|r9`)?.deletedAt).toBe(NOW + 1);
  });

  it("writes nothing for a record no upload was ever signed for (opposite failure)", async () => {
    const backend = memoryBackend();
    expect(await deletePhoto(backend, OWNER, STORE, "never", `fotos/${OWNER}/${STORE}/never`, NOW)).toEqual([]);
    expect(backend.rows.size).toBe(0);
  });

  it("still tombstones a live photo as before, and deletes its in-flight uploads too", async () => {
    const backend = memoryBackend();
    await recordPhoto(backend, OWNER, { store: STORE, recordId: "r1", objectKey: "a", contentType: "image/jpeg", bytes: 1, payload: { week: 1 }, updatedAt: NOW }, NOW);
    await backend.rememberIntent(OWNER, STORE, "r1", "b", 1, NOW);
    expect((await deletePhoto(backend, OWNER, STORE, "r1", "m", NOW + 1)).sort()).toEqual(["a", "b"]);
    expect(backend.rows.get(`${OWNER}|${STORE}|r1`)).toMatchObject({ deletedAt: NOW + 1, payload: null });
  });

  it("keeps one marker content type for photos.ts and the maintenance queue", () => {
    expect(INTENTS_MARKER_TYPE).toBe(DELETION_MARKER_CONTENT_TYPE);
  });
});

describe("the cut itself", () => {
  it("keeps photos.ts free of Drizzle entirely", () => {
    // The same discipline V2 documents for sharing.ts: nothing here builds a
    // query, so a page or a route that forgot to go through the backend has
    // no shortcut available to reach for.
    const source = readFileSync(join(process.cwd(), "lib", "server", "photos.ts"), "utf8");
    expect(source).not.toContain("drizzle-orm");
    expect(source).not.toContain('from "./schema"');
  });
});
