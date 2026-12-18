import { beforeEach, describe, expect, it, vi } from "vitest";

import { db, wipeAllData } from "@/lib/db";
import { getDueDate } from "@/lib/pregnancy";
import {
  BACKUP_TABLES,
  BACKUP_VERSION,
  BackupError,
  exportBackup,
  importBackup,
  validateBackup,
} from "@/lib/backup";
import { exportPinMaterial, setPin } from "@/lib/crypto";
import { resetSyncAvailability, syncNow } from "@/lib/sync/client";

// F07 / N1 — the manual backup is the only recovery path a local-only user
// has. These run the real export and import against fake IndexedDB.

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(k: string) {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.map.set(k, String(v));
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
}

beforeEach(() => {
  Object.defineProperty(globalThis, "localStorage", {
    value: new MemoryStorage(),
    configurable: true,
  });
});

const T = Date.UTC(2026, 8, 1);
const confirmRestore = async () => true;

function v2Tables() {
  return {
    profile: [], pregnancy: [], journalEntries: [], kickSessions: [],
    contractionEntries: [], weightEntries: [], checklistState: [], photoEntries: [],
    cycles: [], cycleSettings: [], carnePhotos: [], clinical: [],
  };
}

function jpeg(seed: number): Blob {
  const bytes = Uint8Array.from({ length: 64 }, (_, i) => (i * seed) % 256);
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  return new Blob([bytes], { type: "image/jpeg" });
}

async function populate(): Promise<void> {
  const d = db();
  await d.profile.add({ city: "Dummy", createdAt: T });
  await d.pregnancy.add({ lmpDate: T, dueDate: getDueDate(T), createdAt: T });
  await d.journalEntries.add({ week: 12, symptoms: [], note: "hola", createdAt: T });
  await d.kickSessions.add({ startedAt: T, count: 10 });
  await d.contractionEntries.add({ startedAt: T, durationSec: 40, intervalSec: 300 });
  await d.weightEntries.add({ date: T, kg: 61.5 });
  await d.checklistState.add({ key: "bolso.carne", done: true });
  await d.photoEntries.add({ week: 12, blob: jpeg(3), createdAt: T });
  await d.cycles.add({ startDate: T, createdAt: T });
  await d.cycleSettings.add({ avgCycleLength: 28, avgPeriodLength: 5 });
  await d.carnePhotos.add({ blob: jpeg(5), createdAt: T });
  await d.clinical.add({ bloodType: "O+" });
  await d.sleepEntries.add({ date: T, minutes: 420, quality: 4 });
  await d.favoriteNames.add({ name: "Arami", createdAt: T });
}

async function fileOf(blob: Blob, name = "mibebe-backup.json"): Promise<File> {
  return new File([await blob.text()], name, { type: "application/json" });
}

async function counts(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const name of BACKUP_TABLES) out[name] = await db().table(name).count();
  return out;
}

describe("the backup store registry", () => {
  it("covers every Dexie table except the sync bookkeeping", () => {
    const all = db()
      .tables.map((t) => t.name)
      .filter((name) => name !== "syncState" && name !== "conflicts")
      .sort();
    expect([...BACKUP_TABLES].sort()).toEqual(all);
  });
});

