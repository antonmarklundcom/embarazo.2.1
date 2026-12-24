import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "@/lib/db";
import { decryptNote, lock, setPin } from "@/lib/crypto";
import {
  BIRTH_STORY_KIND, currentStory, readStories, saveStory, unresolvedConflictsFor, type StoryEntry,
} from "@/lib/journal/birthStory";
import { canRestoreConflict, resetSyncAvailability, restoreConflict, syncNow } from "@/lib/sync/client";
import { pullRecords, pushRecords, type StoredRecord, type SyncBackend } from "@/lib/server/sync";
import { PullQuerySchema, PushBatchSchema, partitionRecords } from "@/lib/sync/protocol";
import { resumePhotoSyncAfterFailedWipe } from "@/lib/photos/client";

// PR 184 (journal recovery) meets plan 4.3 (the birth story). The story is a
// `journalEntries` row with `kind: "historia-nacimiento"`, so 184's kept
// copies and recovery apply to it, and main's page split (a kept copy of the
// story shows on the story page, never under the diary) applies to 184's
// conflicts. Neither PR tested the two together. Same harness as
// birthStory.test.ts and syncClient.test.ts: the real client against the real
// server rules, a Map for MySQL.

const USER = "user-story-recovery";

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

const only = async () => (await readStories())[0]!;
const serverStory = (uid: string) => backend.rows.get(`${USER}|journalEntries|${uid}`);

/** The other phone writes the story (or deletes it), later than anything here. */
async function otherPhone(uid: string, change: { note?: string; deleted?: boolean }, at = Date.now() + 10_000) {
  await pushRecords(backend, USER, [{
    store: "journalEntries", recordId: uid, updatedAt: at,
    deletedAt: change.deleted ? at : null,
    payload: change.deleted ? null : { week: 39, symptoms: [], createdAt: 1, kind: BIRTH_STORY_KIND, note: change.note },
  }], Date.now());
}

/** A story written and synced here, then edited here again (not yet sent). */
async function storyWithUnsentEdit(first: string, edit: string): Promise<StoryEntry> {
  await saveStory(first, 39);
  expect((await syncNow()).outcome).toBe("ok");
  await saveStory(edit, 39, await only());
  const row = await only();
  expect(row.dirty).toBe(1);
  return row;
}

describe("a story edited on two phones", () => {
  it("keeps this phone's version as a recoverable copy on the story page, not under the diary", async () => {
    const mine = await storyWithUnsentEdit("Llegaste de madrugada.", "Llegaste de madrugada, con lluvia.");
    await otherPhone(mine.uid!, { note: "Fue un martes." });

    expect((await syncNow()).outcome).toBe("ok");
    // The newer version wins, as for any diary note...
    expect(currentStory(await readStories())?.note).toBe("Fue un martes.");
    // ...and hers is kept, with its marker, where she will look for it.
    const onStoryPage = await unresolvedConflictsFor(true);
    expect(onStoryPage).toHaveLength(1);
    expect(onStoryPage[0]!.localPayload).toMatchObject({ kind: BIRTH_STORY_KIND, note: "Llegaste de madrugada, con lluvia." });
    expect(canRestoreConflict(onStoryPage[0]!)).toBe(true);
    expect(await unresolvedConflictsFor(false)).toEqual([]);

    // "Recuperar la mía" brings her text back as the story, on every phone.
    await restoreConflict(onStoryPage[0]!.id!);
    expect(await only()).toMatchObject({ kind: BIRTH_STORY_KIND, note: "Llegaste de madrugada, con lluvia.", deletedAt: null, dirty: 1 });
    // restoreConflict schedules its own sync (a 0 ms timer); join it, or start one.
    expect((await syncNow({ waitForRunning: true })).outcome).toBe("ok");
    expect(serverStory(mine.uid!)?.payload).toMatchObject({ kind: BIRTH_STORY_KIND, note: "Llegaste de madrugada, con lluvia." });
    expect(await unresolvedConflictsFor(true)).toEqual([]);
  });

  it("a diary note's kept copy still shows under the diary, not on the story page (opposite failure)", async () => {
    await db().journalEntries.add({ uid: "diary-1", week: 20, symptoms: [], note: "Hoy pateó.", createdAt: 1 });
    expect((await syncNow()).outcome).toBe("ok");
    const row = (await db().journalEntries.where("uid").equals("diary-1").first())!;
    await db().journalEntries.update(row.id!, { note: "Hoy pateó fuerte." });
    await pushRecords(backend, USER, [{
      store: "journalEntries", recordId: "diary-1", updatedAt: Date.now() + 10_000, deletedAt: null,
      payload: { week: 20, symptoms: [], createdAt: 1, note: "Otra cosa." },
    }], Date.now());
    expect((await syncNow()).outcome).toBe("ok");
    expect(await unresolvedConflictsFor(true)).toEqual([]);
    expect((await unresolvedConflictsFor(false)).map((c) => c.localPayload?.note)).toEqual(["Hoy pateó fuerte."]);
  });
});

