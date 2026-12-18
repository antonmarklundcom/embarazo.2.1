import "../../test/db/setup";
import { expect, it } from "vitest";
import { db, softDelete, type ConflictRow } from "../db";
import { RESTORE_WINDOW_DAYS as SUPPORT_DAYS } from "../server/support";
import { RESTORE_WINDOW_DAYS, RESTORE_WINDOW_MS, mergeIncoming } from "./merge";
import { pruneRecoveryData } from "./pruning";

it("uses the same inclusive recovery window as support", () => {
  expect(RESTORE_WINDOW_DAYS).toBe(SUPPORT_DAYS);
  const local = { uid: "w", updatedAt: 10, deletedAt: 10, kg: 60, date: 3 };
  const restore = {
    store: "weightEntries", recordId: "w", updatedAt: 10 + RESTORE_WINDOW_MS, deletedAt: null, payload: null,
  } as const;
  expect(mergeIncoming(restore.store, restore, local).row?.kg).toBe(60);
  expect(mergeIncoming(restore.store, { ...restore, updatedAt: restore.updatedAt + 1 }, local).apply).toBe(false);
});

it("prunes only expired bodies once per day without moving clocks or losing pending deletes", async () => {
  const now = Date.now();
  const cutoff = now - RESTORE_WINDOW_MS;
  const instance = db();
  const id = await instance.journalEntries.add({ week: 1, symptoms: [], createdAt: 1, note: "local" });
  await softDelete("journalEntries", id, cutoff - 1);
  const local = await instance.journalEntries.get(id);
  const clean = { uid: "clean", date: 2, kg: 60, updatedAt: 100, deletedAt: cutoff - 1, dirty: 0 };
  const weight = await instance.weightEntries.add({ ...clean });
  const boundary = await instance.weightEntries.add({ ...clean, uid: "boundary", deletedAt: cutoff });
  const live = await instance.weightEntries.add({ ...clean, uid: "live", deletedAt: null });
  const check = await instance.checklistState.add({
    key: "natural", done: true, updatedAt: 101, deletedAt: cutoff - 1, dirty: 0,
  });
  const resolved: ConflictRow = {
    store: "journalEntries", recordId: "j", localUpdatedAt: 10, remoteUpdatedAt: 11,
    detectedAt: cutoff - 1, resolved: 1, localPayload: { note: "kept" },
  };
  await instance.conflicts.bulkAdd([resolved, { ...resolved, resolved: 0 }, { ...resolved, detectedAt: cutoff }]);
  await instance.syncState.put({ key: "default", accountId: "synthetic", lastPulledAt: 42 });
  await pruneRecoveryData(now);
  expect(await instance.journalEntries.get(id)).toEqual({
    id, uid: local!.uid, updatedAt: local!.updatedAt, deletedAt: cutoff - 1, dirty: 1,
  });
  expect(await instance.weightEntries.get(weight)).toEqual({
    id: weight, uid: "clean", updatedAt: 100, deletedAt: cutoff - 1, dirty: 0,
  });
  expect(await instance.checklistState.get(check)).toEqual({
    id: check, uid: "key:natural", key: "natural", updatedAt: 101, deletedAt: cutoff - 1, dirty: 0,
  });
  expect((await instance.conflicts.toArray()).map((row) => row.localPayload))
    .toEqual([null, resolved.localPayload, resolved.localPayload]);
  expect(await instance.syncState.get("default")).toMatchObject({ accountId: "synthetic", lastPulledAt: 42 });
  await pruneRecoveryData(now + 86_400_000 - 1);
  expect((await instance.weightEntries.get(boundary))?.kg).toBe(60);
  await pruneRecoveryData(now + 86_400_000);
  expect(await instance.weightEntries.get(boundary)).not.toHaveProperty("kg");
  expect((await instance.weightEntries.get(live))?.kg).toBe(60);
  expect((await instance.conflicts.toArray()).map((row) => row.localPayload))
    .toEqual([null, resolved.localPayload, null]);
});
