import { beforeEach, describe, expect, it, vi } from "vitest";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import type { Database } from "./db";
import { photoBlobs, verificationTokens } from "./schema";
import { runMaintenance } from "./maintenance";

const storage = vi.hoisted(() => ({
  deleted: [] as string[],
  delay: vi.fn(async () => {}),
  failures: new Set<string>(),
  throws: new Set<string>(),
  accounts: vi.fn(async () => 0),
  intents: vi.fn(async () => 0),
  retired: vi.fn(async () => 0),
  markers: vi.fn(async () => 0),
  errorStats: vi.fn(async () => 0),
}));
vi.mock("./account", () => ({ finishMaintenanceDeletions: storage.accounts }));
// 1.8: the error-count prune is tested in errorStats.test.ts.
vi.mock("./errorStats", () => ({ pruneErrorStats: storage.errorStats }));
// 4.5: retention rules are tested in accountActivity.test.ts; here only that
// the step runs isolated, last, with the deadline and the deps it was given.
const retention = vi.hoisted(() => ({ run: vi.fn(async () => 0) }));
vi.mock("./accountActivity", () => ({
  runRetention: retention.run,
  drizzleRetentionStore: () => ({ store: true }),
}));
vi.mock("./email", () => ({ isEmailConfigured: () => false, sendInactiveAccountWarningEmail: vi.fn() }));
vi.mock("./flags", () => ({ getFlag: vi.fn(async () => false), invalidateFlagCache: vi.fn() }));
// Keep the other independent queue still; its retained rows must never consume
// the ordinary orphan batch, even if it has more work than one tick can finish.
vi.mock("./photoUploadIntents", () => ({
  retryUploadIntents: storage.intents,
  // 0.6: the retired-generation queue and marker expiry are tested in
  // photoUploadIntents.test.ts; still here, like the intent queue.
  retryRetiredGenerations: storage.retired,
  expireDeletionMarkers: storage.markers,
  isUploadIntentStore: (store: string) => store.startsWith("upload:"),
}));
vi.mock("./photoStorage", () => ({
  deleteObject: async (_userId: string, key: string) => {
    storage.deleted.push(key);
    await storage.delay();
    if (storage.throws.has(key)) throw new Error(key);
    return !storage.failures.has(key);
  },
}));

interface Photo {
  userId: string;
  store: string;
  recordId: string;
  objectKey: string;
  serverUpdatedAt: number;
}
const NOW = 1_790_000_000_000;
function fixture(ordinaryCount = 1) {
  const rows: Photo[] = [
    ...Array.from({ length: 125 }, (_, index) => ({
      userId: "erased-owner", store: "upload:photoEntries", recordId: String(index),
      objectKey: `fotos/erased-owner/photoEntries/intent-${index}`, serverUpdatedAt: 1,
    })),
    ...Array.from({ length: ordinaryCount }, (_, index) => ({
      userId: "erased-owner", store: index % 2 ? "carnePhotos" : "photoEntries", recordId: `orphan-${index}`,
      objectKey: `fotos/erased-owner/photoEntries/orphan-${index}`, serverUpdatedAt: 1,
    })),
  ];
  const query = (clause: unknown) => new MySqlDialect().sqlToQuery(clause as never);
  const database = {
    select: () => ({ from: (table: unknown) => ({
      leftJoin: () => ({ where: (clause: unknown) => ({
        orderBy: () => ({ limit: async (limit: number) => {
          expect(table).toBe(photoBlobs);
          const { sql, params } = query(clause);
          // Apply the actual emitted WHERE before slicing, as MySQL does.
          // Without its store predicate the retained keys occupy all 20 slots.
          const allowedStores = sql.includes(" in ") ? params.slice(0, -1) : null;
          const olderThan = Number(params.at(-1));
          return rows.filter((row) => row.serverUpdatedAt < olderThan &&
            (!allowedStores || allowedStores.includes(row.store))).slice(0, limit);
        } }),
      }) }),
    }) }),
    update: () => ({ set: ({serverUpdatedAt}: {serverUpdatedAt: number}) => ({ where: async (clause: unknown) => {
      const { params } = query(clause);
      const row = rows.find(item => item.recordId === params[2]);
      if (row) row.serverUpdatedAt = serverUpdatedAt;
    } }) }),
    delete: (table: unknown) => ({ where: async (clause: unknown) => {
      if (table === verificationTokens) return [{ affectedRows: 0 }];
      expect(table).toBe(photoBlobs);
      const { params } = query(clause);
      const at = rows.findIndex((row) => row.userId === params[0] && row.store === params[1] && row.recordId === params[2]);
      if (at < 0) return [{ affectedRows: 0 }];
      rows.splice(at, 1);
      return [{ affectedRows: 1 }];
    } }),
  };
  return { database: database as unknown as Database, rows };
}

