import { beforeEach, describe, expect, it, vi } from "vitest";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import type { Database } from "./db";
import { photoBackupConsent, photoBlobs, users } from "./schema";
import { listPhotos } from "./photos";
import type { PhotosBackend } from "./photosBackend";
import {
  DELETION_MARKER_CONTENT_TYPE, DELETION_MARKER_TTL_MS, expireDeletionMarkers, intentPhotoStore, isUploadIntentStore,
  rememberUploadIntent, RETIRED_GENERATION_GRACE_MS, retryRetiredGenerations, retryUploadIntents,
  uploadIntentStore, uploadRetentionUntil, UPLOAD_CLEANUP_RETRY_MS,
} from "./photoUploadIntents";
import { drizzleAccountExecutor } from "./account";

const storage = vi.hoisted(() => ({
  objects: new Set<string>(), fail: false, deleted: [] as string[],
  /** Runs inside a provider DELETE: what another request does meanwhile. */
  during: null as null | ((key: string) => void),
}));
vi.mock("./photoStorage", () => ({
  UPLOAD_URL_TTL_SECONDS: 900,
  deleteObject: async (_user: string, key: string) => {
    storage.deleted.push(key);
    storage.during?.(key);
    if (key.endsWith("/throws")) throw new Error(key);
    if (storage.fail) return false;
    storage.objects.delete(key); return true;
  },
}));

type Row = Record<string, unknown>;
function fixture() {
  const photos: Row[] = [];
  const owners: Row[] = [{ id: "owner", deletedAt: null }];
  // 0.6: the account's backup generation (photoBackupConsent).
  const consent: Row[] = [];
  const query = (clause: unknown) => new MySqlDialect().sqlToQuery(clause as never);
  const selected = (table: unknown, clause: unknown) => {
    const { sql, params } = query(clause);
    if (table === users) return owners.filter((row) => row.id === params[0]);
    if (table === photoBackupConsent) return consent.filter((row) => row.userId === params[0]);
    if (params.length === 1) return photos.filter((row) => row.userId === params[0]);
    // 0.6: every intent generation, `store like 'upload:%'`.
    if (sql.includes(" like ")) return photos.filter((row) => String(row.store).startsWith(String(params[0]).replace("%", ""))
      && Number(row.updatedAt) < Number(params.at(-2)) && Number(row.serverUpdatedAt) < Number(params.at(-1)));
    // 0.6: expired deletion markers (stores, contentType, cutoff).
    if (sql.includes("contentType")) return photos.filter((row) => params.slice(0, -2).includes(row.store)
      && row.contentType === params.at(-2) && Number(row.deletedAt) < Number(params.at(-1)));
    if (sql.includes(" in ")) return photos.filter((row) =>
      params.slice(0, -2).includes(row.store) && Number(row.updatedAt) < Number(params.at(-2)) && Number(row.serverUpdatedAt) < Number(params.at(-1)));
    return photos.filter((row) => row.userId === params[0] && row.store === params[1] && row.recordId === params[2]
      && (params.length < 4 || row.objectKey === params[3])
      // Fix round 1: model `deletedAt is null` when the statement says so.
      && (!sql.includes("`photoBlobs`.`deletedAt` is null") || row.deletedAt == null));
  };
  /** 0.6: the retired-generation join, applied in JS as MySQL would. */
  const retired = (clause: unknown) => {
    const olderThan = Number(query(clause).params.at(-1));
    return photos.flatMap((row) => {
      const account = consent.find((value) => value.userId === row.userId);
      const generation = Number(account?.generation ?? 0);
      return account && generation > 0 && ["photoEntries", "carnePhotos"].includes(String(row.store)) && row.deletedAt == null
        && !String(row.objectKey).endsWith(`.g${generation}`) && Number(row.serverUpdatedAt) < olderThan
        ? [{ ...row, generation } as Row] : [];
    });
  };
  const database = {
    transaction: async <T,>(run: (transaction: unknown) => Promise<T>) => run(database),
    select: () => ({ from: (table: unknown) => ({
      innerJoin: () => ({ where: (clause: unknown) => ({ orderBy: () => ({
        limit: async (limit: number) => retired(clause).sort((a, b) => Number(a.serverUpdatedAt) - Number(b.serverUpdatedAt)).slice(0, limit),
      }) }) }),
      where: (clause: unknown) => {
      const limited = (rows: Row[]) => (limit: number) => {
        const result = Promise.resolve(rows.slice(0, limit).map((row) => ({ ...row })));
        return Object.assign(result, { for: () => result });
      };
      const rows = selected(table, clause);
      return Object.assign(Promise.resolve(rows), { limit: limited(rows), orderBy: () => ({
        limit: limited([...rows].sort((a, b) => Number(a.serverUpdatedAt) - Number(b.serverUpdatedAt))),
      }) });
    } }) }),
    insert: (table: unknown) => ({ values: (row: Row) => ({ onDuplicateKeyUpdate: async () => {
      expect(table).toBe(photoBlobs);
      const existing = photos.find((value) => value.userId === row.userId && value.store === row.store && value.recordId === row.recordId);
      if (existing) {
        existing.updatedAt = Math.max(Number(existing.updatedAt), Number(row.updatedAt));
        existing.serverUpdatedAt = Math.max(Number(existing.serverUpdatedAt), Number(row.serverUpdatedAt));
      } else photos.push({ ...row });
    } }) }),
    update: (table: unknown) => ({ set: (fields: Row) => ({ where: async (clause: unknown) => {
      for (const row of selected(table, clause)) Object.assign(row, fields);
    } }) }),
    delete: (table: unknown) => ({ where: async (clause: unknown) => {
      const matches = selected(table, clause);
      for (const row of matches) photos.splice(photos.indexOf(row), 1);
      return [{ affectedRows: matches.length }];
    } }),
  };
  return { database: database as unknown as Database, photos, owners, consent };
}
const NOW = 1_790_000_000_000;
const KEY = "fotos/owner/photoEntries/r1";
const EXPIRES = NOW + 900_000;

