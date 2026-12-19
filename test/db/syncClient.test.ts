import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { db, notDeleted, wipeAllData } from "@/lib/db";
import { encryptNote, setPin } from "@/lib/crypto";
import { removePinSafely } from "@/lib/journal/pinRemoval";
import { resetSyncAvailability, syncNow } from "@/lib/sync/client";
import { exportCompleteness } from "@/lib/sync/status";
import { pullRecords, pushRecords, type StoredRecord, type SyncBackend } from "@/lib/server/sync";
import { MAX_PAYLOAD_BYTES, PullQuerySchema, PushBatchSchema, partitionRecords } from "@/lib/sync/protocol";

// The REAL device half of sync (lib/sync/client.ts) against the REAL server
// rules (lib/server/sync.ts), with a fetch that routes between them and a Map
// standing in for MySQL (same conditional last-write-wins as the SQL upsert).
//
// N7: a pulled record used to come out of `put` marked dirty, was echoed back
// on the next sync, and `markClean` then re-stamped its `updatedAt` to "now".
// A newer edit that another phone made offline — older than "now", newer than
// the copy here — then lost last-write-wins on this device and never showed.

const USER = "user-sync-test";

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
let pushedRecords: number;
// The server's clock. It follows `Date.now` (and its mocks) unless a test sets
// the phone's clock wrong on purpose (0.9) and keeps the server on `realNow`,
// captured before any `vi.spyOn(Date, "now")` replaces it.
const realNow = Date.now;
let serverNow: () => number;