beforeEach(() => { storage.deleted.length = 0; storage.failures.clear(); storage.throws.clear(); });

describe("ordinary orphan-photo maintenance", () => {
  it("reaches an ordinary orphan behind more than 20 retained upload intents", async () => {
    const { database, rows } = fixture();
    expect((await runMaintenance(database, NOW)).orphanPhotosDeleted).toEqual({ ok: true, count: 1 });
    expect(storage.deleted).toEqual(["fotos/erased-owner/photoEntries/orphan-0"]);
    expect(rows).toHaveLength(125);
    expect(rows.every((row) => row.store.startsWith("upload:"))).toBe(true);
  });

  it("keeps a failed object retry and reaches the next orphan", async () => {
    const { database, rows } = fixture(2);
    storage.failures.add("fotos/erased-owner/photoEntries/orphan-0");
    expect((await runMaintenance(database, NOW)).orphanPhotosDeleted).toEqual({ ok: false, step: "orphanPhotosDeleted" });
    expect(rows.filter((row) => !row.store.startsWith("upload:"))).toHaveLength(1);
    storage.failures.clear();
    expect((await runMaintenance(database, NOW + 1)).orphanPhotosDeleted).toEqual({ ok: true, count: 0 });
    expect((await runMaintenance(database, NOW + 1_200_001)).orphanPhotosDeleted).toEqual({ ok: true, count: 1 });
    expect(rows).toHaveLength(125);
  });

  it("keeps the ordinary batch bounded without consuming retained obligations", async () => {
    const { database, rows } = fixture(25);
    expect((await runMaintenance(database, NOW)).orphanPhotosDeleted).toEqual({ ok: true, count: 20 });
    expect(rows.filter((row) => !row.store.startsWith("upload:"))).toHaveLength(5);
    expect(rows.filter((row) => row.store.startsWith("upload:"))).toHaveLength(125);
  });
});

