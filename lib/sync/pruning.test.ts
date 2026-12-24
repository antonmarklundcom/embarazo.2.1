import "../../test/db/setup";
import { expect, it, vi } from "vitest";
import { db, softDelete, type ConflictRow } from "../db";
import { RESTORE_WINDOW_DAYS as SUPPORT_DAYS } from "../server/support";
import { RESTORE_WINDOW_DAYS, RESTORE_WINDOW_MS, mergeIncoming } from "./merge";
import { pruneRecoveryData } from "./pruning";

const day = 86_400_000;

it("a stalled cursor still runs local conflict cleanup daily", async () => {
  const wall = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(wall);
  try {
    await db().syncState.put({ key: "default", accountId: "synthetic", lastPulledAt: wall - day });
    await pruneRecoveryData();
    const id = await db().journalEntries.add({ uid: "j", week: 1, symptoms: [], note: "new", createdAt: 1 });
    const conflict = await db().conflicts.add({
      recordId: "j", store: "journalEntries", detectedAt: wall, localUpdatedAt: wall - 2,
      remoteUpdatedAt: wall - 1, localPayload: { note: "old" }, resolved: 0,
    });
    await softDelete("journalEntries", id);
    clock.mockReturnValue(wall + day - 1);
    await pruneRecoveryData();
    expect((await db().conflicts.get(conflict))?.resolved).toBe(0);
    clock.mockReturnValue(wall + day);
    await pruneRecoveryData();
    expect(await db().conflicts.get(conflict)).toMatchObject({ resolved: 1, localPayload: null });
    expect(await db().journalEntries.get(id)).not.toHaveProperty("note");
  } finally {
    clock.mockRestore();
  }
});

it("a sweep on an empty phone (just wiped) writes no sync state", async () => {
  await pruneRecoveryData();
  expect(await db().syncState.count()).toBe(0);
});

it("a sweep on a never-linked phone with records still keeps its daily schedule (opposite failure)", async () => {
  const id = await db().weightEntries.add({ date: 1, kg: 60 });
  await softDelete("weightEntries", id);
  await pruneRecoveryData();
  const state = await db().syncState.get("default") as { lastRecoveryPruneAt?: number; accountId?: string } | undefined;
  expect(state?.lastRecoveryPruneAt).toBeGreaterThan(0);
  expect(state?.accountId).toBeUndefined();
});

it("offline cleanup has a 60-day bound", async () => {
  const wall = Date.now();
  await db().syncState.put({ key: "default", accountId: "synthetic", lastPulledAt: wall - 100 * day });
  const id = await db().weightEntries.add({ date: 1, kg: 60 });
  await softDelete("weightEntries", id, wall - 60 * day - 1);
  const boundary = await db().weightEntries.add({ date: 2, kg: 61, deletedAt: wall - 60 * day });
  const clock = vi.spyOn(Date, "now").mockReturnValue(wall);
  try {
    await pruneRecoveryData();
    expect(await db().weightEntries.get(id)).not.toHaveProperty("kg");
    expect((await db().weightEntries.get(boundary))?.kg).toBe(61);
  } finally {
    clock.mockRestore();
  }
});

it("a clock 30 days fast preserves the full restore window", async () => {
  const server = Date.now();
  await db().syncState.put({ key: "default", accountId: "synthetic", lastPulledAt: server - 90 * day });
  const id = await db().weightEntries.add({ date: 1, kg: 60, deletedAt: server - 30 * day });
  const clock = vi.spyOn(Date, "now").mockReturnValue(server + 30 * day);
  try {
    await pruneRecoveryData();
    expect((await db().weightEntries.get(id))?.kg).toBe(60);
    clock.mockReturnValue(server + 31 * day);
    await pruneRecoveryData();
    expect(await db().weightEntries.get(id)).not.toHaveProperty("kg");
  } finally {
    clock.mockRestore();
  }
});

it("a slower server reply cannot rewind the daily sweep stamp", async () => {
  const wall = Date.now();
  const server = wall - 7 * day;
  await db().syncState.put({ key: "default", accountId: "synthetic", lastPulledAt: server });
  const clock = vi.spyOn(Date, "now").mockReturnValue(wall);
  try {
    await pruneRecoveryData();
    await pruneRecoveryData(server, "synthetic");
    expect(await db().syncState.get("default")).toMatchObject({ lastRecoveryPruneAt: wall });
  } finally {
    clock.mockRestore();
  }
});

it("future sweep stamp is due", async () => {
  const now = Date.now();
  await pruneRecoveryData(now + 7 * day);
  const id = await db().weightEntries.add({ date: 10, kg: 60, deletedAt: now - 31 * day });
  await pruneRecoveryData(now);
  expect(await db().weightEntries.get(id)).not.toHaveProperty("kg");
  expect(await db().syncState.get("default")).toMatchObject({ lastRecoveryPruneAt: now });
  const later = await db().weightEntries.add({ date: 15, kg: 61, deletedAt: now - 31 * day });
  await pruneRecoveryData(now + day - 1);
  expect((await db().weightEntries.get(later))?.kg).toBe(61);
});

it("server time bounds fast-clock pruning", async () => {
  const server = Date.now();
  const id = await db().weightEntries.add({ date: 1, kg: 60, deletedAt: server - 24 * day, dirty: 0 });
  await db().syncState.put({ key: "default", accountId: "synthetic", lastPulledAt: server });
  const clock = vi.spyOn(Date, "now").mockReturnValue(server + 7 * day);
  try {
    await pruneRecoveryData();
    expect((await db().weightEntries.get(id))?.kg).toBe(60);
    clock.mockReturnValue(server + 8 * day);
    await db().syncState.update("default", { lastPulledAt: server + 8 * day });
    await pruneRecoveryData();
    expect(await db().weightEntries.get(id)).not.toHaveProperty("kg");
  } finally {
    clock.mockRestore();
  }
});

it.each([true, false])("day 31 expires with a correct clock (linked %s)", async (linked) => {
  const now = Date.now();
  if (linked) await db().syncState.put({ key: "default", accountId: "synthetic", lastPulledAt: now });
  const id = await db().weightEntries.add({ date: 1, kg: 60, deletedAt: now - 31 * day });
  await pruneRecoveryData();
  expect(await db().weightEntries.get(id)).not.toHaveProperty("kg");
});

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