beforeEach(() => {
  backend = memoryBackend();
  pushedRecords = 0;
  serverNow = () => Date.now();
  resetSyncAvailability();
  vi.stubGlobal("location", { origin: "http://app.test" });
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://app.test");
    if (init?.method === "POST") {
      // Same steps as app/api/v1/sync/route.ts (N3: per-record judgement).
      const body = PushBatchSchema.parse(JSON.parse(String(init.body)));
      pushedRecords += body.records.length;
      const { valid, rejected } = partitionRecords(body.records);
      const result = await pushRecords(backend, USER, valid, serverNow());
      return Response.json({ ...result, results: [...result.results, ...rejected] });
    }
    const query = PullQuerySchema.parse({
      since: url.searchParams.get("since") ?? 0,
      limit: url.searchParams.get("limit") ?? undefined,
      cursor: url.searchParams.get("cursor") ?? undefined,
    });
    return Response.json(await pullRecords(backend, USER, query, serverNow()));
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("PIN removal across phones", () => {
  async function convertOnA() {
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    });
    const pin = String(crypto.getRandomValues(new Uint32Array(1))[0]! % 1_000_000).padStart(6, "0");
    await setPin(pin);
    const at = Date.now() - 100_000;
    for (const uid of ["gone", "live"]) {
      await db().journalEntries.add({
        uid, updatedAt: at, week: 10, symptoms: [], createdAt: at,
        note: await encryptNote(uid), noteEncrypted: true,
      });
    }
    expect((await syncNow()).outcome).toBe("ok");
    // B deletes one note while A is offline. The server has never seen its text.
    await pushRecords(backend, USER, [{
      store: "journalEntries", recordId: "gone", updatedAt: at + 1000, deletedAt: at + 1000, payload: null,
    }], Date.now());
    expect(await removePinSafely(pin)).toEqual({ ok: true, decrypted: 2 });
    const posted: { recordId: string; payload: Record<string, unknown> | null }[] = [];
    const server = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") posted.push(...JSON.parse(String(init.body)).records);
      return server(url, init);
    });
    return { at, posted };
  }

  it("ordinary push failure still sends conversions", async () => {
    const { posted } = await convertOnA();
    const weight = await db().weightEntries.add({ date: 1, kg: 60 });
    const server = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        const { records } = JSON.parse(String(init.body));
        if (records.some((row: { store: string }) => row.store === "weightEntries")) {
          return new Response(null, { status: 503 });
        }
      }
      return server(url, init);
    });
    expect((await syncNow()).outcome).toBe("error");
    expect((await db().syncState.get("default"))?.lastError).toContain("503");
    expect((await db().weightEntries.get(weight))?.dirty).toBe(1);
    expect(posted.map((row) => row.recordId)).toEqual(["live"]);
    expect(backend.rows.get(`${USER}|journalEntries|live`)?.payload?.note).toBe("live");
    expect((await db().journalEntries.get({ uid: "live" }))?.dirty).toBe(0);
    expect((await syncNow()).outcome).toBe("error");
    expect(posted).toHaveLength(1);
  });

  it("newer remote text keeps the converted plaintext as a conflict", async () => {
    const { posted, at } = await convertOnA();
    const remoteAt = at + 2000;
    expect(remoteAt).toBeLessThan((await db().journalEntries.get({ uid: "live" }))!.updatedAt!);
    await pushRecords(backend, USER, [{
      store: "journalEntries", recordId: "live", updatedAt: remoteAt, deletedAt: null,
      payload: { week: 11, symptoms: [], createdAt: at, note: "other phone" },
    }], Date.now());
    expect(await syncNow()).toMatchObject({ outcome: "ok", conflicts: 1 });
    expect(posted).toHaveLength(0);
    expect(backend.rows.get(`${USER}|journalEntries|live`)?.payload?.note).toBe("other phone");
    expect(await db().journalEntries.get({ uid: "live" })).toMatchObject({ note: "other phone", dirty: 0 });
    const [conflict] = await db().conflicts.toArray();
    expect(conflict).toMatchObject({ recordId: "live", resolved: 0, localUpdatedAt: at, remoteUpdatedAt: remoteAt });
    expect(conflict?.localPayload).toEqual({
      week: 10, symptoms: [], createdAt: at, note: "live", noteEncrypted: false,
    });
  });

  it("a user edit after conversion follows ordinary last-write-wins", async () => {
    const { posted } = await convertOnA();
    // B deleted this entry, then A edited it herself after removing the PIN.
    const row = await db().journalEntries.get({ uid: "gone" });
    const editedAt = row!.updatedAt! + 1000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(editedAt);
    try {
      await db().journalEntries.update(row!.id!, { note: "edited on A" });
      expect((await syncNow()).outcome).toBe("ok");
      expect(posted.map((item) => item.recordId)).toEqual(["gone", "live"]);
      expect(backend.rows.get(`${USER}|journalEntries|gone`)).toMatchObject({
        updatedAt: editedAt, deletedAt: null, payload: { note: "edited on A" },
      });
      expect(await db().conflicts.count()).toBe(0);
      expect(await db().journalEntries.get(row!.id!)).not.toHaveProperty("pinConversion");
    } finally {
      clock.mockRestore();
    }
  });

  it("PIN removal respects B's deletion", async () => {
    const { posted, at } = await convertOnA();
    expect((await syncNow()).outcome).toBe("ok");
    expect.soft(posted.some((row) => row.recordId === "gone" && row.payload !== null)).toBe(false);
    expect.soft(backend.rows.get(`${USER}|journalEntries|gone`)?.deletedAt).toBe(at + 1000);
    expect.soft(notDeleted(await db().journalEntries.toArray()).map((row) => row.uid)).toEqual(["live"]);
    expect(await db().conflicts.count()).toBe(0);
    expect(posted.find((row) => row.recordId === "live")?.payload).toEqual({
      week: 10, symptoms: [], createdAt: at, note: "live", noteEncrypted: false,
    });
    // Read the same account into a separate, empty IndexedDB on B.
    await wipeAllData();
    expect((await syncNow()).outcome).toBe("ok");
    expect(notDeleted(await db().journalEntries.toArray()).map((row) => row.note)).toEqual(["live"]);
  });

  it("failed pull leaves PIN conversions private until retry", async () => {
    const { posted } = await convertOnA();
    const server = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method !== "POST" && !new URL(url, "http://app.test").searchParams.has("limit")) {
        return new Response(null, { status: 503 });
      }
      return server(url, init);
    });
    expect((await syncNow()).outcome).toBe("error");
    expect(posted).toHaveLength(0);
    expect(await db().journalEntries.where("dirty").equals(1).count()).toBe(2);
    vi.stubGlobal("fetch", server);
    expect((await syncNow()).outcome).toBe("ok");
    expect(posted.map((row) => row.recordId)).toEqual(["live"]);
  });

  it("a newer withheld update still receives the surviving text", async () => {
    const { posted, at } = await convertOnA();
    await pushRecords(backend, USER, [{
      store: "journalEntries", recordId: "live", updatedAt: at + 2000, deletedAt: null,
      payload: { week: 11, symptoms: [], createdAt: at, noteEncrypted: true, noteWithheld: true },
    }], Date.now());
    expect((await syncNow()).outcome).toBe("ok");
    expect(posted.find((row) => row.recordId === "live")?.payload).toEqual({
      week: 11, symptoms: [], createdAt: at, note: "live", noteEncrypted: false,
    });
  });
});

