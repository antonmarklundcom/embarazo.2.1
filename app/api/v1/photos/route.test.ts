import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PhotoRouteFixture } from "@/test/support/photoRouteHarness";

// Wave 0 item 0.6 — "off means off" for photo backup, driven through the REAL
// route handlers (GET and POST of `/api/v1/photos`), the real
// `withAccountWrite`, the real `lib/server/photos.ts` decisions, a Map backend
// and a Map bucket. Only auth, the database connection and storage are mocked.

const state = vi.hoisted(() => ({ fixture: undefined as unknown as PhotoRouteFixture }));
vi.mock("@/lib/server/auth", () => ({
  isAuthAvailable: () => true,
  getSession: async () => (state.fixture.session ? { user: { id: state.fixture.session } } : null),
}));
vi.mock("@/lib/server/db", () => ({ dbOrNull: () => state.fixture.database }));
vi.mock("@/lib/rateLimit", () => ({ clientKeyFromHeaders: () => "synthetic", isRateLimited: () => false }));
vi.mock("@/lib/server/photosBackend", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/photosBackend")>()),
  drizzlePhotosBackend: () => state.fixture.backend,
}));
vi.mock("@/lib/server/photoStorage", async () =>
  (await import("@/test/support/photoStorageMock")).storageMock(() => state.fixture));

import { GET, POST } from "./route";
import { addUser, photoRequest, photoRouteFixture } from "@/test/support/photoRouteHarness";

const U = "u1";
const KEY0 = `fotos/${U}/photoEntries/r1`;
const key = (record: string, generation: number) =>
  generation === 0 ? `fotos/${U}/photoEntries/${record}` : `fotos/${U}/photoEntries/${record}.g${generation}`;

beforeEach(() => {
  state.fixture = photoRouteFixture();
  addUser(state.fixture, U);
});

async function post(body: Record<string, unknown>) {
  const response = await POST(photoRequest("POST", "/api/v1/photos", body, U));
  return { status: response!.status, body: await response!.json() as Record<string, unknown> };
}
async function list() {
  const response = await GET(photoRequest("GET", "/api/v1/photos", undefined, U));
  return await response!.json() as { backup: { enabled: boolean; generation: number } | null; photos: { recordId: string; deletedAt: number | null; downloadUrl: string | null }[] };
}
/** Fix round 1: an enable names the generation the phone saw, as the client does. */
async function enable() {
  const generation = (await list()).backup?.generation ?? 0;
  return post({ action: "enable", generation });
}
const upload = (record: string, generation?: number) => ({
  action: "upload-url", store: "photoEntries", recordId: record, contentType: "image/jpeg", bytes: 3,
  ...(generation === undefined ? {} : { generation }),
});
const confirm = (record: string, generation?: number) => ({
  action: "confirm", store: "photoEntries", recordId: record, contentType: "image/jpeg", bytes: 3,
  updatedAt: 1, payload: { week: 20 }, ...(generation === undefined ? {} : { generation }),
});
/** Sign, PUT (to the Map bucket) and confirm, as a 0.6 phone does. */
async function backUp(record: string, generation: number) {
  const signed = await post(upload(record, generation));
  expect(signed.status).toBe(200);
  state.fixture.bucket.set(key(record, generation), Uint8Array.of(1, 2, 3));
  return post(confirm(record, generation));
}
const liveRow = (record: string) => {
  const row = state.fixture.backend.rows.get(`${U}|photoEntries|${record}`);
  return row && row.deletedAt === null ? row : undefined;
};

