import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { db, wipeAllData } from "@/lib/db";
import { exportBackup, importBackup } from "@/lib/backup";
import { isTrackingPaused, pausePatch } from "@/lib/pausa/state";
import { setTrackingPaused } from "@/lib/pausa/client";
import { resetSyncAvailability, syncNow } from "@/lib/sync/client";
import { pullRecords, pushRecords, type StoredRecord, type SyncBackend } from "@/lib/server/sync";
import { PullQuerySchema, PushBatchSchema, partitionRecords } from "@/lib/sync/protocol";

// Piece 0.13 — the pause is one optional field on the profile row. These run
// the real Dexie (fake-indexeddb), the real sync client against the real
// server rules (same harness as syncClient.test.ts), and the real backup.

const USER = "user-pause-test";
const T = Date.UTC(2026, 8, 1);

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(k: string) { return this.map.get(k) ?? null; }
  setItem(k: string, v: string) { this.map.set(k, String(v)); }
  removeItem(k: string) { this.map.delete(k); }
}

function memoryBackend(): SyncBackend & { rows: Map<string, StoredRecord> } {
  const rows = new Map<string, StoredRecord>();
  const key = (u: string, s: string, r: string) => `${u}|${s}|${r}`;
  return {
    rows,
    async getMany(userId, keys) {
      return keys
        .map((k) => rows.get(key(userId, k.store, k.recordId)))
        .filter((r): r is StoredRecord => r !== undefined);
    },
    async upsertMany(records) {
      for (const record of records) {
        const k = key(record.userId, record.store, record.recordId);
        const existing = rows.get(k);
        if (existing && existing.updatedAt >= record.updatedAt) continue;
        rows.set(k, {
          ...record,
          serverUpdatedAt: existing
            ? Math.max(record.serverUpdatedAt, existing.serverUpdatedAt + 1)
            : record.serverUpdatedAt,
        });
      }
    },
    async page(userId, from, limit) {
      return [...rows.values()]
        .filter((r) => r.userId === userId && r.serverUpdatedAt >= from.serverUpdatedAt)
        .sort((a, b) => a.serverUpdatedAt - b.serverUpdatedAt || a.recordId.localeCompare(b.recordId))
        .slice(0, limit);
    },
  };
}

let backend: ReturnType<typeof memoryBackend>;

beforeEach(() => {
  Object.defineProperty(globalThis, "localStorage", { value: new MemoryStorage(), configurable: true });
  backend = memoryBackend();
  resetSyncAvailability();
  vi.stubGlobal("location", { origin: "http://app.test" });
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://app.test");
    // Only the sync route exists here; the snapshot publish and push are
    // best-effort follow-ups that must not affect the stored pause.
    if (!url.pathname.startsWith("/api/v1/sync")) return new Response(null, { status: 404 });
    if (init?.method === "POST") {
      const body = PushBatchSchema.parse(JSON.parse(String(init.body)));
      const { valid, rejected } = partitionRecords(body.records);
      const result = await pushRecords(backend, USER, valid, Date.now());
      return Response.json({ ...result, results: [...result.results, ...rejected] });
    }
    const query = PullQuerySchema.parse({
      since: url.searchParams.get("since") ?? 0,
      limit: url.searchParams.get("limit") ?? undefined,
      cursor: url.searchParams.get("cursor") ?? undefined,
    });
    return Response.json(await pullRecords(backend, USER, query, Date.now()));
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function profile() {
  return (await db().profile.toArray())[0]!;
}

describe("the pause on the profile row", () => {
  it("is stored, survives reopening the database, and resumes to an explicit null", async () => {
    await db().profile.add({ city: "Asunción", createdAt: T });

    expect(await setTrackingPaused(true)).toBe(true);
    expect(typeof (await profile()).pausedAt).toBe("number");

    db().close();
    await db().open();
    expect(isTrackingPaused(await profile())).toBe(true);

    expect(await setTrackingPaused(false)).toBe(true);
    expect((await profile()).pausedAt).toBeNull();
    expect(isTrackingPaused(await profile())).toBe(false);
    // Nothing else on the row moved, and no second row appeared.
    expect((await profile()).city).toBe("Asunción");
    expect(await db().profile.count()).toBe(1);
  });

  it("does not create a profile to pause", async () => {
    expect(await setTrackingPaused(true)).toBe(false);
    expect(await db().profile.count()).toBe(0);
  });

  it("marks the row for sync like any other profile change", async () => {
    await db().profile.add({ city: "Asunción", createdAt: T });
    await setTrackingPaused(true);
    expect((await profile()).dirty).toBe(1);
  });
});

describe("the pause rides sync to her other phone", () => {
  it("is in the pushed envelope when paused, and as null when resumed", async () => {
    await db().profile.add({ city: "Asunción", createdAt: T });
    const row = await profile();
    await db().profile.update(row.id!, pausePatch(true, T + 1));
    expect((await syncNow()).outcome).toBe("ok");
    expect(backend.rows.get(`${USER}|profile|${row.uid}`)?.payload).toMatchObject({ pausedAt: T + 1 });

    await db().profile.update(row.id!, pausePatch(false));
    expect((await syncNow()).outcome).toBe("ok");
    const payload = backend.rows.get(`${USER}|profile|${row.uid}`)?.payload as Record<string, unknown>;
    expect(payload).toHaveProperty("pausedAt", null);
  });

  it("pausing on one phone pauses this one after sync, and resuming resumes it", async () => {
    await db().profile.add({ city: "Asunción", createdAt: T });
    expect((await syncNow()).outcome).toBe("ok");
    const row = await profile();

    // The other phone pauses.
    await pushRecords(backend, USER, [{
      store: "profile", recordId: row.uid!, updatedAt: Date.now() + 1000, deletedAt: null,
      payload: { city: "Asunción", createdAt: T, pausedAt: T + 5 },
    }], Date.now());
    expect((await syncNow()).outcome).toBe("ok");
    expect(isTrackingPaused(await profile())).toBe(true);

    // …and resumes.
    await pushRecords(backend, USER, [{
      store: "profile", recordId: row.uid!, updatedAt: Date.now() + 2000, deletedAt: null,
      payload: { city: "Asunción", createdAt: T, pausedAt: null },
    }], Date.now());
    expect((await syncNow()).outcome).toBe("ok");
    expect(isTrackingPaused(await profile())).toBe(false);
  });
});

describe("the pause rides the backup file", () => {
  it("export → wipe → import keeps the pause", async () => {
    await db().profile.add({ city: "Asunción", createdAt: T, pausedAt: T + 7 });
    const file = new File([await (await exportBackup()).text()], "mibebe-backup.json", { type: "application/json" });
    expect(JSON.parse(await file.text()).tables.profile[0].pausedAt).toBe(T + 7);

    await wipeAllData();
    await importBackup(file);

    expect((await profile()).pausedAt).toBe(T + 7);
    expect(isTrackingPaused(await profile())).toBe(true);
  });

  it("a resumed state (null) also survives a restore", async () => {
    await db().profile.add({ city: "Asunción", createdAt: T, pausedAt: null });
    const file = new File([await (await exportBackup()).text()], "mibebe-backup.json", { type: "application/json" });
    await wipeAllData();
    await importBackup(file);
    expect((await profile()).pausedAt).toBeNull();
  });
});