beforeEach(() => { vi.restoreAllMocks(); storage.objects.clear(); storage.deleted.length = 0; storage.fail = false; storage.during = null; });

describe("durable signed-upload cleanup obligations", () => {
  it("records an opaque intent before URL delivery and extends it on reissue", async () => {
    const { database, photos } = fixture();
    await rememberUploadIntent(database, "owner", "photoEntries", "r1", KEY, NOW);
    expect(photos).toEqual([expect.objectContaining({ store: "upload:photoEntries", objectKey: KEY, bytes: 0, payload: null, updatedAt: EXPIRES, deletedAt: NOW })]);
    await rememberUploadIntent(database, "owner", "photoEntries", "r1", KEY, NOW + 1000);
    expect(photos).toHaveLength(1);
    expect(photos[0]!.updatedAt).toBe(EXPIRES + 1000);
  });

  it("never lists an intent as a user's photo or download", async () => {
    const { database, photos } = fixture();
    await rememberUploadIntent(database, "owner", "photoEntries", "r1", KEY, NOW);
    expect(await listPhotos({ listSince: async () => photos } as unknown as PhotosBackend, "owner")).toEqual([]);
  });

  it("retains the key before expiry and after cleaning an unconfirmed late PUT", async () => {
    const { database, photos, owners } = fixture();
    await rememberUploadIntent(database, "owner", "photoEntries", "r1", KEY, NOW);
    owners.length = 0;
    expect(await retryUploadIntents(database, uploadRetentionUntil(EXPIRES) - 1)).toBe(0);
    expect(storage.deleted).toEqual([]);
    storage.objects.add(KEY);
    const firstCleanup = uploadRetentionUntil(EXPIRES) + 1;
    expect(await retryUploadIntents(database, firstCleanup)).toBe(1);
    expect(storage.objects.has(KEY)).toBe(false);
    expect(photos).toHaveLength(1);
    expect(photos[0]!.payload).toBeNull();
    // A connection that began before URL expiry can finish much later than
    // the first successful DELETE. Its cleanup pointer must still exist.
    storage.objects.add(KEY);
    expect(await retryUploadIntents(database, firstCleanup + 24 * 60 * 60_000)).toBe(1);
    expect(storage.objects.has(KEY)).toBe(false);
    expect(photos).toHaveLength(1);
  });

  it("account erasure keeps the payload-free key even well after initial expiry", async () => {
    const { database, photos } = fixture();
    vi.spyOn(Date, "now").mockReturnValue(NOW + 24 * 60 * 60_000);
    await rememberUploadIntent(database, "owner", "photoEntries", "r1", KEY, NOW);
    storage.objects.add(KEY);
    await drizzleAccountExecutor(database).deletePhotoBlobs("owner");
    expect(storage.objects.has(KEY)).toBe(false);
    expect(photos).toHaveLength(1);
    expect(photos[0]!.objectKey).toBe(KEY);
  });

  it("keeps the obligation through provider failure and bounds repeated retries", async () => {
    const { database, photos } = fixture();
    await rememberUploadIntent(database, "owner", "photoEntries", "r1", KEY, NOW);
    storage.objects.add(KEY); storage.fail = true;
    const firstCleanup = uploadRetentionUntil(EXPIRES) + 1;
    await expect(retryUploadIntents(database, firstCleanup)).rejects.toThrow("upload-intents");
    expect(photos).toHaveLength(1);
    storage.fail = false;
    expect(await retryUploadIntents(database, firstCleanup + 1)).toBe(0);
    expect(storage.deleted).toHaveLength(1);
    expect(await retryUploadIntents(database, firstCleanup + UPLOAD_CLEANUP_RETRY_MS + 1)).toBe(1);
    expect(storage.objects.size).toBe(0);
  });

  it("keeps a confirmed live photo's capability pointer for later erasure and replay", async () => {
    const { database, photos, owners } = fixture();
    await rememberUploadIntent(database, "owner", "photoEntries", "r1", KEY, NOW);
    photos.push({ userId: "owner", store: "photoEntries", recordId: "r1", objectKey: KEY, payload: { synthetic: true }, deletedAt: null });
    storage.objects.add(KEY);
    const firstCheck = uploadRetentionUntil(EXPIRES) + 1;
    expect(await retryUploadIntents(database, firstCheck)).toBe(0);
    expect(storage.deleted).toEqual([]);
    expect(photos.some((row) => row.store === uploadIntentStore("photoEntries"))).toBe(true);
    await drizzleAccountExecutor(database).deletePhotoBlobs("owner");
    owners.length = 0;
    expect(photos).toHaveLength(1);
    expect(photos[0]!.payload).toBeNull();
    storage.objects.add(KEY); // Old capability replay completes after erasure.
    expect(await retryUploadIntents(database, firstCheck + UPLOAD_CLEANUP_RETRY_MS + 1)).toBe(1);
    expect(storage.objects.has(KEY)).toBe(false);
  });

  it("rotates live and failing keys so later obligations are not starved", async () => {
    const { database } = fixture();
    for (let index = 1; index <= 3; index++) {
      await rememberUploadIntent(database, "owner", "photoEntries", `r${index}`, `fotos/owner/photoEntries/r${index}`, NOW);
    }
    const at = uploadRetentionUntil(EXPIRES) + 1;
    storage.fail = true;
    await expect(retryUploadIntents(database, at, 1)).rejects.toThrow("upload-intents");
    await expect(retryUploadIntents(database, at + 1, 1)).rejects.toThrow("upload-intents");
    storage.fail = false;
    await retryUploadIntents(database, at + 2, 1);
    expect(storage.deleted).toEqual(["fotos/owner/photoEntries/r1", "fotos/owner/photoEntries/r2", "fotos/owner/photoEntries/r3"]);
  });
});

