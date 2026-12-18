import "../test/db/setup";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BackupError, exportBackup, importBackup, validateBackup, type RestoreStep, type RestoreSummary } from "./backup";
import { db, softDelete, wipeAllData, type ConflictRow } from "./db";
import { clearPin, decryptNote, encryptNote, exportPinMaterial, importPinMaterial, setPin, unlock } from "./crypto";
import * as sync from "./sync/client";
import * as photos from "./photos/client";

beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Frozen independently of the production registry. V1 and v2 both used
// Dexie v4's twelve stores. V3 added the two v6 stores and account binding.
function fixture(version: number) {
  const tables: Record<string, unknown[]> = {
    profile: [], pregnancy: [], journalEntries: [], kickSessions: [],
    contractionEntries: [], weightEntries: [], checklistState: [], photoEntries: [],
    cycles: [], cycleSettings: [], carnePhotos: [], clinical: [],
  };
  if (version >= 3) Object.assign(tables, { sleepEntries: [], favoriteNames: [] });
  if (version >= 4) tables.conflicts = [];
  return {
    app: "mibebe", version, exportedAt: 10, tables,
    ...(version >= 2 ? { pin: exportPinMaterial() } : {}),
    ...(version >= 3 ? { account: "synthetic" } : {}),
  };
}

function file(data: unknown) {
  return new File([JSON.stringify(data)], "test.json");
}

function randomPin() {
  return String(crypto.getRandomValues(new Uint32Array(1))[0]! % 1_000_000).padStart(6, "0");
}

const kept: ConflictRow = {
  id: 4, store: "journalEntries", recordId: "entry", detectedAt: 3,
  localUpdatedAt: 1, remoteUpdatedAt: 2, resolved: 0,
  localPayload: { note: "local", week: 10, symptoms: [], createdAt: 1 },
};

async function seed() {
  await db().profile.add({ id: 5, city: "Original", createdAt: 3 });
  await db().weightEntries.add({ id: 7, date: 2, kg: 60 });
  await db().syncState.put({ key: "default", lastPulledAt: 7, accountId: "previous" });
  await db().conflicts.add(kept);
}

async function snapshot() {
  return Promise.all(db().tables.map((table) => table.toArray()));
}

it("rejects the empty table map before changing any store", async () => {
  await seed();
  const before = await snapshot();
  await expect(importBackup(file({ app: "mibebe", version: 3, tables: {} })))
    .rejects.toThrow(/incompleta/);
  expect(await snapshot()).toEqual(before);
});

it.each([1, 2, 3, 4])("requires every table written by v%i even if other rows survive", (version) => {
  const backup = fixture(version);
  backup.tables.profile = [{ id: 1, createdAt: 1 }];
  for (const key of Object.keys(backup.tables)) {
    const tables = { ...backup.tables };
    delete tables[key];
    expect(() => validateBackup({ ...backup, tables })).toThrow(/incompleta/);
  }
});

it.each([
  ["profile", { createdAt: "bad" }],
  ["pregnancy", { createdAt: 1, lmpDate: 2 }],
  ["journalEntries", { week: 3, createdAt: 1, note: "x", symptoms: [1] }],
  ["kickSessions", { startedAt: 2, count: "3" }],
  ["contractionEntries", { startedAt: 1, durationSec: 2 }],
  ["weightEntries", { date: 1, kg: "2" }],
  ["checklistState", { key: "a", done: 1 }],
  ["photoEntries", { createdAt: 1, blob: "data:image/png;base64,AQ==" }],
  ["cycles", { startDate: "1", createdAt: 1 }],
  ["cycleSettings", { avgCycleLength: 28 }],
  ["carnePhotos", { createdAt: false, blob: "data:image/png;base64,AQ==" }],
  ["clinical", { allergies: [] }],
  ["sleepEntries", { date: 1, minutes: 350 }],
  ["favoriteNames", { name: 1, createdAt: 1 }],
  ["conflicts", { ...kept, localPayload: {} }],
] as const)("refuses a malformed %s record with no writes", async (table, row) => {
  await seed();
  const before = await snapshot();
  const backup = fixture(table === "conflicts" ? 4 : 3);
  backup.tables[table] = [{ ...row, id: 1 }];
  await expect(importBackup(file(backup))).rejects.toThrow(/registro dañado/);
  expect(await snapshot()).toEqual(before);
});

