import { beforeAll, describe, expect, it, vi } from "vitest";
import { mysqlEnabled, sql } from "./setup";

// Wave 0 item 0.6 — "off means off" for photo backup on a REAL MySQL/MariaDB.
// NOT RUN by the worker that wrote it: `npm run test:mysql` applies every
// migration (0018 included) and empties the tables of a local throwaway
// database, so the manager runs it only after the owner's yes.
//
// What a Map cannot prove: that the user-row lock really orders a switch-off
// against a confirm, that the upsert never revives a tombstone in SQL, and
// that the retired-generation query's LIKE does what the code assumes.

vi.mock("@/lib/server/photoStorage", () => ({
  UPLOAD_URL_TTL_SECONDS: 900,
  deleteObject: async () => true,
}));

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
const pause = () => new Promise<void>((done) => setTimeout(done, 100));

describe.skipIf(!mysqlEnabled)("photo backup consent on a disposable database", () => {
  let barrier: typeof import("@/lib/server/accountWrite");
  let db: typeof import("@/lib/server/db");
  let photos: typeof import("@/lib/server/photos");
  let backendModule: typeof import("@/lib/server/photosBackend");
  let intents: typeof import("@/lib/server/photoUploadIntents");

  beforeAll(async () => {
    barrier = await import("@/lib/server/accountWrite");
    db = await import("@/lib/server/db");
    photos = await import("@/lib/server/photos");
    backendModule = await import("@/lib/server/photosBackend");
    intents = await import("@/lib/server/photoUploadIntents");
  });

  async function seed(id: string) {
    const connection = await sql();
    try {
      await connection.query("INSERT INTO users (id, email) VALUES (?, ?)", [id, `${id}@example.test`]);
    } finally { await connection.end(); }
  }
  async function consentRow(id: string) {
    const connection = await sql();
    try {
      const [rows] = await connection.query("SELECT enabled, generation FROM photoBackupConsent WHERE userId = ?", [id]);
      return (rows as { enabled: number; generation: number }[])[0];
    } finally { await connection.end(); }
  }
  async function photoRow(id: string, recordId: string) {
    const connection = await sql();
    try {
      const [rows] = await connection.query("SELECT objectKey, deletedAt FROM photoBlobs WHERE userId = ? AND store = 'photoEntries' AND recordId = ?", [id, recordId]);
      return (rows as { objectKey: string; deletedAt: number | null }[])[0];
    } finally { await connection.end(); }
  }
  const input = (userId: string, recordId: string, generation: number) => ({
    store: "photoEntries" as const, recordId, objectKey: `fotos/${userId}/photoEntries/${recordId}${generation ? `.g${generation}` : ""}`,
    contentType: "image/jpeg", bytes: 3, payload: { week: 20 }, updatedAt: 1,
  });

  /** The confirm path's decision, as the route takes it, paused inside the lock. */
  function confirmUnderLock(userId: string, recordId: string, generation: number, hold?: Promise<void>, entered?: () => void) {
    return barrier.withAccountWrite(db.db(), userId, async (transaction) => {
      const backend = backendModule.drizzlePhotosBackend(transaction);
      const consent = await photos.ensurePhotoConsent(backend, userId, Date.now());
      entered?.();
      await hold;
      if (!photos.uploadAllowed(consent, generation)) return "refused";
      await photos.recordPhoto(backend, userId, input(userId, recordId, generation), Date.now());
      return "recorded";
    });
  }
  function switchOff(userId: string, generation: number) {
    return barrier.withAccountWrite(db.db(), userId, async (transaction) =>
      photos.switchPhotoBackupOff(backendModule.drizzlePhotosBackend(transaction), userId, generation, Date.now()));
  }
  function switchOn(userId: string) {
    // Fix round 1: the switch-on names the generation it saw.
    return barrier.withAccountWrite(db.db(), userId, async (transaction) => {
      const backend = backendModule.drizzlePhotosBackend(transaction);
      const seen = (await photos.readPhotoConsent(backend, userId))?.generation ?? 0;
      return (await photos.switchPhotoBackupOn(backend, userId, seen, Date.now())).consent;
    });
  }

  it("a switch-off waits for a confirm that holds the lock, then ends its generation", async () => {
    await seed("race-a");
    await switchOn("race-a");
    const entered = latch(); const finish = latch();
    const confirm = confirmUnderLock("race-a", "r1", 0, finish.promise, entered.resolve);
    await entered.promise;
    let switched = false;
    const off = switchOff("race-a", 0).then((result) => { switched = true; return result; });
    await pause();
    expect(switched).toBe(false);
    finish.resolve();
    expect(await confirm).toBe("recorded");
    expect(await off).toEqual({ consent: { enabled: false, generation: 1 }, cutoff: 0 });
    expect(await consentRow("race-a")).toMatchObject({ enabled: 0, generation: 1 });
    // The recorded copy is generation 0's, so the switch-off's cleanup owns it.
    expect(photos.isRetiredKey((await photoRow("race-a", "r1"))!.objectKey, { enabled: false, generation: 1 })).toBe(true);
  });

  it("a confirm that waited behind a switch-off is refused and indexes nothing", async () => {
    await seed("race-b");
    await switchOn("race-b");
    const entered = latch(); const finish = latch();
    const off = barrier.withAccountWrite(db.db(), "race-b", async (transaction) => {
      const result = await photos.switchPhotoBackupOff(backendModule.drizzlePhotosBackend(transaction), "race-b", 0, Date.now());
      entered.resolve();
      await finish.promise;
      return result;
    });
    await entered.promise;
    const confirm = confirmUnderLock("race-b", "r1", 0);
    await pause();
    finish.resolve();
    await off;
    expect(await confirm).toBe("refused");
    expect(await photoRow("race-b", "r1")).toBeUndefined();
  });

  it("the account default: ON at generation 0 with a live photo, written once", async () => {
    await seed("legacy");
    await photos.recordPhoto(backendModule.drizzlePhotosBackend(db.db()), "legacy", input("legacy", "old", 0), 1);
    const consent = await barrier.withAccountWrite(db.db(), "legacy", async (transaction) =>
      photos.ensurePhotoConsent(backendModule.drizzlePhotosBackend(transaction), "legacy", 1));
    expect(consent).toEqual({ enabled: true, generation: 0 });
    expect(await consentRow("legacy")).toMatchObject({ enabled: 1, generation: 0 });
  });

  it("the upsert never revives a tombstone, even with a newer client time", async () => {
    await seed("tomb");
    const backend = backendModule.drizzlePhotosBackend(db.db());
    await photos.recordPhoto(backend, "tomb", input("tomb", "r1", 0), 1);
    await photos.markPhotoDeleted(backend, "tomb", "photoEntries", "r1", 10);
    await photos.recordPhoto(backend, "tomb", { ...input("tomb", "r1", 0), updatedAt: 10_000 }, 20);
    expect(await photoRow("tomb", "r1")).toMatchObject({ deletedAt: 10 });
  });

  it("the retired-generation retry removes only older generations' rows", async () => {
    await seed("gen");
    const backend = backendModule.drizzlePhotosBackend(db.db());
    await photos.recordPhoto(backend, "gen", input("gen", "old", 0), 1);
    await photos.recordPhoto(backend, "gen", input("gen", "new", 1), 1);
    await backend.writeConsent("gen", { enabled: true, generation: 1, updatedAt: 1 });
    expect(await intents.retryRetiredGenerations(db.db(), Date.now())).toBe(1);
    expect(await photoRow("gen", "old")).toBeUndefined();
    expect(await photoRow("gen", "new")).toBeDefined();
  });
});