/** What another phone does: push its own edit with its own timestamp. */
async function otherDevicePushes(updatedAt: number, kg: number): Promise<void> {
  await pushRecords(
    backend,
    USER,
    [{ store: "weightEntries", recordId: "w1", updatedAt, deletedAt: null, payload: { date: 1, kg } }],
    Date.now(),
  );
}

describe("pulled records stay clean (N7)", () => {
  it("a pulled UPDATE over a clean row is not dirty and is not echoed back", async () => {
    const t1 = Date.now() - 100_000;
    await otherDevicePushes(t1, 60);
    await syncNow(); // insert
    await otherDevicePushes(t1 + 10, 61);
    await syncNow(); // update via put over the clean row

    const row = await db().weightEntries.where("uid").equals("w1").first();
    expect(row?.kg).toBe(61);
    expect(row?.dirty).toBe(0);
    expect(row?.updatedAt).toBe(t1 + 10);

    pushedRecords = 0;
    await syncNow();
    expect(pushedRecords).toBe(0);
    expect((await db().weightEntries.where("uid").equals("w1").first())?.updatedAt).toBe(t1 + 10);
  });

  it("a push does not move the local updatedAt past the server's", async () => {
    await db().weightEntries.add({ uid: "mine", date: 2, kg: 70 } as never);
    const written = (await db().weightEntries.where("uid").equals("mine").first())!.updatedAt;
    await syncNow();
    const row = await db().weightEntries.where("uid").equals("mine").first();
    expect(row?.dirty).toBe(0);
    expect(row?.updatedAt).toBe(written);
  });

  it("a newer edit made offline on another phone wins over this phone's older, already-pushed edit", async () => {
    const clock = vi.spyOn(Date, "now");
    try {
      clock.mockReturnValue(1_000_000_000_000);
      await otherDevicePushes(999_999_000_000, 60);
      await syncNow();

      // 10:00 — this phone edits and pushes straight away.
      clock.mockReturnValue(1_000_000_100_000);
      const row = (await db().weightEntries.where("uid").equals("w1").first())!;
      await db().weightEntries.update(row.id!, { kg: 61 });
      clock.mockReturnValue(1_000_000_200_000);
      await syncNow();

      // 10:01 — the other phone, offline, edits too; it reconnects at 11:00.
      clock.mockReturnValue(1_000_003_600_000);
      await otherDevicePushes(1_000_000_150_000, 65);
      await syncNow();

      const after = await db().weightEntries.where("uid").equals("w1").first();
      expect(backend.rows.get(`${USER}|weightEntries|w1`)?.payload).toMatchObject({ kg: 65 });
      expect(after?.kg).toBe(65);
    } finally {
      clock.mockRestore();
    }
  });

  it("a local edit is still stamped and pushed", async () => {
    const t1 = Date.now() - 100_000;
    await otherDevicePushes(t1, 60);
    await syncNow();
    const row = (await db().weightEntries.where("uid").equals("w1").first())!;
    await db().weightEntries.update(row.id!, { kg: 61 });
    const edited = await db().weightEntries.get(row.id!);
    expect(edited?.dirty).toBe(1);
    expect(edited!.updatedAt).toBeGreaterThan(t1);

    await syncNow();
    expect(backend.rows.get(`${USER}|weightEntries|w1`)?.payload).toMatchObject({ kg: 61 });
  });
});