describe("opposite failure: backup on at the current generation works exactly as before", () => {
  it("enable, sign, PUT, confirm, list and restore", async () => {
    const enabled = await enable();
    expect(enabled).toEqual({ status: 200, body: { ok: true, backup: { enabled: true, generation: 0 } } });
    expect((await backUp("r1", 0)).status).toBe(200);
    const listed = await list();
    expect(listed.backup).toEqual({ enabled: true, generation: 0 });
    expect(listed.photos).toEqual([expect.objectContaining({ recordId: "r1", deletedAt: null, downloadUrl: `https://bucket.test/${KEY0}` })]);
    expect(state.fixture.storageInLock).toBe(0);
  });

  it("switching off then on lets new uploads through with the new generation", async () => {
    await enable();
    await backUp("r1", 0);
    expect((await post({ action: "delete-all", generation: 0 })).body).toMatchObject({ ok: true, backup: { enabled: false, generation: 1 } });
    expect((await enable()).body).toEqual({ ok: true, backup: { enabled: true, generation: 1 } });
    expect((await post(upload("r2", 0))).status).toBe(409);
    expect((await backUp("r2", 1)).status).toBe(200);
    expect(state.fixture.signed.at(-1)).toBe(key("r2", 1));
    expect((await list()).photos.map((photo) => photo.recordId)).toEqual(["r2"]);
  });

  it("an account with photos from before 0.6 keeps them, and counts as on at generation 0", async () => {
    state.fixture.backend.rows.set(`${U}|photoEntries|legacy`, {
      userId: U, store: "photoEntries", recordId: "legacy", objectKey: key("legacy", 0), contentType: "image/jpeg",
      bytes: 3, payload: null, updatedAt: 1, deletedAt: null, serverUpdatedAt: 1,
    });
    const listed = await list();
    expect(listed.backup).toEqual({ enabled: true, generation: 0 });
    expect(listed.photos).toEqual([expect.objectContaining({ recordId: "legacy", downloadUrl: `https://bucket.test/${key("legacy", 0)}` })]);
    expect((await backUp("r1", 0)).status).toBe(200);
  });
});

describe("A05 — a switch-off is final for everything that started before it", () => {
  it("off on phone A, then phone B with the old setting asks to sign and to confirm: both refused, nothing stored", async () => {
    await enable();
    expect((await post({ action: "delete-all", generation: 0 })).status).toBe(200);
    const signed = await post(upload("rB", 0));
    expect(signed).toMatchObject({ status: 409, body: { reason: "backup-off", backup: { enabled: false, generation: 1 } } });
    state.fixture.bucket.set(key("rB", 0), Uint8Array.of(1));
    expect((await post(confirm("rB", 0))).status).toBe(409);
    expect(state.fixture.signed).toEqual([]);
    expect(liveRow("rB")).toBeUndefined();
    expect(state.fixture.bucket.has(key("rB", 0))).toBe(false);
  });

  it("an upload signed before the switch-off and confirmed after it is refused and its object removed", async () => {
    await enable();
    expect((await post(upload("r1", 0))).status).toBe(200);
    await post({ action: "delete-all", generation: 0 });
    state.fixture.bucket.set(KEY0, Uint8Array.of(1)); // the late PUT lands
    expect((await post(confirm("r1", 0))).body).toMatchObject({ reason: "backup-off" });
    expect(liveRow("r1")).toBeUndefined();
    expect(state.fixture.bucket.has(KEY0)).toBe(false);
  });

  it("a refused stale request never deletes the newer generation's copy of the same record", async () => {
    await enable();
    await post(upload("r1", 0));
    await post({ action: "delete-all", generation: 0 });
    await enable();
    expect((await backUp("r1", 1)).status).toBe(200);
    // The phone that signed in generation 0 confirms only now.
    expect((await post(confirm("r1", 0))).status).toBe(409);
    expect(liveRow("r1")?.objectKey).toBe(key("r1", 1));
    expect(state.fixture.bucket.has(key("r1", 1))).toBe(true);
  });

  it("a delayed delete-all retry of an old generation does not erase a newer generation", async () => {
    await enable();
    await backUp("r1", 0);
    await post({ action: "delete-all", generation: 0 });
    await enable();
    await backUp("r2", 1);
    const retry = await post({ action: "delete-all", generation: 0 });
    expect(retry.body).toMatchObject({ ok: true, backup: { enabled: true, generation: 1 } });
    expect(liveRow("r2")).toBeDefined();
    expect(state.fixture.bucket.has(key("r2", 1))).toBe(true);
  });

  it("when storage deletion fails during switch-off: 503, OFF stays stored, those copies are no longer signed", async () => {
    await enable();
    await backUp("r1", 0);
    state.fixture.failDeletes.add(KEY0);
    const off = await post({ action: "delete-all", generation: 0 });
    expect(off).toMatchObject({ status: 503, body: { ok: false, pending: 1, backup: { enabled: false, generation: 1 } } });
    const listed = await list();
    expect(listed.backup).toEqual({ enabled: false, generation: 1 });
    expect(listed.photos).toEqual([]);
    expect(state.fixture.backend.rows.get(`${U}|photoEntries|r1`)?.objectKey).toBe(KEY0); // the retry pointer
    expect(state.fixture.storageInLock).toBe(0);
  });

  it("orders deletions by the account lock too: an erased account's delete is refused", async () => {
    state.fixture.users.get(U)!.deletedAt = new Date();
    expect((await post({ action: "delete", store: "photoEntries", recordId: "r1" })).status).toBe(401);
    expect((await post({ action: "delete-all" })).status).toBe(401);
    expect(state.fixture.deletes).toEqual([]);
  });
});