describe("export → import", () => {
  it("round-trips every store, photos byte for byte, onto a blank device", async () => {
    await populate();
    const before = await counts();
    const photoBytes = new Uint8Array(
      await (await db().photoEntries.toArray())[0]!.blob.arrayBuffer(),
    );
    const file = await fileOf(await exportBackup());

    await wipeAllData();
    await importBackup(file);

    expect(await counts()).toEqual(before);
    for (const n of Object.values(before)) expect(n).toBe(1);
    const restored = (await db().photoEntries.toArray())[0]!;
    expect(restored.blob.type).toBe("image/jpeg");
    expect(new Uint8Array(await restored.blob.arrayBuffer())).toEqual(photoBytes);
    expect((await db().favoriteNames.toArray())[0]!.name).toBe("Arami");
  });

  it("replaces, not merges: a populated device keeps nothing of its own", async () => {
    await populate();
    const file = await fileOf(await exportBackup());
    await db().sleepEntries.add({ date: T + 1, minutes: 180, quality: 2 });
    await db().favoriteNames.add({ name: "Yasy", createdAt: T });

    await importBackup(file, confirmRestore);

    expect(await db().sleepEntries.count()).toBe(1);
    expect((await db().favoriteNames.toArray()).map((r) => r.name)).toEqual(["Arami"]);
  });

  it("writes the current version with the account link and the PIN material", async () => {
    await populate();
    await setPin("123456");
    await db().syncState.put({ key: "default", lastPulledAt: 99, accountId: "acc-1" });
    const parsed = JSON.parse(await (await exportBackup()).text());
    expect(parsed.version).toBe(BACKUP_VERSION);
    expect(parsed.account).toBe("acc-1");
    expect(parsed.pin).toEqual(exportPinMaterial());
    expect(parsed.tables.sleepEntries).toHaveLength(1);
    expect(parsed.tables.conflicts).toEqual([]);
    expect(String(parsed.tables.photoEntries[0].blob)).toMatch(/^data:image\/jpeg;base64,/);
  });
});

describe("the account link travels with the data (A6)", () => {
  it.each([3, BACKUP_VERSION])("a v%i file restores its account binding and a fresh pull cursor", async (version) => {
    await populate();
    await db().syncState.put({ key: "default", lastPulledAt: 500, accountId: "acc-1" });
    const copy = JSON.parse(await (await exportBackup()).text());
    if (version === 3) {
      copy.version = 3;
      delete copy.tables.conflicts;
    }
    const file = new File([JSON.stringify(copy)], "linked.json");
    await db().syncState.put({ key: "default", lastPulledAt: 900, accountId: "acc-2" });

    await importBackup(file, confirmRestore);

    const state = await db().syncState.get("default");
    expect(state?.accountId).toBe("acc-1");
    expect(state?.lastPulledAt).toBe(0);
  });

  it("a local-only copy leaves the device unlinked (linked on next sign-in)", async () => {
    await populate();
    const file = await fileOf(await exportBackup());
    await db().syncState.put({ key: "default", lastPulledAt: 900, accountId: "acc-2" });

    await importBackup(file, confirmRestore);

    expect(await db().syncState.get("default")).toBeUndefined();
  });

  it("stops the old account's in-flight writer before restoring a different account", async () => {
    resetSyncAvailability();
    vi.stubGlobal("location", { origin: "http://app.test" });
    let started = false;
    let stopped = false;
    vi.stubGlobal("fetch", async (_input: string | URL, init?: RequestInit) => {
      started = true;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => { stopped = true; reject(new DOMException("aborted", "AbortError")); });
      });
    });
    try {
      await db().profile.add({ city: "Account A", createdAt: T });
      await db().syncState.put({ key: "default", lastPulledAt: 0, accountId: "acc-a" });
      const oldWriter = syncNow();
      await vi.waitFor(() => expect(started).toBe(true));
      await importBackup(new File([JSON.stringify({
        app: "mibebe", version: 3, exportedAt: T, pin: null, account: "acc-b",
        tables: { ...v2Tables(), sleepEntries: [], favoriteNames: [],
          profile: [{ id: 1, city: "Account B", createdAt: T }] },
      })], "account-b.json"), async () => {
        expect(stopped).toBe(true);
        return true;
      });
      await oldWriter;
      expect(stopped).toBe(true);
      expect((await db().profile.toArray())[0]?.city).toBe("Account B");
      expect((await db().syncState.get("default"))?.accountId).toBe("acc-b");
    } finally {
      vi.unstubAllGlobals();
      resetSyncAvailability();
    }
  });
});