describe("N3 — one bad record does not stop sync", () => {
  it("a row the v5 upgrade left at updatedAt 0 is pushed (as 1) and marked clean", async () => {
    await db().weightEntries.add({ uid: "pre-v5", date: 3, kg: 58, updatedAt: 0, dirty: 1, deletedAt: null } as never);
    expect((await syncNow()).outcome).toBe("ok");
    expect(backend.rows.get(`${USER}|weightEntries|pre-v5`)?.updatedAt).toBe(1);
    expect((await db().weightEntries.where("uid").equals("pre-v5").first())?.dirty).toBe(0);
  });

  it("a record the server rejects does not stop the rest, or the pull", async () => {
    await otherDevicePushes(Date.now() - 1000, 60); // something waiting to be pulled
    await db().journalEntries.add({ uid: "too-big", week: 1, symptoms: [], note: "x".repeat(70_000), createdAt: 5 } as never);
    await db().weightEntries.add({ uid: "fine", date: 4, kg: 59 } as never);

    await syncNow();

    expect(backend.rows.has(`${USER}|weightEntries|fine`)).toBe(true);
    expect(backend.rows.has(`${USER}|journalEntries|too-big`)).toBe(false);
    expect((await db().weightEntries.where("uid").equals("w1").first())?.kg).toBe(60);
  });
});

describe("the account cannot change during a sync", () => {
  it("carries the probed account on every real pull", async () => {
    const server = globalThis.fetch;
    const headers: (string | null)[] = [];
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://app.test");
      if (!init?.method && url.searchParams.get("since") !== String(Number.MAX_SAFE_INTEGER)) {
        headers.push(new Headers(init?.headers).get("x-mibebe-account"));
      }
      return server(input, init);
    });
    expect((await syncNow()).outcome).toBe("ok");
    expect(headers).toEqual([USER]);
  });

  it("refuses another account's response before records, epoch or cursor changes", async () => {
    await db().profile.add({ city: "Original", updatedAt: 10, createdAt: 1 });
    await db().syncState.put({ key: "default", accountId: USER, lastPulledAt: 500, epoch: 3 });
    const server = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://app.test");
      if (init?.method === "POST" || url.searchParams.get("since") === String(Number.MAX_SAFE_INTEGER)) return server(input, init);
      return Response.json({ accountId: "other-user", epoch: 99, records: [{
        store: "profile", recordId: "singleton", updatedAt: Date.now(),
        serverUpdatedAt: 999, deletedAt: null, payload: { city: "Other person's pregnancy" },
      }] });
    });

    expect((await syncNow()).outcome).toBe("account-mismatch");
    expect((await db().profile.toArray())[0]?.city).toBe("Original");
    expect(await db().conflicts.count()).toBe(0);
    expect(await db().syncState.get("default")).toMatchObject({ accountId: USER, lastPulledAt: 500, epoch: 3 });
  });

  it("does not pull after the server refuses a push for a changed session", async () => {
    await db().weightEntries.add({ date: 1, kg: 60 } as never);
    const server = globalThis.fetch;
    let realPulls = 0;
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://app.test");
      if (init?.method === "POST") return Response.json({ error: "otra cuenta" }, { status: 409 });
      if (url.searchParams.get("since") !== String(Number.MAX_SAFE_INTEGER)) realPulls += 1;
      return server(input, init);
    });
    expect((await syncNow()).outcome).toBe("account-mismatch");
    expect(realPulls).toBe(0);
    expect((await db().weightEntries.toArray())[0]?.dirty).toBe(1);
  });

  it("does not mark local edits clean when a push response names another account", async () => {
    await db().weightEntries.add({ date: 1, kg: 60 } as never);
    const server = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const result = await server(input, init);
      if (init?.method !== "POST") return result;
      return Response.json({ ...(await result.json()), accountId: "other-user" });
    });
    expect((await syncNow()).outcome).toBe("account-mismatch");
    expect((await db().weightEntries.toArray())[0]?.dirty).toBe(1);
  });

  it("checks identity again on later pull pages", async () => {
    const server = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://app.test");
      if (url.searchParams.get("since") === String(Number.MAX_SAFE_INTEGER)) return server(input, init);
      if (url.searchParams.has("cursor")) return Response.json({ accountId: "other-user", records: [{
        store: "journalEntries", recordId: "other-note", updatedAt: 10,
        serverUpdatedAt: 10, deletedAt: null, payload: { note: "Another person's note" },
      }] });
      return Response.json({ accountId: USER, nextCursor: "next-page", records: [{
        store: "weightEntries", recordId: "mine", updatedAt: 5,
        serverUpdatedAt: 5, deletedAt: null, payload: { date: 1, kg: 60 },
      }] });
    });
    expect((await syncNow()).outcome).toBe("account-mismatch");
    expect(await db().journalEntries.count()).toBe(0);
    expect((await db().weightEntries.toArray())[0]?.kg).toBe(60);
  });
});