describe("0.6 — one cleanup obligation per backup generation", () => {
  const KEY1 = "fotos/owner/photoEntries/r1.g1";

  it("keeps generation 0 on the pre-0.6 store name and gives later generations their own", () => {
    expect(uploadIntentStore("photoEntries")).toBe("upload:photoEntries");
    expect(uploadIntentStore("carnePhotos", 12)).toBe("upload:carnePhotos:g12");
    expect(uploadIntentStore("carnePhotos", 2_147_483_647).length).toBeLessThanOrEqual(32);
    expect(intentPhotoStore("upload:photoEntries:g3")).toBe("photoEntries");
    expect(isUploadIntentStore("photoEntries")).toBe(false);
    expect(isUploadIntentStore("upload:otherStore")).toBe(false);
  });

  it("a re-sign in a newer generation does not overwrite the older generation's pointer", async () => {
    const { database, photos } = fixture();
    await rememberUploadIntent(database, "owner", "photoEntries", "r1", KEY, NOW);
    await rememberUploadIntent(database, "owner", "photoEntries", "r1", KEY1, NOW + 1, 1);
    expect(photos.map((row) => [row.store, row.objectKey])).toEqual([
      ["upload:photoEntries", KEY], ["upload:photoEntries:g1", KEY1],
    ]);
  });

  it("cleans a late PUT of a switched-off generation even while the record is live in the new one", async () => {
    const { database, photos, consent } = fixture();
    consent.push({ userId: "owner", enabled: true, generation: 1 });
    await rememberUploadIntent(database, "owner", "photoEntries", "r1", KEY, NOW);
    await rememberUploadIntent(database, "owner", "photoEntries", "r1", KEY1, NOW, 1);
    photos.push({ userId: "owner", store: "photoEntries", recordId: "r1", objectKey: KEY1, payload: null, deletedAt: null, serverUpdatedAt: NOW });
    storage.objects.add(KEY); storage.objects.add(KEY1);
    expect(await retryUploadIntents(database, uploadRetentionUntil(EXPIRES) + 1)).toBe(1);
    expect(storage.objects.has(KEY)).toBe(false);
    expect(storage.objects.has(KEY1)).toBe(true); // the live copy of the current generation stays
  });
});

