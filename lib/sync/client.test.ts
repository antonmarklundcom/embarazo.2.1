import "../../test/db/setup";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { exportBackup, importBackup } from "../backup";
import * as cryptoNotes from "../crypto";
import { clearPin, decryptNote, encryptNote, isPinSet, setPin, unlock } from "../crypto";
import { db, notDeleted, softDelete, wipeAllData } from "../db";
import { removePinSafely } from "../journal/pinRemoval";
import { RESTORE_WINDOW_DAYS, restoreRecord } from "../server/support";
import type { SupportBackend } from "../server/supportBackend";
import {
  discardConflict, pauseSyncForDeviceWipe, restoreConflict, resumeSyncAfterFailedWipe,
  syncNow, unresolvedConflicts,
} from "./client";
import { RESTORE_WINDOW_MS, WITHHELD_NOTE, type SyncEnvelope } from "./merge";
import { pruneRecoveryData } from "./pruning";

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
async function sync(incoming?: SyncEnvelope, outcome: "accepted" | "stale" = "accepted") {
  const pushed: SyncEnvelope[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (init.method === "POST") {
      const records: SyncEnvelope[] = JSON.parse(String(init.body)).records;
      pushed.push(...records);
      const results = records.map(({ store, recordId }) => ({ store, recordId, outcome }));
      return Response.json({ accountId, results });
    }
    const probe = new URL(url).searchParams.get("limit") === "1";
    const records = !probe && incoming ? [{ ...incoming, serverUpdatedAt: incoming.updatedAt }] : [];
    return Response.json({ accountId, records });
  });
  expect((await syncNow()).outcome).toBe("ok");
  return pushed;
}

async function setTestPin() {
  const pin = String(crypto.getRandomValues(new Uint32Array(1))[0]! % 1_000_000).padStart(6, "0");
  await setPin(pin);
  return pin;
}