describe("explicit backup joins an in-flight synchronization", () => {
  it("waits for remote-only records instead of accepting a busy result as complete", async () => {
    await otherDevicePushes(Date.now() - 1000, 62);
    const server = globalThis.fetch;
    let release!: () => void;
    const delay = new Promise<void>(resolve => { release = resolve; });
    let observed!: () => void;
    const blocked = new Promise<void>(resolve => { observed = resolve; });
    let firstRequest = true;
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      if (firstRequest) { firstRequest = false; observed(); await delay; }
      return server(input, init);
    });
    const background = syncNow();
    await blocked;
    const explicit = syncNow({ waitForRunning: true });
    expect((await syncNow()).outcome).toBe("busy");
    release();
    expect((await background).outcome).toBe("ok");
    expect((await explicit).outcome).toBe("ok");
    expect((await db().weightEntries.where("uid").equals("w1").first())?.kg).toBe(62);
  });
});

describe("bounded pulls never confirm an incomplete account copy", () => {
  function paginatedFixture(total: number): number[] {
    const server = globalThis.fetch;
    const visited: number[] = [];
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://app.test");
      if (init?.method === "POST" || url.searchParams.get("since") === String(Number.MAX_SAFE_INTEGER)) return server(input, init);
      // One synthetic record per page exercises the real bound without
      // manufacturing 25,000 health records. Spacing exceeds pull overlap.
      const since = Number(url.searchParams.get("since"));
      const index = url.searchParams.has("cursor")
        ? Number(url.searchParams.get("cursor"))
        : Math.max(0, Math.ceil(since / 60_000) - 1);
      visited.push(index);
      return Response.json({ accountId: USER,
        ...(index + 1 < total ? { nextCursor: String(index + 1) } : {}),
        records: [{
          store: "weightEntries", recordId: `page-${index}`, updatedAt: (index + 1) * 60_000,
          serverUpdatedAt: (index + 1) * 60_000, deletedAt: null, payload: { date: index + 1, kg: 60 },
        }],
      });
    });
    return visited;
  }

  it("retains 50 fetched pages and progress, refuses completeness, then finishes page51 on retry", async () => {
    await db().syncState.put({ key: "default", accountId: USER, lastPulledAt: 0, lastSyncAt: 987 });
    const visited = paginatedFixture(51);
    const first = await syncNow();
    expect(first.outcome).toBe("error");
    expect(exportCompleteness(first.outcome)).toBe("local-only");
    expect(visited).toEqual(Array.from({ length: 50 }, (_, index) => index));
    expect(await db().weightEntries.count()).toBe(50);
    expect(await db().weightEntries.where("uid").equals("page-50").first()).toBeUndefined();
    expect(await db().syncState.get("default")).toMatchObject({
      lastPulledAt: 3_000_000, lastSyncAt: 987, lastError: expect.stringContaining("incompleta"),
    });
    expect((await db().weightEntries.where("uid").equals("page-49").first())?.dirty).toBe(0);

    const second = await syncNow();
    expect(second.outcome).toBe("ok");
    expect(exportCompleteness(second.outcome)).toBe("complete");
    expect(visited.slice(50)).toEqual([49, 50]);
    expect(await db().weightEntries.count()).toBe(51);
    const state = await db().syncState.get("default");
    expect(state?.lastPulledAt).toBe(3_060_000);
    expect(state?.lastSyncAt).toBeGreaterThan(987);
    expect(state?.lastError).toBeUndefined();
  });

  it("accepts exactly50 pages only when the final page has no continuation", async () => {
    const visited = paginatedFixture(50);
    const result = await syncNow();
    expect(result.outcome).toBe("ok");
    expect(exportCompleteness(result.outcome)).toBe("complete");
    expect(visited).toHaveLength(50);
    expect(await db().weightEntries.count()).toBe(50);
    expect((await db().syncState.get("default"))?.lastSyncAt).toBeGreaterThan(0);
  });

  it.each([["same", "same"], ["first", "second", "first"]])("stops repeating or cyclic cursors without confirming success: %j", async (...cursors: string[]) => {
    await db().syncState.put({ key: "default", accountId: USER, lastPulledAt: 0, lastSyncAt: 987 });
    const server = globalThis.fetch;
    let pages = 0;
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://app.test");
      if (init?.method === "POST" || url.searchParams.get("since") === String(Number.MAX_SAFE_INTEGER)) return server(input, init);
      const index = pages++;
      return Response.json({ accountId: USER, nextCursor: cursors[index % cursors.length], records: [{
        store: "weightEntries", recordId: `repeat-${index}`, updatedAt: (index + 1) * 60_000,
        serverUpdatedAt: (index + 1) * 60_000, deletedAt: null, payload: { date: index + 1, kg: 60 },
      }] });
    });
    const result = await syncNow();
    expect(result.outcome).toBe("error");
    expect(exportCompleteness(result.outcome)).toBe("local-only");
    expect(pages).toBe(cursors.length);
    expect(await db().weightEntries.count()).toBe(cursors.length);
    expect(await db().syncState.get("default")).toMatchObject({
      lastPulledAt: cursors.length * 60_000, lastSyncAt: 987, lastError: expect.stringContaining("incompleta"),
    });
  });
});