describe("0.6 — finishing a switch-off whose storage deletion failed", () => {
  const live = (objectKey: string, recordId = "r1") => ({
    userId: "owner", store: "photoEntries", recordId, objectKey, payload: null, deletedAt: null, serverUpdatedAt: NOW,
  });

  it("deletes the object of an older generation, then its row", async () => {
    const { database, photos, consent } = fixture();
    consent.push({ userId: "owner", enabled: false, generation: 1 });
    photos.push(live(KEY));
    storage.objects.add(KEY);
    expect(await retryRetiredGenerations(database, NOW + RETIRED_GENERATION_GRACE_MS + 1)).toBe(1);
    expect(storage.objects.has(KEY)).toBe(false);
    expect(photos).toEqual([]);
  });

  it("keeps the row when storage fails, and never touches the current generation (opposite failure)", async () => {
    const { database, photos, consent } = fixture();
    consent.push({ userId: "owner", enabled: true, generation: 1 });
    photos.push(live(KEY), live("fotos/owner/photoEntries/r2.g1", "r2"));
    storage.fail = true;
    // Merge with PR 191: a failed storage delete is reported, not hidden.
    await expect(retryRetiredGenerations(database, NOW + RETIRED_GENERATION_GRACE_MS + 1)).rejects.toThrow(/^retired-generations$/);
    expect(photos).toHaveLength(2);
    expect(storage.deleted).toEqual([KEY]);
  });

  it("never removes a tombstone or marker, whatever generation its key names", async () => {
    const { database, photos, consent } = fixture();
    consent.push({ userId: "owner", enabled: true, generation: 1 });
    photos.push({ ...live(KEY), deletedAt: NOW });
    expect(await retryRetiredGenerations(database, NOW + RETIRED_GENERATION_GRACE_MS + 1)).toBe(0);
    expect(photos).toHaveLength(1);
  });

  it("fix round 1, finding 4: a deletion tombstone written while the object is being deleted is never removed", async () => {
    const { database, photos, consent } = fixture();
    consent.push({ userId: "owner", enabled: true, generation: 1 });
    photos.push(live(KEY));
    storage.objects.add(KEY);
    // She deletes the photo (under the account lock) while maintenance, which
    // runs outside it, is deleting the retired object: same row, same key.
    storage.during = () => { photos[0]!.deletedAt = NOW + 5; };
    expect(await retryRetiredGenerations(database, NOW + RETIRED_GENERATION_GRACE_MS + 1)).toBe(0);
    expect(photos).toEqual([expect.objectContaining({ objectKey: KEY, deletedAt: NOW + 5 })]);
  });

  it("does nothing for an account that never switched off", async () => {
    const { database, photos, consent } = fixture();
    consent.push({ userId: "owner", enabled: true, generation: 0 });
    photos.push(live(KEY));
    expect(await retryRetiredGenerations(database, NOW + RETIRED_GENERATION_GRACE_MS + 1)).toBe(0);
    expect(photos).toHaveLength(1);
  });
});

