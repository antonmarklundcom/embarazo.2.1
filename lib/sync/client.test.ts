import "../../test/db/setup";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { exportBackup, importBackup } from "../backup";
import { clearPin, decryptNote, encryptNote, setPin, unlock } from "../crypto";
import { db, notDeleted, softDelete, wipeAllData } from "../db";
import { RESTORE_WINDOW_DAYS, restoreRecord } from "../server/support";
import type { SupportBackend } from "../server/supportBackend";
import {
  discardConflict, pauseSyncForDeviceWipe, restoreConflict, resumeSyncAfterFailedWipe,
  syncNow, unresolvedConflicts,
} from "./client";
import { WITHHELD_NOTE, type SyncEnvelope } from "./merge";

const accountId = "synthetic";
const entry = { week: 12, symptoms: ["a"], createdAt: 100 };
const remote: SyncEnvelope = {
  store: "journalEntries", recordId: "journal-1", updatedAt: 2000, deletedAt: null,
  payload: { ...entry, week: 13, mood: "bien", note: "otra" },
};

beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  });
  vi.stubGlobal("location", { origin: "https://sync.example.test" });
});

afterEach(async () => {
  await pauseSyncForDeviceWipe();
  resumeSyncAfterFailedWipe();
  clearPin();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Exercise the real push, pull and Dexie hooks. Only the HTTP peer is fake.
async function sync(incoming?: SyncEnvelope) {
  const pushed: SyncEnvelope[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (init.method === "POST") {
      const records: SyncEnvelope[] = JSON.parse(String(init.body)).records;
      pushed.push(...records);
      const results = records.map(({ store, recordId }) => ({ store, recordId, outcome: "accepted" }));
      return Response.json({ accountId, results });
    }
    const probe = new URL(url).searchParams.get("limit") === "1";
    const records = !probe && incoming ? [{ ...incoming, serverUpdatedAt: incoming.updatedAt }] : [];
    return Response.json({ accountId, records });
  });
  expect((await syncNow()).outcome).toBe("ok");
  return pushed;
}

async function encryptedEntry() {
  const pin = String(crypto.getRandomValues(new Uint32Array(1))[0]! % 1_000_000).padStart(6, "0");
  await setPin(pin);
  const note = await encryptNote("versión local");
  const id = await db().journalEntries.add({
    ...entry, uid: remote.recordId, updatedAt: 1000, note, noteEncrypted: true,
  });
  return { pin, id, note };
}

// Cancel the automatic zero-delay push so the dirty row can be inspected first.
async function recover(id: number) {
  await restoreConflict(id);
  await pauseSyncForDeviceWipe();
  resumeSyncAfterFailedWipe();
}

it("keeps encrypted text through a newer edit and v4 backup, withholding it on both pushes", async () => {
  const { pin, id, note } = await encryptedEntry();
  const withheld = { ...entry, noteEncrypted: true, [WITHHELD_NOTE]: true };
  const sent = await sync(remote);
  expect(sent[0]?.payload).toEqual(withheld);
  expect((await db().journalEntries.get(id))?.note).toBe("otra");
  const [conflict] = await unresolvedConflicts();
  const copy = await exportBackup();
  expect(JSON.parse(await copy.text()).version).toBe(4);
  await wipeAllData();
  clearPin();
  await importBackup(new File([copy], "copy.json"), async () => true);
  expect(await unlock(pin)).toBe(true);
  const [kept] = await unresolvedConflicts();
  expect(kept).toEqual(conflict);
  expect(kept?.localPayload?.note === note).toBe(true);
  await recover(kept!.id!);
  const restored = await db().journalEntries.get(id);
  expect(await decryptNote(restored!.note)).toBe("versión local");
  expect(restored).not.toHaveProperty("mood");
  expect((await sync())[0]?.payload).toEqual(withheld);
});

it("recovers a readable encrypted note over a newer deletion even with a fast remote clock", async () => {
  const { id } = await encryptedEntry();
  const future = Date.now() + 60_000;
  await sync({ ...remote, updatedAt: future, deletedAt: future, payload: null });
  expect(notDeleted(await db().journalEntries.toArray())).toHaveLength(0);
  const [conflict] = await unresolvedConflicts();
  await recover(conflict!.id!);
  const visible = notDeleted(await db().journalEntries.toArray());
  expect(visible).toHaveLength(1);
  expect(visible[0]).toMatchObject({ ...entry, id, uid: remote.recordId, deletedAt: null, dirty: 1, noteEncrypted: true });
  expect(visible[0]!.updatedAt).toBeGreaterThan(future);
  expect(await decryptNote(visible[0]!.note)).toBe("versión local");
  expect(await unresolvedConflicts()).toHaveLength(0);
});

it("recreates a missing destination from a soft-deleted losing version only once", async () => {
  const { id } = await encryptedEntry();
  await softDelete("journalEntries", id);
  const updatedAt = Date.now() + 60_000;
  expect((await sync({ ...remote, updatedAt }))[0]?.payload).toBeNull();
  const [conflict] = await unresolvedConflicts();
  await db().journalEntries.delete(id);
  await recover(conflict!.id!);
  const [row] = await db().journalEntries.toArray();
  expect(row).toMatchObject({ ...entry, uid: remote.recordId, deletedAt: null, dirty: 1, noteEncrypted: true });
  expect(row!.updatedAt).toBeGreaterThan(updatedAt);
  expect(await decryptNote(row!.note)).toBe("versión local");
  expect(await unresolvedConflicts()).toHaveLength(0);
  await db().journalEntries.update(row!.id!, { week: 15 });
  await recover(conflict!.id!);
  expect((await db().journalEntries.toArray()).map((item) => item.week)).toEqual([15]);
});

it("rolls back the journal write if resolving the conflict fails", async () => {
  const id = await db().journalEntries.add({ ...entry, uid: remote.recordId, updatedAt: 1000, note: "local" });
  await sync(remote);
  const [conflict] = await unresolvedConflicts();
  const before = await db().journalEntries.get(id);
  vi.spyOn(db().conflicts, "update").mockRejectedValueOnce(new Error("write failed"));
  await expect(restoreConflict(conflict!.id!)).rejects.toThrow("write failed");
  expect(await db().journalEntries.get(id)).toEqual(before);
  expect(await unresolvedConflicts()).toEqual([conflict]);
});

it("leaves legacy stripped and null copies for explicit dismissal without damaging the winner", async () => {
  await sync(remote);
  const before = await db().journalEntries.toArray();
  for (const localPayload of [{ ...entry, noteEncrypted: true, [WITHHELD_NOTE]: true }, null]) {
    const id = await db().conflicts.add({
      store: remote.store, recordId: remote.recordId, localPayload,
      localUpdatedAt: 1000, remoteUpdatedAt: 2000, detectedAt: 3000, resolved: 0,
    });
    await recover(id);
    expect(await unresolvedConflicts()).toHaveLength(1);
    await discardConflict(id);
    expect(await unresolvedConflicts()).toHaveLength(0);
    expect(await db().journalEntries.toArray()).toEqual(before);
  }
});

it("pulls A's delete on B and restores B's own body at the end of the support window", async () => {
  const weight = { uid: "weight-1", date: 100, kg: 61, updatedAt: 1000, dirty: 0 };
  const a = await db().weightEntries.add(weight);
  await softDelete("weightEntries", a);
  const [deletion] = await sync();
  expect(deletion?.payload).toBeNull();
  expect(deletion?.deletedAt).toBeGreaterThan(0);

  // Switch to an independent IndexedDB with B's earlier version.
  await wipeAllData();
  const b = await db().weightEntries.add({ ...weight, kg: 60 });
  await sync(deletion);
  expect(notDeleted(await db().weightEntries.toArray())).toHaveLength(0);
  expect(await sync()).toEqual([]);

  const backend: Pick<SupportBackend, "hasTombstone" | "restoreTombstone"> = {
    hasTombstone: async () => !!deletion!.deletedAt,
    restoreTombstone: async (_user, _store, _id, now) => {
      deletion!.deletedAt = null;
      deletion!.updatedAt = now;
    },
  };
  const at = deletion!.deletedAt! + RESTORE_WINDOW_DAYS * 86_400_000;
  expect(await restoreRecord(backend as SupportBackend, accountId, "weightEntries", weight.uid, at)).toBe(true);
  await sync(deletion);
  expect(notDeleted(await db().weightEntries.toArray())).toEqual([
    { ...weight, id: b, kg: 60, deletedAt: null, updatedAt: at },
  ]);
});