// ---------------------------------------------------------------------------
// 0.9 — sync leaves nothing behind (A14, A15)
// ---------------------------------------------------------------------------

/** Wrap the fake server so the first POST waits until the test releases it. */
function holdFirstPush() {
  const server = globalThis.fetch;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let reached!: () => void;
  const arrived = new Promise<void>((resolve) => { reached = resolve; });
  let held = false;
  const calls = { posts: 0, pulls: 0 };
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://app.test");
    if (init?.method === "POST") {
      calls.posts += 1;
      if (!held) { held = true; reached(); await gate; }
    } else if (url.searchParams.get("since") !== String(Number.MAX_SAFE_INTEGER)) {
      calls.pulls += 1;
    }
    return server(input, init);
  });
  return { arrived, release, calls };
}

describe("an edit made during a running sync (A14)", () => {
  it("is on the server after the run settles, with no further trigger", async () => {
    const id = await db().weightEntries.add({ uid: "w-edit", date: 1, kg: 60 } as never);
    const hold = holdFirstPush();
    const run = syncNow();
    await hold.arrived;
    // While the push is in flight: one edit to the row being sent, one new row.
    const before = (await db().weightEntries.get(id))!.updatedAt!;
    const clock = vi.spyOn(Date, "now").mockReturnValue(before + 5);
    try {
      await db().weightEntries.update(id, { kg: 61 });
      await db().weightEntries.add({ uid: "w-new", date: 2, kg: 62 } as never);
    } finally {
      clock.mockRestore();
    }
    hold.release();
    expect((await run).outcome).toBe("ok");

    expect(backend.rows.get(`${USER}|weightEntries|w-edit`)?.payload).toMatchObject({ kg: 61 });
    expect(backend.rows.get(`${USER}|weightEntries|w-new`)?.payload).toMatchObject({ kg: 62 });
    expect(await db().weightEntries.where("dirty").equals(1).count()).toBe(0);
    expect(hold.calls.posts).toBe(2); // exactly one more pass
  });

  it("does not start another pass when nothing changed while it ran (opposite failure)", async () => {
    await db().weightEntries.add({ uid: "w-once", date: 1, kg: 60 } as never);
    const hold = holdFirstPush();
    const run = syncNow();
    await hold.arrived;
    hold.release();
    expect((await run).outcome).toBe("ok");
    expect(hold.calls).toEqual({ posts: 1, pulls: 1 });
  });

  it("a record refused again is not a change, so a partial sync does not loop", async () => {
    await db().journalEntries.add({ uid: "huge", week: 1, symptoms: [], note: "x".repeat(70_000), createdAt: 5 } as never);
    await db().weightEntries.add({ uid: "fine", date: 4, kg: 59 } as never);
    const hold = holdFirstPush();
    const run = syncNow();
    await hold.arrived;
    hold.release();
    expect((await run).outcome).toBe("partial");
    expect(hold.calls).toEqual({ posts: 1, pulls: 1 });
    expect((await syncNow()).outcome).toBe("partial");
    expect(hold.calls).toEqual({ posts: 1, pulls: 2 }); // nothing left to send, no loop
  });
});

