import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { db, wipeAllData } from "@/lib/db";
import { exportBackup, importBackup } from "@/lib/backup";
import { decryptNote, lock, setPin } from "@/lib/crypto";
import {
  BIRTH_STORY_KIND, PinLockedError, WithheldStoryError, currentStory, deleteStory, isBirthStory, readStories, saveStory,
  type StoryEntry,
} from "@/lib/journal/birthStory";
import { recordMoodToday } from "@/lib/journal/mood.client";
import { removePinSafely } from "@/lib/journal/pinRemoval";
import { deleteSignedInAccount } from "@/lib/sync/accountDeletion";
import { resetSyncAvailability, syncNow } from "@/lib/sync/client";
import { toPayload } from "@/lib/sync/merge";
import { pullRecords, pushRecords, type StoredRecord, type SyncBackend } from "@/lib/server/sync";
import { PullQuerySchema, PushBatchSchema, partitionRecords } from "@/lib/sync/protocol";
import { resumePhotoSyncAfterFailedWipe } from "@/lib/photos/client";

// Plan item 4.3 — the birth story is a journal row with `kind`, and every
// existing path (sync, PIN, backup, account deletion, an older app) must carry
// it as it does a diary note. Same harnesses as syncClient, backup,
// accountDeletion and pinRemoval tests.

const USER = "user-story-test";
const STORY = "Fue largo. Llegaste de madrugada.";