async function encryptedEntry() {
  const pin = await setTestPin();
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

it("discard blocks support resurrection", async () => {
  const at = Date.now();
  const id = await db().journalEntries.add({ ...entry, uid: remote.recordId, updatedAt: at - 1, note: "unsent" });
  await sync({ ...remote, updatedAt: at, deletedAt: at, payload: null }, "stale");
  const [conflict] = await unresolvedConflicts();
  expect(conflict?.localPayload?.note).toBe("unsent");
  await discardConflict(conflict!.id!);
  expect(await db().conflicts.get(conflict!.id!)).toMatchObject({ resolved: 1, localPayload: null });
  expect(await db().journalEntries.get(id)).toEqual({
    id, uid: remote.recordId, updatedAt: at, deletedAt: at, dirty: 0,
  });
  await sync({ ...remote, updatedAt: at + 1, payload: null });
  expect(notDeleted(await db().journalEntries.toArray())).toHaveLength(0);
});

it.each(["remote", "local"])("%s deletion purges hidden conflicts", async (source) => {
  const id = await db().journalEntries.add({ ...entry, uid: remote.recordId, updatedAt: 1000, note: "mine" });
  await sync(remote);
  const [conflict] = await unresolvedConflicts();
  expect(conflict?.localPayload?.note).toBe("mine");
  const at = Date.now();
  if (source === "remote") {
    await sync({ ...remote, updatedAt: at, deletedAt: at, payload: null });
  } else {
    await softDelete("journalEntries", id, at);
  }
  const stamp = (await db().journalEntries.get(id))!.updatedAt;
  if (source === "local") await pruneRecoveryData(Date.now() + 86_400_000);
  expect(await db().conflicts.get(conflict!.id!)).toMatchObject({ resolved: 1, localPayload: null });
  expect(await db().journalEntries.get(id)).toEqual({
    id, uid: remote.recordId, updatedAt: stamp, deletedAt: at, dirty: source === "local" ? 1 : 0,
  });
  expect(JSON.parse(await (await exportBackup()).text()).tables.conflicts).toEqual([]);
});

it("a slower local deletion still wins", async () => {
  const id = await db().journalEntries.add({ ...entry, uid: remote.recordId, updatedAt: 1000, note: "mine" });
  await sync({ ...remote, updatedAt: Date.now() + 60_000 });
  const [conflict] = await unresolvedConflicts();
  await softDelete("journalEntries", id);
  const deleted = await db().journalEntries.get(id);
  expect(deleted!.updatedAt).toBeLessThan(conflict!.remoteUpdatedAt);
  expect.soft(await unresolvedConflicts()).toHaveLength(0);
  await recover(conflict!.id!);
  expect(await db().journalEntries.get(id)).toEqual({
    id, uid: remote.recordId, updatedAt: deleted!.updatedAt, deletedAt: deleted!.deletedAt, dirty: 1,
  });
  expect(await db().conflicts.get(conflict!.id!)).toMatchObject({ resolved: 1, localPayload: null });
});

it("the original deletion conflict survives the sweep", async () => {
  const at = Date.now();
  const id = await db().journalEntries.add({ ...entry, uid: remote.recordId, updatedAt: 1000, note: "mine" });
  await sync({ ...remote, updatedAt: at, deletedAt: at, payload: null }, "stale");
  await pruneRecoveryData(at + RESTORE_WINDOW_MS + 1);
  const [conflict] = await unresolvedConflicts();
  expect(conflict?.localPayload?.note).toBe("mine");
  await recover(conflict!.id!);
  expect(await db().journalEntries.get(id)).toMatchObject({ note: "mine", deletedAt: null, dirty: 1 });
});

it("discard rolls back both copies together", async () => {
  const at = Date.now();
  const id = await db().journalEntries.add({ ...entry, uid: remote.recordId, updatedAt: at - 1, note: "unsent" });
  await sync({ ...remote, updatedAt: at, deletedAt: at, payload: null }, "stale");
  const [conflict] = await unresolvedConflicts();
  const before = await db().journalEntries.get(id);
  vi.spyOn(db().conflicts, "update").mockRejectedValueOnce(new Error("failed discard"));
  await expect(discardConflict(conflict!.id!)).rejects.toThrow("failed discard");
  expect(await db().journalEntries.get(id)).toEqual(before);
  expect(await unresolvedConflicts()).toEqual([conflict]);
});

it.each(["local", "remote"])("later %s deletion blocks recovery", async (source) => {
  const id = await db().journalEntries.add({ ...entry, uid: remote.recordId, updatedAt: 1000, note: "mine" });
  await sync(remote);
  const [conflict] = await unresolvedConflicts();
  const at = Date.now();
  if (source === "local") await softDelete("journalEntries", id, at);
  else await sync({ ...remote, updatedAt: at, deletedAt: at, payload: null });
  const current = await db().journalEntries.get(id);
  expect.soft(await unresolvedConflicts()).toHaveLength(0);
  await recover(conflict!.id!);
  expect(await db().journalEntries.get(id)).toEqual({
    id, uid: remote.recordId, updatedAt: current!.updatedAt, deletedAt: at, dirty: current!.dirty,
  });
  expect(await db().conflicts.get(conflict!.id!)).toMatchObject({ resolved: 1, localPayload: null });
});

it("a fast phone keeps an incoming in-window delete", async () => {
  const serverTime = Date.now();
  const deletedAt = serverTime - 24 * 86_400_000;
  const id = await db().journalEntries.add({ ...entry, uid: remote.recordId, updatedAt: 1000, dirty: 0, note: "kept" });
  vi.spyOn(Date, "now").mockReturnValue(serverTime + 7 * 86_400_000);
  const deletion = { ...remote, updatedAt: deletedAt, deletedAt, payload: null, serverUpdatedAt: deletedAt };
  vi.stubGlobal("fetch", async (url: string) => Response.json({
    accountId, serverTime, records: new URL(url).searchParams.has("limit") ? [] : [deletion],
  }));
  expect((await syncNow()).outcome).toBe("ok");
  expect(await db().journalEntries.get(id)).toMatchObject({ deletedAt, note: "kept" });
});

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
  await sync({ ...remote, updatedAt: future, deletedAt: future, payload: null }, "stale");
  expect(notDeleted(await db().journalEntries.toArray())).toHaveLength(0);
  const [conflict] = await unresolvedConflicts();
  expect(conflict).toMatchObject({ remoteDeleted: true });
  await recover(conflict!.id!);
  const visible = notDeleted(await db().journalEntries.toArray());
  expect(visible).toHaveLength(1);
  expect(visible[0]).toMatchObject({ ...entry, id, uid: remote.recordId, deletedAt: null, dirty: 1, noteEncrypted: true });
  expect(visible[0]!.updatedAt).toBeGreaterThan(future);
  expect(await decryptNote(visible[0]!.note)).toBe("versión local");
  expect(await unresolvedConflicts()).toHaveLength(0);
});