describe("0.6 — deletion markers expire; their cleanup pointers do not", () => {
  it("removes a marker after 30 days and keeps the upload intent for the same record", async () => {
    const { database, photos } = fixture();
    await rememberUploadIntent(database, "owner", "photoEntries", "r1", KEY, NOW);
    photos.push({ userId: "owner", store: "photoEntries", recordId: "r1", objectKey: KEY, contentType: DELETION_MARKER_CONTENT_TYPE, payload: null, deletedAt: NOW, serverUpdatedAt: NOW });
    photos.push({ userId: "owner", store: "carnePhotos", recordId: "t1", objectKey: "k", contentType: "image/jpeg", payload: null, deletedAt: NOW, serverUpdatedAt: NOW });
    expect(await expireDeletionMarkers(database, NOW + DELETION_MARKER_TTL_MS - 1)).toBe(0);
    expect(await expireDeletionMarkers(database, NOW + DELETION_MARKER_TTL_MS + 1)).toBe(1);
    expect(photos.map((row) => row.store).sort()).toEqual(["carnePhotos", "upload:photoEntries"]);
  });
});

it("rotates a throwing intent and cleans the next one without leaking the key", async () => {
  const { database, photos } = fixture();
  await rememberUploadIntent(database, "owner", "photoEntries", "throws", KEY + "/throws", NOW);
  await rememberUploadIntent(database, "owner", "photoEntries", "r1", KEY, NOW);
  const at = uploadRetentionUntil(EXPIRES) + 1;
  await expect(retryUploadIntents(database, at)).rejects.toThrow(/^upload-intents$/);
  expect(storage.deleted).toEqual([KEY + "/throws", KEY]);
  expect(photos.map(row => row.serverUpdatedAt)).toEqual([at, at]);
});

it("isolates thrown and false storage results during scheduled account cleanup", async () => {
  const { database, photos } = fixture();
  for (const recordId of ["throws", "r1"]) {
    photos.push({ userId: "owner", store: "photoEntries", recordId, objectKey: KEY + "/" + recordId });
  }
  const progress = { deadline: Infinity, failed: false };
  storage.fail = true;
  await drizzleAccountExecutor(database, progress).deletePhotoBlobs("owner");
  expect(progress.failed).toBe(true);
  expect(storage.deleted).toEqual([KEY + "/throws", KEY + "/r1"]);
  expect(photos).toHaveLength(2);
});