describe("independent, redacted maintenance results", () => {
  for (const step of ["deletionsCompleted", "expiredTokens", "errorStatsPruned", "inactiveAccounts", "uploadIntents", "orphanPhotosDeleted", "retiredGenerations"] as const) {
    it("isolates a failure of " + step, async () => {
      const { database } = fixture(2);
      const error = new Error("private details");
      if (step === "errorStatsPruned") storage.errorStats.mockRejectedValueOnce(error);
      if (step === "inactiveAccounts") retention.run.mockRejectedValueOnce(error);
      if (step === "deletionsCompleted") storage.accounts.mockRejectedValueOnce(error);
      if (step === "uploadIntents") storage.intents.mockRejectedValueOnce(error);
      if (step === "retiredGenerations") storage.retired.mockRejectedValueOnce(error);
      if (step === "expiredTokens") vi.spyOn(database, "delete").mockImplementationOnce(() => { throw error; });
      if (step === "orphanPhotosDeleted") storage.throws.add("fotos/erased-owner/photoEntries/orphan-0");
      const result = await runMaintenance(database, NOW);
      expect(result).toEqual({
        deletionsCompleted: { ok: true, count: 0 },
        expiredTokens: { ok: true, count: 0 },
        errorStatsPruned: { ok: true, count: 0 },
        inactiveAccounts: { ok: true, count: 0 },
        uploadIntents: { ok: true, count: 0 },
        orphanPhotosDeleted: { ok: true, count: 2 },
        retiredGenerations: { ok: true, count: 0 },
        [step]: { ok: false, step },
      });
      // 0.6: deletion markers expire on every run, even when the retired
      // queue fails (merge with PR 191).
      expect(storage.markers).toHaveBeenCalledWith(database, NOW);
      expect(storage.deleted.at(-1)).toContain("orphan-1");
      expect(storage.accounts).toHaveBeenCalledWith(database, new Date(NOW - 600_000), expect.any(Number));
      expect(storage.errorStats).toHaveBeenCalledWith(database, NOW);
    });
  }

  it("0.6 merge: a retired-generation call that settles after the cutoff starts no marker DELETE", async () => {
    let settle: (() => void) | undefined;
    storage.retired.mockImplementationOnce(() => new Promise<number>((resolve) => { settle = () => resolve(0); }));
    storage.markers.mockClear();
    const database = fixture(0).database;
    // The step rotation puts retiredGenerations right after the token sweep.
    const at = 3 * 15 * 60_000;
    const result = await runMaintenance(database, at, performance.now() + 1_000);
    expect(result.retiredGenerations).toEqual({ ok: false, step: "retiredGenerations" });
    // The step started (so the check below is not vacuous), then timed out.
    expect(settle).toBeDefined();
    settle!();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(storage.markers).not.toHaveBeenCalled();
  });

  it("returns within the budget even on a stuck query", async () => {
    storage.accounts.mockImplementationOnce(() => new Promise<number>(() => {}));
    const database = fixture(0).database;
    const result = await runMaintenance(database, NOW, performance.now() + 250);
    expect(result.deletionsCompleted).toEqual({ ok: false, step: "deletionsCompleted" });
    expect(result.expiredTokens.ok).toBe(true);
  });

  it("counts one ordinary row once across two simultaneous sweeps", async () => {
    const { database } = fixture();
    const results = await Promise.all([runMaintenance(database, NOW), runMaintenance(database, NOW)]);
    expect(results.map(r => r.orphanPhotosDeleted)).toEqual(expect.arrayContaining([
      { ok: true, count: 1 }, { ok: true, count: 0 },
    ]));
  });
});

describe("4.5 inactive-account retention step", () => {
  it("runs last, with the shared deadline and the deps it was given", async () => {
    retention.run.mockClear();
    const order: string[] = [];
    storage.accounts.mockImplementationOnce(async () => { order.push("deletions"); return 0; });
    retention.run.mockImplementationOnce(async () => { order.push("retention"); return 3; });
    const deps = { enabled: async () => false, sendWarning: async () => {}, canSend: () => false, appUrl: () => null };
    const deadline = performance.now() + 25_000;
    const result = await runMaintenance(fixture(0).database, NOW, deadline, deps);
    expect(result.inactiveAccounts).toEqual({ ok: true, count: 3 });
    expect(order).toEqual(["deletions", "retention"]);
    expect(retention.run).toHaveBeenCalledWith({ store: true }, NOW, deadline, deps);
  });

  it("by default reads the real flag fresh, which is off: the step reports zero", async () => {
    retention.run.mockClear();
    const { RETENTION_DEPS } = await import("./maintenance");
    expect(await RETENTION_DEPS.enabled()).toBe(false);
    const flags = await import("./flags");
    expect(flags.invalidateFlagCache).toHaveBeenCalled();
    expect(flags.getFlag).toHaveBeenCalledWith("inactive_account_retention");
  });
});

it("does not start orphan SQL or another object delete after the timed-out call settles", async () => {
  vi.useFakeTimers();
  try {
    const { database, rows } = fixture(2);
    let finish!: () => void;
    storage.delay.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const work = runMaintenance(database, NOW, performance.now() + 25_000);
    await vi.advanceTimersByTimeAsync(25_001);
    expect((await work).orphanPhotosDeleted).toEqual({ ok: false, step: "orphanPhotosDeleted" });
    expect(storage.deleted).toHaveLength(1);
    finish();
    await vi.advanceTimersByTimeAsync(1);
    expect(storage.deleted).toHaveLength(1);
    expect(rows.filter(row => !row.store.startsWith("upload:"))).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});
