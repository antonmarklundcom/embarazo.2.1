import "../test/db/setup";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BackupError, exportBackup, importBackup, validateBackup } from "./backup";
import { db, wipeAllData, type ConflictRow } from "./db";
import { clearPin, decryptNote, encryptNote, exportPinMaterial, setPin, unlock } from "./crypto";

beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  });
});
afterEach(() => vi.unstubAllGlobals());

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

it.each(["replace", "discard-conflicts"])("cancelling %s preserves every store", async (cancelAt) => {
  await seed();
  const before = await snapshot();
  const backup = fixture(3);
  backup.tables.profile = [{ id: 1, createdAt: 1 }];
  const confirm = vi.fn(async (_summary: unknown, step: string) => step !== cancelAt);
  await importBackup(file(backup), confirm);
  expect(await snapshot()).toEqual(before);
  expect(confirm.mock.calls.map(([, step]) => step)).toEqual(
    cancelAt === "replace" ? ["replace"] : ["replace", "discard-conflicts"],
  );
  await importBackup(file(backup), async () => true);
  expect(await db().conflicts.count()).toBe(0);
});

it("aborts if another tab adds a conflict after the preview", async () => {
  const backup = fixture(3);
  backup.tables.profile = [{ id: 1, createdAt: 1 }];
  await expect(importBackup(file(backup), async () => {
    await db().conflicts.add(kept);
    return true;
  })).rejects.toThrow(/cambiaron/);
  expect(await db().conflicts.toArray()).toEqual([kept]);
});

it.each(["missing", "malformed", "conflict"])("rejects unusable PIN material (%s)", async (kind) => {
  await seed();
  const before = await snapshot();
  const backup = fixture(kind === "conflict" ? 4 : 3);
  const payload = { ...kept.localPayload, noteEncrypted: true, note: "encrypted" };
  if (kind === "conflict") backup.tables.conflicts = [{ ...kept, localPayload: payload }];
  else backup.tables.journalEntries = [{ ...payload, id: 2 }];
  const pin = kind === "malformed" ? { salt: "bad", verifier: "bad" } : undefined;
  await expect(importBackup(file({ ...backup, pin }))).rejects.toThrow(/PIN/);
  expect(await snapshot()).toEqual(before);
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
  await expect(importBackup(file(backup), async () => true)).rejects.toBeInstanceOf(BackupError);
  expect(events).toEqual(["profile added", "ConstraintError"]);
  expect(await snapshot()).toEqual(before);
  expect(exportPinMaterial()?.salt === pin?.salt && exportPinMaterial()?.verifier === pin?.verifier).toBe(true);
});