it("allows a complete empty file only on an empty device", async () => {
  const empty = file(fixture(3));
  await db().weightEntries.add({ date: 1, kg: 60 });
  await expect(importBackup(empty)).rejects.toThrow(/esta copia no tiene registros/i);
  expect(await db().weightEntries.count()).toBe(1);
  await wipeAllData();
  await expect(importBackup(empty, async () => true)).resolves.toBe(true);
});

it.each([1, 2, 3])("previews then restores a complete v%i fixture", async (version) => {
  await db().favoriteNames.add({ name: "A", createdAt: 4 });
  const pin = randomPin();
  if (version === 2) await setPin(pin);
  const backup = fixture(version);
  const profile = { id: 9, createdAt: 1, department: "central" };
  backup.tables.profile = [profile];
  backup.tables.pregnancy = [{ id: 4, lmpDate: 1, dueDate: 2, createdAt: 1 }];
  backup.tables.carnePhotos = [{ id: 6, createdAt: 1, blob: "data:image/png;base64,AQID" }];
  if (version === 2) {
    backup.tables.journalEntries = [{ id: 1, week: 1, symptoms: [], createdAt: 1,
      note: await encryptNote("prueba"), noteEncrypted: true }];
    clearPin();
  }
  if (version === 3) {
    backup.tables.sleepEntries = [{ id: 2, date: 1, minutes: 420, quality: 4 }];
    // A remote delete has no body. A withheld note has no ciphertext here.
    backup.tables.weightEntries = [{ id: 5, uid: "gone", updatedAt: 2, deletedAt: 2, dirty: 0 }];
    backup.tables.journalEntries = [{ id: 8, createdAt: 1, week: 1, symptoms: [],
      noteEncrypted: true, noteWithheld: true, note: "" }];
  }
  const confirm = vi.fn(async () => true);
  await importBackup(file(backup), confirm);
  expect(await db().profile.get(9)).toMatchObject(profile);
  expect(await db().pregnancy.get(4)).toMatchObject({ lmpDate: 1, dueDate: 2 });
  const photo = await db().carnePhotos.get(6);
  expect(new Uint8Array(await photo!.blob.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  if (version === 2) {
    expect(await unlock(pin)).toBe(true);
    expect(await decryptNote((await db().journalEntries.get(1))!.note)).toBe("prueba");
  }
  expect(await db().favoriteNames.count()).toBe(0);
  expect(await db().sleepEntries.count()).toBe(version === 3 ? 1 : 0);
  expect((await db().syncState.get("default"))?.accountId).toBe(backup.account);
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
    file: expect.objectContaining({ profile: 1, favoriteNames: 0 }),
    phone: expect.objectContaining({ profile: 0, favoriteNames: 1 }),
  }), "replace");
});

it("keeps only unresolved versions, including their encrypted content and identity", async () => {
  const pin = randomPin();
  await setPin(pin);
  const note = await encryptNote("local");
  const conflict = { ...kept, localPayload: { ...kept.localPayload, note, noteEncrypted: true } };
  await db().conflicts.add(conflict);
  await db().conflicts.add({ ...kept, id: 5, resolved: 1 });
  const copy = await exportBackup();
  await wipeAllData();
  clearPin();
  await importBackup(new File([copy], "copy.json"), async () => true);
  const restored = await db().conflicts.toArray();
  expect(restored).toEqual([conflict]);
  expect(await unlock(pin)).toBe(true);
  expect(await decryptNote(String(restored[0]?.localPayload?.note))).toBe("local");
});