describe("A06 — a deletion before the first confirm defeats the late confirm", () => {
  it("delete before first confirm, then the confirm: 410, no live row, object removed", async () => {
    await enable();
    await post(upload("r1", 0));
    expect((await post({ action: "delete", store: "photoEntries", recordId: "r1" })).status).toBe(200);
    state.fixture.bucket.set(KEY0, Uint8Array.of(1)); // the PUT finishes after the delete
    expect((await post(confirm("r1", 0)))).toMatchObject({ status: 410, body: { reason: "deleted" } });
    expect(liveRow("r1")).toBeUndefined();
    expect(state.fixture.bucket.has(KEY0)).toBe(false);
    expect((await list()).photos).toEqual([expect.objectContaining({ recordId: "r1", downloadUrl: null })]);
  });

  it("a confirm with a newer client time does not resurrect an existing tombstone", async () => {
    await enable();
    await backUp("r1", 0);
    await post({ action: "delete", store: "photoEntries", recordId: "r1" });
    await post(upload("r1", 0)); // refused (410), but suppose an old URL is replayed:
    state.fixture.bucket.set(KEY0, Uint8Array.of(1));
    expect((await post({ ...confirm("r1", 0), updatedAt: Date.now() + 86_400_000 })).status).toBe(410);
    expect(liveRow("r1")).toBeUndefined();
  });

  it("a confirm for an upload this server never signed indexes nothing", async () => {
    await enable();
    expect(await post(confirm("never", 0))).toMatchObject({ status: 409, body: { reason: "upload-expired" } });
    expect(liveRow("never")).toBeUndefined();
  });
});

describe("review findings (0.6 self-review): deletions stay final across generations", () => {
  it("a marker written in generation 1 survives an old delete-all retry, and the late confirm is still refused", async () => {
    await enable();
    await post(upload("r1", 0)); // signed in generation 0, never confirmed
    await post({ action: "delete-all", generation: 0 });
    await enable();
    await post(upload("r1", 1));
    await post({ action: "delete", store: "photoEntries", recordId: "r1" });
    const marker = state.fixture.backend.rows.get(`${U}|photoEntries|r1`);
    expect(marker).toMatchObject({ objectKey: key("r1", 1), deletedAt: expect.any(Number) });
    // A delayed retry of the first switch-off arrives.
    await post({ action: "delete-all", generation: 0 });
    expect(state.fixture.backend.rows.get(`${U}|photoEntries|r1`)?.deletedAt).not.toBeNull();
    state.fixture.bucket.set(key("r1", 1), Uint8Array.of(1));
    expect((await post(confirm("r1", 1))).status).toBe(410);
    expect(liveRow("r1")).toBeUndefined();
  });

  it("a tombstone survives a switch-off: the deleted record is never signed again", async () => {
    await enable();
    await backUp("r1", 0);
    await post({ action: "delete", store: "photoEntries", recordId: "r1" });
    await post({ action: "delete-all", generation: 0 });
    await enable();
    expect((await post(upload("r1", 1))).status).toBe(410);
    expect(state.fixture.signed.filter((signed) => signed === key("r1", 1))).toEqual([]);
  });

  it("a confirm later than the cleanup grace allows is refused, so no live row points at deleted bytes", async () => {
    await enable();
    const start = Date.now();
    await post(upload("r1", 0));
    const spy = vi.spyOn(Date, "now").mockReturnValue(start + 15 * 60_000 + 10 * 60_000 + 1);
    try {
      expect(await post(confirm("r1", 0))).toMatchObject({ status: 409, body: { reason: "upload-expired" } });
    } finally {
      spy.mockRestore();
    }
    expect(liveRow("r1")).toBeUndefined();
  });

  it("re-pointing a retired live copy keeps a durable cleanup pointer for its old object", async () => {
    // A photo from before upload intents existed: a live row, no intent.
    state.fixture.backend.rows.set(`${U}|photoEntries|r1`, {
      userId: U, store: "photoEntries", recordId: "r1", objectKey: KEY0, contentType: "image/jpeg",
      bytes: 3, payload: null, updatedAt: 1, deletedAt: null, serverUpdatedAt: 1,
    });
    state.fixture.failDeletes.add(KEY0);
    await post({ action: "delete-all", generation: 0 }); // storage fails: the row stays
    await enable();
    expect((await backUp("r1", 1)).status).toBe(200);
    expect(state.fixture.backend.rows.get(`${U}|upload:photoEntries|r1`)?.objectKey).toBe(KEY0);
  });
});