describe("rejected records make the sync partial (A15)", () => {
  it("a 200 with one rejected record gives partial, count 1 and the reason kind; the rest are clean", async () => {
    const future = Date.now() + 2 * 24 * 60 * 60 * 1000;
    await db().weightEntries.add({ uid: "ahead", date: 1, kg: 60, updatedAt: future, dirty: 1, deletedAt: null } as never);
    await db().weightEntries.add({ uid: "fine-1", date: 2, kg: 61 } as never);
    await db().weightEntries.add({ uid: "fine-2", date: 3, kg: 62 } as never);

    const summary = await syncNow();
    expect(summary).toMatchObject({ outcome: "partial", pushed: 2, rejected: { count: 1, byKind: { clock: 1 } } });
    expect(exportCompleteness(summary.outcome)).toBe("partial");
    expect((await db().weightEntries.where("uid").equals("fine-1").first())?.dirty).toBe(0);
    expect((await db().weightEntries.where("uid").equals("fine-2").first())?.dirty).toBe(0);
    // Not deleted, not re-stamped: it waits for her next edit.
    expect(await db().weightEntries.where("uid").equals("ahead").first()).toMatchObject({ dirty: 1, updatedAt: future, kg: 60 });
    expect(await db().syncState.get("default")).toMatchObject({
      rejected: { count: 1, byKind: { clock: 1 } }, lastError: undefined,
    });
  });

  it("a clean sync clears the count again (opposite failure)", async () => {
    const future = Date.now() + 2 * 24 * 60 * 60 * 1000;
    const id = await db().weightEntries.add({ uid: "ahead", date: 1, kg: 60, updatedAt: future, dirty: 1, deletedAt: null } as never);
    expect((await syncNow()).outcome).toBe("partial");
    await db().weightEntries.update(id, { kg: 60.5 }); // her next edit, clock now right
    const summary = await syncNow();
    expect(summary.outcome).toBe("ok");
    expect(summary.rejected).toBeUndefined();
    expect(exportCompleteness(summary.outcome)).toBe("complete");
    expect(await db().syncState.get("default")).not.toHaveProperty("rejected");
  });

  it("an old-shape response with no reason kind still parses", async () => {
    const server = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      if (init?.method !== "POST") return server(input, init);
      const { records } = JSON.parse(String(init.body)) as { records: { store: string; recordId: string }[] };
      // Exactly what a server built before 0.9 answers: `reason`, no `reasonKind`.
      return Response.json({
        serverTime: Date.now(), accountId: USER,
        results: records.map((r, i) => ({
          store: r.store, recordId: r.recordId, outcome: "rejected",
          reason: i === 0 ? "la fecha del dispositivo está muy adelantada" : "registro inválido",
        })),
      });
    });
    await db().weightEntries.add({ uid: "a", date: 1, kg: 60 } as never);
    await db().weightEntries.add({ uid: "b", date: 2, kg: 61 } as never);
    expect(await syncNow()).toMatchObject({ outcome: "partial", rejected: { count: 2, byKind: { clock: 1, invalid: 1 } } });
  });
});