it("exports and restores a local deletion kept as a null conflict payload", async () => {
  const deleted = { ...kept, localPayload: null };
  await db().conflicts.add(deleted);
  const copy = await exportBackup();
  expect(JSON.parse(await copy.text()).tables.conflicts).toEqual([deleted]);
  await wipeAllData();
  await importBackup(new File([copy], "deleted.json"), async () => true);
  expect(await db().conflicts.toArray()).toEqual([deleted]);
});

it("round-trips minimal tombstones without exporting any deleted bodies", async () => {
  await setPin(randomPin());
  const id = await db().journalEntries.add({
    uid: "removed", week: 2, createdAt: 1, symptoms: [], note: await encryptNote("prueba"), noteEncrypted: true,
  });
  await softDelete("journalEntries", id, 2);
  const weight = await db().weightEntries.add({ date: 3, kg: 60, uid: "weight", deletedAt: 4, updatedAt: 5, dirty: 0 });
  const check = await db().checklistState.add({ key: "check", done: true, deletedAt: 6, updatedAt: 7, dirty: 1 });
  await db().conflicts.add({ ...kept, resolved: 1 });
  clearPin();
  const copy = new File([await exportBackup()], "deleted.json");
  const { tables } = JSON.parse(await copy.text());
  const original = await db().journalEntries.get(id);
  expect(original?.noteEncrypted).toBe(true);
  expect(tables.journalEntries).toEqual([{ id, uid: "removed", updatedAt: original!.updatedAt, deletedAt: 2, dirty: 1 }]);
  expect(tables.weightEntries).toEqual([{ id: weight, uid: "weight", updatedAt: 5, deletedAt: 4, dirty: 0 }]);
  expect(tables.checklistState).toEqual([{ id: check, key: "check", uid: "key:check", updatedAt: 7, deletedAt: 6, dirty: 1 }]);
  expect(tables.conflicts).toEqual([]);
  await wipeAllData();
  await expect(importBackup(copy)).resolves.toBe(true);
  expect(await db().journalEntries.toArray()).toEqual(tables.journalEntries);
  expect(await db().weightEntries.toArray()).toEqual(tables.weightEntries);
  expect(await db().checklistState.toArray()).toEqual(tables.checklistState);
});

it.each(["missing", "malformed"])("exports protected notes with %s PIN data and restores the rest only after consent", async (kind) => {
  await setPin(randomPin());
  const note = await encryptNote("prueba");
  await db().journalEntries.add({ week: 1, symptoms: [], createdAt: 1, note, noteEncrypted: true });
  await db().journalEntries.add({ week: 2, symptoms: [], createdAt: 2, note: "visible" });
  await db().conflicts.add({ ...kept, localPayload: { note, noteEncrypted: true } });
  await db().weightEntries.add({ date: 3, kg: 60 });
  importPinMaterial(kind === "missing" ? null : { salt: "bad", verifier: "bad" });
  const copy = new File([await exportBackup()], "protected.json");
  expect(JSON.parse(await copy.text()).pin === null).toBe(kind === "missing");
  const original = await snapshot();
  await wipeAllData();
  clearPin();
  await expect(importBackup(copy)).rejects.toThrow(/Confirmá en Ajustes.*PIN/);
  expect(await db().journalEntries.count()).toBe(0);
  const confirm = vi.fn<(summary: RestoreSummary, step: RestoreStep) => Promise<boolean>>()
    .mockResolvedValue(true);
  await expect(importBackup(copy, confirm)).resolves.toBe(true);
  expect(confirm.mock.calls.map(([, step]) => step)).toEqual(["replace", "unreadable-notes"]);
  expect(confirm.mock.calls[1]?.[0].unreadableNotes).toBe(2);
  expect(await snapshot()).toEqual(original);
  expect(exportPinMaterial()).toBeNull();
});