function memoryBackend(): SyncBackend & { rows: Map<string, StoredRecord> } {
  const rows = new Map<string, StoredRecord>();
  const key = (u: string, s: string, r: string) => `${u}|${s}|${r}`;
  return {
    rows,
    async getMany(userId, keys) {
      return keys.map((k) => rows.get(key(userId, k.store, k.recordId))).filter((r): r is StoredRecord => r !== undefined);
    },
    async upsertMany(records) {
      for (const record of records) {
        const k = key(record.userId, record.store, record.recordId);
        const existing = rows.get(k);
        if (existing && existing.updatedAt >= record.updatedAt) continue;
        rows.set(k, { ...record, serverUpdatedAt: existing ? Math.max(record.serverUpdatedAt, existing.serverUpdatedAt + 1) : record.serverUpdatedAt });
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
let values: Map<string, string>;

beforeEach(() => {
  backend = memoryBackend();
  values = new Map();
  resetSyncAvailability();
  resumePhotoSyncAfterFailedWipe();
  lock();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => values.get(k) ?? null,
    setItem: (k: string, v: string) => values.set(k, String(v)),
    removeItem: (k: string) => values.delete(k),
  });
  vi.stubGlobal("location", { origin: "http://app.test" });
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://app.test");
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
  resetSyncAvailability();
  resumePhotoSyncAfterFailedWipe();
  vi.unstubAllGlobals();
});

const stored = () => [...backend.rows.values()].filter((r) => r.store === "journalEntries");
const only = async () => (await readStories())[0]!;

describe("the story syncs like a diary note, with no schema or wire change", () => {
  it("pushes as an ordinary journalEntries record carrying its marker, and a second phone pulls it intact", async () => {
    await saveStory(STORY, 39);
    await syncNow();
    expect(stored()).toHaveLength(1);
    expect(stored()[0]!.payload).toMatchObject({ kind: BIRTH_STORY_KIND, note: STORY, week: 39, symptoms: [] });

    await wipeAllData(); // the other phone: nothing local
    resetSyncAvailability();
    await syncNow();
    const pulled = await only();
    expect(isBirthStory(pulled)).toBe(true);
    expect(pulled.note).toBe(STORY);
    expect(pulled.dirty).toBe(0);
  });

  it("an edit and a delete reach the server too", async () => {
    await saveStory(STORY, 39);
    await syncNow();
    await saveStory(`${STORY} Y después dormimos.`, 39, await only());
    await syncNow();
    expect(stored()[0]!.payload).toMatchObject({ note: `${STORY} Y después dormimos.`, kind: BIRTH_STORY_KIND });
    await deleteStory();
    await syncNow();
    expect(stored()[0]!.deletedAt).not.toBeNull();
    expect(stored()[0]!.payload).toBeNull();
    expect(currentStory(await readStories())).toBeUndefined();
  });
});

describe("PIN protection", () => {
  it("stores the story encrypted, withholds its text from sync, and refuses to write while locked", async () => {
    await setPin("123456");
    await saveStory(STORY, 39);
    const row = await only();
    expect(row.noteEncrypted).toBe(true);
    expect(row.note).not.toContain("madrugada");
    expect(await decryptNote(row.note)).toBe(STORY);
    expect(toPayload("journalEntries", row as never)).not.toHaveProperty("note");
    await syncNow();
    expect(JSON.stringify(stored()[0]!.payload)).not.toContain("madrugada");
    expect(stored()[0]!.payload).toMatchObject({ kind: BIRTH_STORY_KIND });

    lock();
    await expect(saveStory("otra cosa", 39, row)).rejects.toBeInstanceOf(PinLockedError);
    expect((await only()).note).toBe(row.note);
  });

  it("removing the PIN decrypts the story with the diary and keeps its marker", async () => {
    await setPin("123456");
    await saveStory(STORY, 39);
    expect(await removePinSafely("123456")).toEqual({ ok: true, decrypted: 1 });
    const row = await only();
    expect(row.noteEncrypted).toBe(false);
    expect(row.note).toBe(STORY);
    expect(isBirthStory(row)).toBe(true);
  });
});

describe("two phones (review findings)", () => {
  it("a story written with a PIN on another phone is shown as held there and never overwritten from here", async () => {
    // The writing phone: PIN set, so its text is withheld from the server.
    await setPin("123456");
    await saveStory(STORY, 39);
    await syncNow();
    const serverBefore = JSON.stringify(stored()[0]!.payload);
    // This phone: no PIN material, pulls only the placeholder.
    await wipeAllData();
    values.clear();
    lock();
    resetSyncAvailability();
    await syncNow();
    const placeholder = await only();
    expect((placeholder as { noteWithheld?: boolean }).noteWithheld).toBe(true);
    await expect(saveStory("otra versión", 39, placeholder)).rejects.toBeInstanceOf(WithheldStoryError);
    await syncNow();
    expect(JSON.stringify(stored()[0]!.payload)).toBe(serverBefore);
  });

  it("two stories started on two phones are both deleted, so no older copy comes back", async () => {
    const now = Date.now();
    await pushRecords(backend, USER, [{
      store: "journalEntries", recordId: "other-phone", updatedAt: now - 5000, deletedAt: null,
      payload: { week: 39, symptoms: [], note: "La otra", createdAt: now - 5000, kind: BIRTH_STORY_KIND },
    }], now);
    await syncNow();
    await saveStory(STORY, 39);
    expect(currentStory(await readStories())?.note).toBe(STORY);
    await deleteStory();
    expect(currentStory(await readStories())).toBeUndefined();
    await syncNow();
    expect(stored().every((r) => r.deletedAt !== null && r.payload === null)).toBe(true);
  });
});

describe("backup and restore", () => {
  it("survives export → wipe → import, marker and text included", async () => {
    await saveStory(STORY, 39);
    const file = new File([await (await exportBackup()).text()], "mibebe-backup.json", { type: "application/json" });
    await wipeAllData();
    await importBackup(file, async () => true);
    const restored = await only();
    expect(isBirthStory(restored)).toBe(true);
    expect(restored.note).toBe(STORY);
  });
});

describe("account deletion", () => {
  it("is deleted with the account", async () => {
    await db().profile.add({ city: "X", createdAt: 1 });
    await db().syncState.put({ key: "default", lastPulledAt: 0, accountId: "owner" });
    await saveStory(STORY, 39);
    let signedIn = true;
    vi.stubGlobal("fetch", async () => Response.json({ signedIn, accountId: signedIn ? "owner" : null }));
    const result = await deleteSignedInAccount(async () => { signedIn = false; return { deleted: true }; }, true);
    expect(result.deviceWiped).toBe(true);
    expect(await db().journalEntries.count()).toBe(0);
  });
});

describe("an older app version that meets the story does not corrupt it", () => {
  it("keeps the marker and text through its pull, its mood tap, its own edits and its push", async () => {
    // The story arrives from the phone that wrote it.
    const now = Date.now();
    await pushRecords(backend, USER, [{
      store: "journalEntries", recordId: "story-1", updatedAt: now - 1000, deletedAt: null,
      payload: { week: 39, symptoms: [], note: STORY, noteEncrypted: false, createdAt: now - 1000, kind: BIRTH_STORY_KIND },
    }], now);
    await syncNow();
    const pulled = (await db().journalEntries.where("uid").equals("story-1").first()) as StoryEntry;
    expect(isBirthStory(pulled)).toBe(true);

    // Code an old version also runs, unchanged by this work:
    // a mood tap the same day attaches to a symptom/mood row, never to a note-only row.
    await recordMoodToday("bien" as never, 39, now);
    expect(((await db().journalEntries.where("uid").equals("story-1").first()) as StoryEntry).mood).toBeUndefined();
    // an old screen that knows only note fields edits the row
    await db().journalEntries.update(pulled.id!, { note: `${STORY} (corregido)` });
    await syncNow();
    const server = backend.rows.get(`${USER}|journalEntries|story-1`)!;
    expect(server.payload).toMatchObject({ kind: BIRTH_STORY_KIND, note: `${STORY} (corregido)` });
  });
});