it("does not offer back a locally deleted note when a newer remote edit wins", async () => {
  const { id } = await encryptedEntry();
  await softDelete("journalEntries", id);
  const updatedAt = Date.now() + 60_000;
  expect((await sync({ ...remote, updatedAt }))[0]?.payload).toBeNull();
  expect(await db().conflicts.count()).toBe(0);
  expect((await db().journalEntries.get(id))?.note).toBe("otra");
});

it("never splices deleted text into a later withheld edit", async () => {
  const { id } = await encryptedEntry();
  await softDelete("journalEntries", id);
  await sync({
    ...remote, updatedAt: Date.now() + 60_000,
    payload: { ...entry, noteEncrypted: true, [WITHHELD_NOTE]: true },
  });
  expect(await db().conflicts.count()).toBe(0);
  expect(await db().journalEntries.get(id)).toMatchObject({ note: "", [WITHHELD_NOTE]: true });
});

it("sweeps expired local deletes on sync and strips already expired incoming deletes immediately", async () => {
  const old = Date.now() - RESTORE_WINDOW_MS - 1;
  const id = await db().journalEntries.add({ ...entry, note: "deleted" });
  await softDelete("journalEntries", id, old);
  const b = await db().journalEntries.add({ ...entry, uid: remote.recordId, note: "clean", dirty: 0, updatedAt: 1000 });
  await sync({ ...remote, updatedAt: old, deletedAt: old, payload: null });
  expect(await db().journalEntries.get(id)).not.toHaveProperty("note");
  expect(await db().journalEntries.get(b)).not.toHaveProperty("note");
  const later = await db().journalEntries.add({ ...entry, note: "next sweep" });
  await softDelete("journalEntries", later, old);
  await sync();
  expect((await db().journalEntries.get(later))?.note).toBe("next sweep");
});

it("recreates a missing destination from a live losing version only once", async () => {
  const { id } = await encryptedEntry();
  const updatedAt = Date.now() + 60_000;
  await sync({ ...remote, updatedAt });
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
    expect((await db().conflicts.get(id))?.localPayload).toBeNull();
    expect(await unresolvedConflicts()).toHaveLength(0);
    expect(await db().journalEntries.toArray()).toEqual(before);
  }
});

it.each([false, true])("a clean note follows A's delete, support restore and expiry on B (PIN %s)", async (encrypted) => {
  const a = await db().journalEntries.add({ ...entry, uid: remote.recordId, note: "A" });
  await softDelete("journalEntries", a);
  const [deletion] = await sync();
  expect(deletion?.payload).toBeNull();
  await wipeAllData();
  const b = encrypted ? (await encryptedEntry()).id : await db().journalEntries.add({
    ...entry, uid: remote.recordId, note: "versión local", updatedAt: 1000,
  });
  await sync(); // B's version was already accepted.
  await sync(deletion);
  expect(await db().conflicts.count()).toBe(0);
  expect(notDeleted(await db().journalEntries.toArray())).toHaveLength(0);
  expect(await sync()).toEqual([]);
  // Even if B queues the tombstone for re-delivery, its body stays here.
  await db().journalEntries.update(b, { dirty: 1 });
  const [resent] = await sync();
  expect(resent?.payload).toBeNull();
  const at = resent!.updatedAt + 1000;
  await sync({ ...resent!, updatedAt: at, deletedAt: null });
  const [restored] = notDeleted(await db().journalEntries.toArray());
  expect(encrypted ? await decryptNote(restored!.note) : restored!.note).toBe("versión local");
  await sync({ ...deletion!, updatedAt: at + 1, deletedAt: at + 1 });
  expect(await db().conflicts.count()).toBe(0);
  await pruneRecoveryData(at + RESTORE_WINDOW_MS + 2);
  expect(await db().journalEntries.get(b)).toEqual({
    id: b, uid: remote.recordId, updatedAt: at + 1, deletedAt: at + 1, dirty: 0,
  });
});

it("keeps a live phone's note on a bodyless support restore", async () => {
  const { id, note } = await encryptedEntry();
  await sync({ ...remote, payload: null });
  const [live] = notDeleted(await db().journalEntries.toArray());
  expect(live?.id).toBe(id);
  expect(live?.note === note).toBe(true);
  expect(await db().conflicts.count()).toBe(0);
});