it("restores a v1 diary without PIN metadata after the unreadable-note warning", async () => {
  await setPin(randomPin());
  const backup = fixture(1);
  backup.tables.journalEntries = [{ id: 1, week: 1, symptoms: [], createdAt: 1,
    note: await encryptNote("prueba"), noteEncrypted: true }];
  backup.tables.profile = [{ id: 7, createdAt: 1 }];
  const confirm = vi.fn(async () => true);
  await importBackup(file(backup), confirm);
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
    unreadableNotes: 1, removesPin: true, accountLink: "none",
  }), "unreadable-notes");
  expect(await db().profile.get(7)).toMatchObject({ createdAt: 1 });
  expect(exportPinMaterial()).toBeNull();
});

it("restores the exact v3 envelope and fourteen stores written by 209fe9f", async () => {
  const profile = { id: 3, createdAt: 1, uid: "singleton", dirty: 1, updatedAt: 2, deletedAt: null };
  const sleep = { id: 7, uid: "sleep", date: 3, minutes: 390, quality: 3, dirty: 0, updatedAt: 4, deletedAt: null };
  const copy = file({
    app: "mibebe", version: 3, exportedAt: 5, pin: null, account: "synthetic",
    tables: {
      profile: [profile], pregnancy: [], journalEntries: [], kickSessions: [],
      contractionEntries: [], weightEntries: [], checklistState: [],
      photoEntries: [{ id: 1, uid: "photo", week: 1, createdAt: 1, blob: "data:image/jpeg;base64,AQID" }],
      cycles: [], cycleSettings: [], carnePhotos: [], clinical: [],
      sleepEntries: [sleep], favoriteNames: [],
    },
  });
  await db().syncState.put({ key: "default", accountId: "synthetic", lastPulledAt: 100 });
  const confirm = vi.fn(async () => true);
  await importBackup(copy, confirm);
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ accountLink: "same" }), "replace");
  expect(await db().profile.toArray()).toEqual([profile]);
  expect(await db().sleepEntries.toArray()).toEqual([sleep]);
  expect((await db().photoEntries.get(1))?.blob.size).toBe(3);
  expect(await db().syncState.get("default")).toEqual({ key: "default", accountId: "synthetic", lastPulledAt: 0 });
});

it("accepts omitted optional row fields and lets Dexie assign absent local ids", async () => {
  const backup = fixture(3);
  backup.tables.pregnancy = [{ lmpDate: 1, dueDate: 2, createdAt: 1 }];
  backup.tables.sleepEntries = [{ date: 1, minutes: 420, quality: 3 }];
  backup.tables.clinical = [{ notes: "prueba" }];
  await importBackup(file(backup), async () => true);
  expect((await db().pregnancy.toArray())[0]?.id).toBeDefined();
  expect(await db().sleepEntries.count()).toBe(1);
  expect(await db().clinical.count()).toBe(1);
});

const steps: RestoreStep[] = ["replace", "discard-conflicts", "unreadable-notes"];
it.each(steps)("cancelling %s preserves every store and resumes both sync clients", async (cancelAt) => {
  await seed();
  const before = await snapshot();
  const backup = fixture(3);
  backup.tables.profile = [{ id: 1, createdAt: 1 }];
  await setPin(randomPin());
  const previous = exportPinMaterial();
  backup.tables.journalEntries = [{ id: 1, week: 2, symptoms: [], createdAt: 1,
    noteEncrypted: true, note: await encryptNote("prueba") }];
  const pause = vi.spyOn(sync, "pauseSyncForDeviceWipe");
  const pausePhotos = vi.spyOn(photos, "pausePhotoSyncForDeviceWipe");
  const resume = vi.spyOn(sync, "resumeSyncAfterFailedWipe");
  const resumePhotos = vi.spyOn(photos, "resumePhotoSyncAfterFailedWipe");
  const confirm = vi.fn(async (_summary: RestoreSummary, step: RestoreStep) => step !== cancelAt);
  await expect(importBackup(file(backup), confirm)).resolves.toBe(false);
  expect(await snapshot()).toEqual(before);
  expect(exportPinMaterial()).toEqual(previous);
  expect(confirm.mock.calls.map(([, step]) => step)).toEqual(steps.slice(0, steps.indexOf(cancelAt) + 1));
  expect(confirm.mock.calls[0]?.[0]).toMatchObject({ removesPin: true, accountLink: "other", unreadableNotes: 1 });
  expect(pause).toHaveBeenCalledBefore(confirm);
  expect(pausePhotos).toHaveBeenCalledBefore(confirm);
  expect(resume).toHaveBeenCalledOnce();
  expect(resumePhotos).toHaveBeenCalledOnce();
  expect(resume.mock.invocationCallOrder[0]).toBeGreaterThan(confirm.mock.invocationCallOrder.at(-1)!);
  expect(resumePhotos.mock.invocationCallOrder[0]).toBeGreaterThan(confirm.mock.invocationCallOrder.at(-1)!);
  await importBackup(file(backup), async () => true);
  expect(await db().conflicts.count()).toBe(0);
});