describe("old installed clients (no generation in the request)", () => {
  it("are refused for signing and confirming with a status they do not read as deleted", async () => {
    await enable();
    const signed = await post(upload("r1"));
    expect(signed.status).toBe(409);
    expect(signed.status).not.toBe(410);
    expect((await post(confirm("r1"))).status).toBe(409);
    expect(state.fixture.signed).toEqual([]);
    expect(state.fixture.deletes).toEqual([]); // no proof the object is stale: nothing deleted
  });

  it("can still list, restore and delete", async () => {
    await enable();
    await backUp("r1", 0);
    expect((await list()).photos).toHaveLength(1);
    expect((await post({ action: "delete", store: "photoEntries", recordId: "r1" })).status).toBe(200);
    expect(state.fixture.bucket.has(KEY0)).toBe(false);
  });

  it("their opt-out (delete-all with no generation) switches off the current generation", async () => {
    await enable();
    await backUp("r1", 0);
    expect((await post({ action: "delete-all" })).body).toMatchObject({ ok: true, deleted: 1, backup: { enabled: false, generation: 1 } });
  });
});

describe("code deployed before migration 0018 (no consent table)", () => {
  beforeEach(() => { state.fixture.backend.consentMissing = true; });

  it("refuses to sign, confirm or enable with a retryable 503, never a 500 or a 410", async () => {
    for (const body of [upload("r1", 0), confirm("r1", 0), { action: "enable", generation: 0 }]) {
      expect(await post(body)).toMatchObject({ status: 503, body: { reason: "backup-unavailable" } });
    }
  });

  it("still lists, deletes and deletes everything", async () => {
    state.fixture.backend.rows.set(`${U}|photoEntries|legacy`, {
      userId: U, store: "photoEntries", recordId: "legacy", objectKey: key("legacy", 0), contentType: "image/jpeg",
      bytes: 3, payload: null, updatedAt: 1, deletedAt: null, serverUpdatedAt: 1,
    });
    const listed = await list();
    expect(listed.backup).toBeNull();
    expect(listed.photos).toHaveLength(1);
    // CHANGED ON PURPOSE (fix round 1, finding 3): the copies are deleted, but
    // the opt-out is not acknowledged as done while OFF cannot be stored.
    expect(await post({ action: "delete-all" })).toMatchObject({
      status: 503, body: { ok: false, reason: "backup-unavailable", deleted: 1, pending: 0, backup: null },
    });
  });
});

// ---------------------------------------------------------------------------
// Fix round 1 (read-only review of PR 198, 21 December)
// ---------------------------------------------------------------------------

describe("fix round 1 — finding 1: an enable names the generation the phone saw", () => {
  it("a delayed enable from before a newer switch-off is refused with the current state; backup stays off", async () => {
    expect((await post({ action: "enable", generation: 0 })).body).toEqual({ ok: true, backup: { enabled: true, generation: 0 } });
    // Another phone switches off (generation 0 -> 1).
    await post({ action: "delete-all", generation: 0 });
    // The first phone's delayed or replayed enable, naming generation 0.
    expect(await post({ action: "enable", generation: 0 })).toEqual({
      status: 409, body: { error: "generación vieja", reason: "stale-generation", backup: { enabled: false, generation: 1 } },
    });
    expect((await list()).backup).toEqual({ enabled: false, generation: 1 });
    expect((await post(upload("r1", 1))).status).toBe(409);
  });

  it("opposite: an enable naming the current generation switches on, also after a switch-off", async () => {
    await post({ action: "delete-all", generation: 0 });
    expect((await post({ action: "enable", generation: 1 })).body).toEqual({ ok: true, backup: { enabled: true, generation: 1 } });
    // A repeat is idempotent.
    expect((await post({ action: "enable", generation: 1 })).status).toBe(200);
  });

  it("an enable that names no generation is refused (only 0.6 phones send enable, and they always name it)", async () => {
    expect((await post({ action: "enable" })).status).toBe(400);
    expect((await list()).backup).toEqual({ enabled: false, generation: 0 });
  });
});