describe("older and incompatible files", () => {
  it("accepts a v2 file without the newer stores, and clears them", async () => {
    await populate();
    const parsed = JSON.parse(await (await exportBackup()).text());
    parsed.version = 2;
    delete parsed.account;
    delete parsed.tables.sleepEntries;
    delete parsed.tables.favoriteNames;
    delete parsed.tables.conflicts;
    const file = new File([JSON.stringify(parsed)], "v2.json");

    await importBackup(file, confirmRestore);

    expect(await db().profile.count()).toBe(1);
    expect(await db().sleepEntries.count()).toBe(0);
    expect(await db().favoriteNames.count()).toBe(0);
  });

  it.each([
    ["not JSON", "{oops", /no es una copia de seguridad válida/],
    ["another app", JSON.stringify({ app: "other", version: 2, tables: v2Tables() }), /no es una copia de seguridad válida/],
    ["a newer version", JSON.stringify({ app: "mibebe", version: BACKUP_VERSION + 1, tables: {} }), /versión más nueva/],
    ["a table that is not an array", JSON.stringify({ app: "mibebe", version: 2, tables: { ...v2Tables(), profile: {} } }), /copia está incompleta/],
    [
      "a photo that is a remote URL",
      JSON.stringify({
        app: "mibebe",
        version: 2,
        tables: { ...v2Tables(), photoEntries: [{ id: 1, week: 1, createdAt: T, blob: "https://example.test/x.jpg" }] },
      }),
      /Una de las fotos del archivo está dañada/,
    ],
    [
      "a photo that is not an image",
      JSON.stringify({
        app: "mibebe",
        version: 2,
        tables: { ...v2Tables(), carnePhotos: [{ id: 1, createdAt: T, blob: `data:text/html;base64,${btoa("<b>")}` }] },
      }),
      /Una de las fotos del archivo está dañada/,
    ],
  ] as const)("refuses %s and leaves the device untouched", async (_label, text, message) => {
    await populate();
    const before = await counts();
    const restore = importBackup(new File([text], "bad.json"), confirmRestore);
    await expect(restore).rejects.toBeInstanceOf(BackupError);
    await expect(restore).rejects.toThrow(message);
    expect(await counts()).toEqual(before);
  });

  it("names the newer-version problem instead of blaming the file", () => {
    expect(() =>
      validateBackup({ app: "mibebe", version: BACKUP_VERSION + 1, tables: {} }),
    ).toThrow(/versión más nueva/);
  });
});


describe("restore keeps the original data when PIN storage refuses a write", () => {
  for (const failingKey of ["mibebe.pin.salt", "mibebe.pin.verifier"]) {
    it("rolls back a failure on " + failingKey, async () => {
      await setPin("123456");
      await db().profile.add({ city: "Original", createdAt: 1 });
      const originalPin = exportPinMaterial();
      const backup = JSON.parse(await (await exportBackup()).text());
      backup.tables.profile[0].city = "Replacement";
      // Different valid PIN material guarantees both storage writes are tried.
      await setPin("654321");
      backup.pin = exportPinMaterial();
      const { importPinMaterial, unlock } = await import("@/lib/crypto");
      importPinMaterial(originalPin);
      const storage = localStorage;
      const originalSet = storage.setItem.bind(storage);
      let failOnce = true;
      vi.spyOn(storage, "setItem").mockImplementation((key, value) => {
        if (key === failingKey && failOnce) { failOnce = false; throw new DOMException("Storage full", "QuotaExceededError"); }
        originalSet(key, value);
      });
      await expect(importBackup(new File([JSON.stringify(backup)], "backup.json"), confirmRestore))
        .rejects.toThrow(/Se conservaron los datos del teléfono/);
      expect(failOnce).toBe(false);
      expect((await db().profile.toArray())[0]?.city).toBe("Original");
      expect(exportPinMaterial()).toEqual(originalPin);
      expect(await unlock("123456")).toBe(true);
      expect(await unlock("654321")).toBe(false);
      vi.restoreAllMocks();
    });
  }
});