it("aborts if another tab adds a conflict after the preview", async () => {
  const resume = vi.spyOn(sync, "resumeSyncAfterFailedWipe");
  const resumePhotos = vi.spyOn(photos, "resumePhotoSyncAfterFailedWipe");
  const backup = fixture(3);
  backup.tables.profile = [{ id: 1, createdAt: 1 }];
  await expect(importBackup(file(backup), async () => {
    await db().conflicts.add(kept);
    return true;
  })).rejects.toThrow(/cambiaron/);
  expect(await db().conflicts.toArray()).toEqual([kept]);
  expect(resume).toHaveBeenCalledOnce();
  expect(resumePhotos).toHaveBeenCalledOnce();
});

it.each(["missing", "malformed", "conflict"])("requires consent and never installs unusable PIN material (%s)", async (kind) => {
  await seed();
  const before = await snapshot();
  const backup = fixture(kind === "conflict" ? 4 : 3);
  const payload = { ...kept.localPayload, noteEncrypted: true, note: "encrypted" };
  if (kind === "conflict") backup.tables.conflicts = [{ ...kept, localPayload: payload }];
  else backup.tables.journalEntries = [{ ...payload, id: 2 }];
  const pin = kind === "malformed" ? { salt: "bad", verifier: "bad" } : undefined;
  const copy = file({ ...backup, pin });
  await expect(importBackup(copy)).rejects.toThrow(/Confirmá en Ajustes.*PIN/);
  expect(await snapshot()).toEqual(before);
  const confirm = vi.fn(async (_summary: RestoreSummary, step: RestoreStep) => step !== "unreadable-notes");
  await expect(importBackup(copy, confirm)).resolves.toBe(false);
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ unreadableNotes: 1 }), "unreadable-notes");
  expect(await snapshot()).toEqual(before);
  await expect(importBackup(copy, async () => true)).resolves.toBe(true);
  expect(exportPinMaterial()).toBeNull();
});

it("rolls back earlier writes when a later row violates a unique index", async () => {
  await seed();
  const before = await snapshot();
  const backup = fixture(3);
  await setPin(randomPin());
  const pin = exportPinMaterial();
  backup.tables.profile = [{ id: 1, createdAt: 1 }];
  backup.tables.favoriteNames = [1, 2].map((id) => ({ id, name: "A", createdAt: id }));
  // Observe actual request outcomes inside this test's disposable database.
  // A failed validation or a throw before the first write cannot pass.
  const events: string[] = [];
  db().profile.hook("creating", function () {
    this.onsuccess = () => { events.push("profile added"); };
  });
  db().favoriteNames.hook("creating", function () {
    this.onerror = (error) => { events.push(error.name); };
  });
  const restore = importBackup(file(backup), async () => true);
  await expect(restore).rejects.toBeInstanceOf(BackupError);
  await expect(restore).rejects.toThrow(/Se conservaron los datos del teléfono/);
  expect(events).toEqual(["profile added", "ConstraintError"]);
  expect(await snapshot()).toEqual(before);
  expect(exportPinMaterial()?.salt === pin?.salt && exportPinMaterial()?.verifier === pin?.verifier).toBe(true);
});