it("PIN removal strips an encrypted tombstone without changing its delete stamp", async () => {
  const { pin, id } = await encryptedEntry();
  await sync();
  await sync({ ...remote, deletedAt: Date.now(), updatedAt: Date.now(), payload: null });
  const before = await db().journalEntries.get(id);
  expect(before?.noteEncrypted).toBe(true);
  expect(await removePinSafely(pin)).toEqual({ ok: true, decrypted: 0 });
  expect(await db().journalEntries.get(id)).toEqual({
    id, uid: remote.recordId, updatedAt: before!.updatedAt, deletedAt: before!.deletedAt, dirty: 0,
  });
  await sync({ ...remote, updatedAt: before!.updatedAt! + 1, payload: null });
  expect(notDeleted(await db().journalEntries.toArray())).toHaveLength(0);
});

it("PIN removal clears resolved copies without trying to decrypt discarded ciphertext", async () => {
  const { note } = await encryptedEntry();
  await sync(remote);
  const [conflict] = await unresolvedConflicts();
  await db().conflicts.update(conflict!.id!, { resolved: 1 });
  await db().conflicts.add({ ...conflict!, id: undefined, resolved: 1, localPayload: { note: "discarded" } });
  expect(conflict!.localPayload?.note === note).toBe(true);
  const pin = await setTestPin();
  expect(await removePinSafely(pin)).toEqual({ ok: true, decrypted: 0 });
  expect((await db().conflicts.toArray()).map((row) => row.localPayload)).toEqual([null, null]);
});

it("PIN removal keeps an unresolved version readable and recoverable as plaintext", async () => {
  const { pin, id, note } = await encryptedEntry();
  await sync({ ...remote, deletedAt: Date.now(), updatedAt: Date.now(), payload: null }, "stale");
  const [conflict] = await unresolvedConflicts();
  const live = await db().journalEntries.add({ ...entry, note, noteEncrypted: true, dirty: 0 });
  expect(await removePinSafely(pin)).toEqual({ ok: true, decrypted: 1 });
  expect(isPinSet()).toBe(false);
  expect(await db().journalEntries.get(live)).toMatchObject({ note: "versión local", noteEncrypted: false, dirty: 1 });
  expect((await unresolvedConflicts())[0]?.localPayload).toEqual({
    ...entry, note: "versión local", noteEncrypted: false,
  });
  await recover(conflict!.id!);
  expect(await db().journalEntries.get(id)).toMatchObject({
    ...entry, note: "versión local", noteEncrypted: false, uid: remote.recordId, deletedAt: null, dirty: 1,
  });
  expect(await unresolvedConflicts()).toHaveLength(0);
});

it("keeps the PIN and live notes intact if an unresolved version cannot be decrypted", async () => {
  const { note } = await encryptedEntry();
  await sync(remote);
  const pin = await setTestPin();
  const live = await encryptNote("live");
  const id = await db().journalEntries.add({ ...entry, note: live, noteEncrypted: true });
  expect(await removePinSafely(pin)).toEqual({ ok: false, reason: "decrypt-failed" });
  expect(isPinSet()).toBe(true);
  expect((await db().journalEntries.get(id))?.note === live).toBe(true);
  expect((await unresolvedConflicts())[0]?.localPayload?.note === note).toBe(true);
});

it("refuses a changed conflict and rolls back the live note conversion", async () => {
  const { pin, note } = await encryptedEntry();
  await sync(remote);
  const [conflict] = await unresolvedConflicts();
  const live = await db().journalEntries.add({ ...entry, note, noteEncrypted: true, dirty: 0 });
  const replacement = await encryptNote("replacement");
  const decrypt = cryptoNotes.decryptNote;
  vi.spyOn(cryptoNotes, "decryptNote").mockImplementationOnce(async (value) => {
    await db().conflicts.update(conflict!.id!, {
      localPayload: { ...entry, note: replacement, noteEncrypted: true },
    });
    return decrypt(value);
  });
  expect(await removePinSafely(pin)).toEqual({ ok: false, reason: "changed" });
  expect(isPinSet()).toBe(true);
  expect(await db().journalEntries.get(live)).toMatchObject({ noteEncrypted: true, dirty: 0 });
  expect((await unresolvedConflicts())[0]?.localPayload?.note === replacement).toBe(true);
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