describe("payload size is counted in bytes (0.9)", () => {
  async function posted(): Promise<string[]> {
    const ids: string[] = [];
    const server = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      if (init?.method === "POST") ids.push(...JSON.parse(String(init.body)).records.map((r: { recordId: string }) => r.recordId));
      return server(input, init);
    });
    return ids;
  }

  it("a note under the limit in characters and over it in bytes is not sent, kept, and counted", async () => {
    const ids = await posted();
    const note = "é".repeat(40_000); // 40,000 characters, 80,000 bytes
    expect(note.length).toBeLessThan(MAX_PAYLOAD_BYTES);
    await db().journalEntries.add({ uid: "accents", week: 1, symptoms: [], note, createdAt: 5 } as never);
    expect(await syncNow()).toMatchObject({ outcome: "partial", rejected: { count: 1, byKind: { too_large: 1 } } });
    expect(ids).not.toContain("accents");
    expect(backend.rows.has(`${USER}|journalEntries|accents`)).toBe(false);
    expect(await db().journalEntries.where("uid").equals("accents").first()).toMatchObject({ note, dirty: 1 });
    // And the server refuses it too, should an older phone send it.
    const { rejected } = partitionRecords([{ store: "journalEntries", recordId: "accents", updatedAt: 5, payload: { note } }]);
    expect(rejected[0]?.reasonKind).toBe("too_large");
  });

  it("an accented note just under the limit in bytes is sent and accepted (opposite failure)", async () => {
    const ids = await posted();
    const note = "ñ".repeat(32_000); // 64,000 bytes plus the other fields, under 65,536
    await db().journalEntries.add({ uid: "fits", week: 1, symptoms: [], note, createdAt: 5 } as never);
    expect((await syncNow()).outcome).toBe("ok");
    expect(ids).toContain("fits");
    expect(backend.rows.get(`${USER}|journalEntries|fits`)?.payload?.note).toBe(note);
  });

  it("a too-large record is sent once she edits it under the limit", async () => {
    const ids = await posted();
    const id = await db().journalEntries.add({ uid: "trim", week: 1, symptoms: [], note: "😊".repeat(20_000), createdAt: 5 } as never);
    expect((await syncNow()).outcome).toBe("partial");
    expect((await syncNow()).outcome).toBe("partial");
    expect(ids).not.toContain("trim");
    await db().journalEntries.update(id, { note: "😊 más corto" });
    expect((await syncNow()).outcome).toBe("ok");
    expect(ids).toEqual(["trim"]);
  });
});

describe("convergence with the phone's clock two days ahead (1.7)", () => {
  it("is refused without a silent re-stamp, and converges after her next edit with the clock fixed", async () => {
    const start = realNow();
    const twoDays = 2 * 24 * 60 * 60 * 1000;
    serverNow = () => realNow();
    const clock = vi.spyOn(Date, "now");
    try {
      // The other phone (right clock) wrote the record; this phone pulls it.
      await otherDevicePushes(start - 10_000, 60);
      clock.mockReturnValue(start + twoDays);
      expect((await syncNow()).outcome).toBe("ok");
      const row = (await db().weightEntries.where("uid").equals("w1").first())!;

      // Edited with the clock two days fast: refused, kept, said.
      await db().weightEntries.update(row.id!, { kg: 61 });
      expect(await syncNow()).toMatchObject({ outcome: "partial", rejected: { byKind: { clock: 1 } } });
      expect(backend.rows.get(`${USER}|weightEntries|w1`)?.payload).toMatchObject({ kg: 60 });
      expect(await db().weightEntries.get(row.id!)).toMatchObject({ kg: 61, dirty: 1, updatedAt: start + twoDays });

      // A retry with the clock still wrong changes nothing on either side.
      expect((await syncNow()).outcome).toBe("partial");
      expect((await db().weightEntries.get(row.id!))?.updatedAt).toBe(start + twoDays);

      // She fixes the clock and edits again: the edit is stamped right and wins.
      clock.mockReturnValue(start + 1_000);
      await db().weightEntries.update(row.id!, { kg: 62 });
      expect((await syncNow()).outcome).toBe("ok");
    } finally {
      clock.mockRestore();
    }
    const local = await db().weightEntries.where("uid").equals("w1").first();
    const remote = backend.rows.get(`${USER}|weightEntries|w1`);
    expect(remote?.payload).toMatchObject({ kg: 62 });
    expect(local).toMatchObject({ kg: 62, dirty: 0, updatedAt: remote?.updatedAt });
    // A second phone reading the account gets the same value.
    const fresh = await pullRecords(backend, USER, { since: 0 }, realNow());
    expect(fresh.records.find((r) => r.recordId === "w1")?.payload).toMatchObject({ kg: 62 });
    expect(await db().syncState.get("default")).not.toHaveProperty("rejected");
  });
});