describe("a story deleted on one phone and edited on the other", () => {
  it("follows 184's recovery rule: hidden, body kept, and 'Recuperar la mía' restores the whole story", async () => {
    const mine = await storyWithUnsentEdit("Llegaste de madrugada.", "Llegaste de madrugada. Papá lloró.");
    await otherPhone(mine.uid!, { deleted: true });

    expect((await syncNow()).outcome).toBe("ok");
    // The deletion applies: no story on screen...
    expect(currentStory(await readStories())).toBeUndefined();
    // ...but this phone keeps its body through the recovery period...
    const tombstone = await only();
    expect(tombstone.deletedAt).not.toBeNull();
    expect(tombstone).toMatchObject({ kind: BIRTH_STORY_KIND, note: "Llegaste de madrugada. Papá lloró." });
    // ...and offers it back, on the story page, saying it was deleted elsewhere.
    const [kept, ...rest] = await unresolvedConflictsFor(true);
    expect(rest).toEqual([]);
    expect(kept).toMatchObject({ remoteDeleted: true });
    expect(await unresolvedConflictsFor(false)).toEqual([]);

    await restoreConflict(kept!.id!);
    expect(currentStory(await readStories())).toMatchObject({
      kind: BIRTH_STORY_KIND, note: "Llegaste de madrugada. Papá lloró.", deletedAt: null,
    });
    expect((await syncNow({ waitForRunning: true })).outcome).toBe("ok");
    expect(serverStory(mine.uid!)).toMatchObject({ deletedAt: null, payload: { kind: BIRTH_STORY_KIND, note: "Llegaste de madrugada. Papá lloró." } });
  });

  it("a story with nothing unsent here is simply gone when deleted elsewhere (opposite failure)", async () => {
    await saveStory("Llegaste de madrugada.", 39);
    expect((await syncNow()).outcome).toBe("ok");
    await otherPhone((await only()).uid!, { deleted: true });
    expect((await syncNow()).outcome).toBe("ok");
    expect(currentStory(await readStories())).toBeUndefined();
    expect(await unresolvedConflictsFor(true)).toEqual([]);
    expect(await unresolvedConflictsFor(false)).toEqual([]);
  });
});

describe("a PIN-encrypted story", () => {
  it("keeps its encrypted text in the kept copy when another phone's version wins", async () => {
    await setPin("123456");
    const mine = await storyWithUnsentEdit("Llegaste de madrugada.", "Llegaste de madrugada, en secreto.");
    expect(mine.noteEncrypted).toBe(true);
    // The server only ever saw the withheld marker, never the text.
    expect(JSON.stringify(serverStory(mine.uid!)?.payload)).not.toContain("madrugada");

    await otherPhone(mine.uid!, { note: "Fue un martes." });
    expect((await syncNow()).outcome).toBe("ok");

    const [kept] = await unresolvedConflictsFor(true);
    expect(kept!.localPayload).toMatchObject({ kind: BIRTH_STORY_KIND, noteEncrypted: true, note: mine.note });
    expect(await decryptNote(kept!.localPayload!.note as string)).toBe("Llegaste de madrugada, en secreto.");
    expect(canRestoreConflict(kept!)).toBe(true);
    // Still not on the server: keeping the copy sent nothing.
    expect(JSON.stringify(serverStory(mine.uid!)?.payload)).not.toContain("secreto");
  });
});