describe("fix round 1 — finding 2: an old client's opt-out (no generation) still wins", () => {
  // Documents the behaviour kept on purpose; what it deletes is a decision
  // listed under "Needs Anton" in the PR.
  it("switches off the CURRENT generation and deletes the copies a newer switch-on stored", async () => {
    await post({ action: "enable", generation: 0 });
    await post({ action: "delete-all", generation: 0 });
    await post({ action: "enable", generation: 1 });
    await backUp("r2", 1);
    // A pre-0.6 phone's queued opt-out arrives now.
    expect((await post({ action: "delete-all" })).body).toMatchObject({ ok: true, deleted: 1, backup: { enabled: false, generation: 2 } });
    expect(state.fixture.bucket.has(key("r2", 1))).toBe(false);
  });
});

describe("fix round 1 — finding 4: cleanup outside the lock never removes a later tombstone", () => {
  it("a delete made while delete-all is deleting the object keeps its tombstone (same key)", async () => {
    await enable();
    await backUp("r1", 0);
    // While the switch-off deletes the object (after its lock), she deletes
    // the photo on another phone: the row becomes a tombstone, same key.
    state.fixture.during = (deleting) => {
      const row = state.fixture.backend.rows.get(`${U}|photoEntries|r1`);
      if (deleting === KEY0 && row) row.deletedAt = 99;
    };
    expect((await post({ action: "delete-all", generation: 0 })).body).toMatchObject({ ok: true, deleted: 0 });
    expect(state.fixture.backend.rows.get(`${U}|photoEntries|r1`)).toMatchObject({ objectKey: KEY0, deletedAt: 99 });
  });
});

describe("fix round 1 — finding 3: before migration 0018 an opt-out is never acknowledged", () => {
  beforeEach(() => { state.fixture.backend.consentMissing = true; });

  it("a delete-all deletes what it can, answers 503 backup-unavailable, and the phone keeps it queued", async () => {
    state.fixture.backend.rows.set(`${U}|photoEntries|legacy`, {
      userId: U, store: "photoEntries", recordId: "legacy", objectKey: key("legacy", 0), contentType: "image/jpeg",
      bytes: 3, payload: null, updatedAt: 1, deletedAt: null, serverUpdatedAt: 1,
    });
    state.fixture.bucket.set(key("legacy", 0), Uint8Array.of(1));
    const answer = await post({ action: "delete-all" });
    expect(answer.status).toBe(503);
    expect(answer.body).toMatchObject({ ok: false, reason: "backup-unavailable" });
    expect(state.fixture.bucket.has(key("legacy", 0))).toBe(false);
  });

  it("a failed deletion leaves a live row; the retry after the migration records OFF, so it never counts as consent", async () => {
    state.fixture.backend.rows.set(`${U}|photoEntries|legacy`, {
      userId: U, store: "photoEntries", recordId: "legacy", objectKey: key("legacy", 0), contentType: "image/jpeg",
      bytes: 3, payload: null, updatedAt: 1, deletedAt: null, serverUpdatedAt: 1,
    });
    state.fixture.failDeletes.add(key("legacy", 0));
    expect((await post({ action: "delete-all" })).status).toBe(503);
    // Migration 0018 runs; storage works again; the phone's queued retry.
    state.fixture.backend.consentMissing = false;
    state.fixture.failDeletes.clear();
    expect((await post({ action: "delete-all" })).body).toMatchObject({ ok: true, backup: { enabled: false, generation: 1 } });
    expect((await list()).backup).toEqual({ enabled: false, generation: 1 });
  });
});
