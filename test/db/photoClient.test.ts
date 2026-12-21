import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PhotoRouteFixture } from "@/test/support/photoRouteHarness";

// The real device half of photo backup (lib/photos/client.ts) against the REAL
// `/api/v1/photos` route handlers (wave 0 item 0.6, correction 12: this file
// used to re-implement the route, so a route change could pass here while
// breaking phones). Only auth, the database connection and storage are
// mocked: a Map backend for MySQL (test/support/memoryPhotosBackend.ts), a
// FIFO mutex for the account lock and a Map for the bucket.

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

import { NextRequest } from "next/server";
import { db, wipeAllData } from "@/lib/db";
import { importBackup } from "@/lib/backup";
import {
  deleteRemotePhoto,
  pendingPhotoDeletions,
  setPhotoBackup,
  startPhotoSync,
  syncPhotos,
  resumePhotoSyncAfterFailedWipe,
} from "@/lib/photos/client";
import { resetSyncAvailability } from "@/lib/sync/client";
import { markPhotoDeleted, recordPhoto } from "@/lib/server/photos";
import { addUser, photoRouteFixture } from "@/test/support/photoRouteHarness";
import type { MemoryPhotosBackend } from "@/test/support/memoryPhotosBackend";
import { GET as photosGET, POST as photosPOST } from "@/app/api/v1/photos/route";

const ME = "account-me";
const B_ACCOUNT = "account-other";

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

let backend: MemoryPhotosBackend;
let bucket: Map<string, Uint8Array>;
let requests: string[];
/** Called while the bucket receives a PUT (0.6: to switch off mid-upload). */
let onPut: (() => void | Promise<void>) | null;

const setSession = (account: string | null) => { state.fixture.session = account; };
const setBucketDeleteFails = (fails: boolean) => { state.fixture.failAll = fails; };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** Hand a phone's request to the real route handler, as the browser would. */
async function photosServer(init: RequestInit | undefined, url: URL): Promise<Response> {
  const headers = new Headers(init?.headers);
  headers.set("Sec-Fetch-Site", "same-origin");
  const request = new NextRequest(url, { method: init?.method ?? "GET", headers, body: init?.body as string | undefined });
  const response = !init?.method || init.method === "GET" ? await photosGET(request) : await photosPOST(request);
  return new Response(await response!.text(), { status: response!.status, headers: response!.headers });
}

async function serve(input: string | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input), "http://app.test");
  const action = typeof init?.body === "string" ? ` ${JSON.parse(init.body).action ?? ""}` : "";
  requests.push(`${init?.method ?? "GET"} ${url.pathname}${action}`);
  if (url.hostname === "bucket.test") {
    const objectKey = url.pathname.slice(1);
    if (init?.method === "PUT") {
      await onPut?.();
      bucket.set(objectKey, new Uint8Array(await (init.body as Blob).arrayBuffer()));
      return new Response(null, { status: 200 });
    }
    const bytes = bucket.get(objectKey);
    return bytes ? new Response(new Blob([bytes as BlobPart], { type: "image/jpeg" })) : new Response(null, { status: 404 });
  }
  // ensureAccountLink asks auth-status before the sync probe (signed-out
  // visitors send no /api/v1/sync request).
  const session = state.fixture.session;
  if (url.pathname === "/api/v1/auth-status") {
    return json({ signedIn: Boolean(session), accountId: session ?? null, accountRequired: true, providers: [] });
  }
  if (url.pathname === "/api/v1/sync") {
    return session ? json({ records: [], serverTime: Date.now(), accountId: session }) : json({ error: "x" }, 401);
  }
  return photosServer(init, url);
}

beforeEach(() => {
  state.fixture = photoRouteFixture();
  for (const id of [ME, B_ACCOUNT, "account-previous"]) addUser(state.fixture, id);
  state.fixture.session = ME;
  backend = state.fixture.backend;
  bucket = state.fixture.bucket;
  requests = [];
  onPut = null;
  resetSyncAvailability();
  resumePhotoSyncAfterFailedWipe();
  Object.defineProperty(globalThis, "localStorage", { value: new MemoryStorage(), configurable: true });
  vi.stubGlobal("location", { origin: "http://app.test" });
  vi.stubGlobal("addEventListener", () => {});
  vi.stubGlobal("removeEventListener", () => {});
  vi.stubGlobal("fetch", serve);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const jpeg = () => new Blob([Uint8Array.from([0xff, 0xd8, 0xff, 1, 2, 3])], { type: "image/jpeg" });

/**
 * Backup switched on ON THIS PHONE: the profile row, the account link, then
 * the real switch (0.6: it asks the server and stores this phone's agreement).
 */
async function backupOn(linkedTo: string | undefined = ME) {
  await db().profile.add({ photoBackup: false, createdAt: 1 } as never);
  if (linkedTo) await db().syncState.put({ key: "default", lastPulledAt: 0, accountId: linkedTo });
  if (linkedTo === state.fixture.session) {
    expect(await setPhotoBackup(true)).toBe("done");
  } else {
    // A phone whose data belongs to another account cannot switch on; model
    // the synced flag it already had.
    await db().profile.toCollection().modify({ photoBackup: true });
  }
}

/** The synced `profile.photoBackup` flag only: on another phone, not here. */
async function syncedFlagOnly(linkedTo: string = ME) {
  await db().profile.add({ photoBackup: true, createdAt: 1 } as never);
  await db().syncState.put({ key: "default", lastPulledAt: 0, accountId: linkedTo });
}

const objectKeyOf = (account: string, uid: string) => `fotos/${account}/photoEntries/${uid}`;

describe("N2 — the marks are checked against the server", () => {
  it("re-uploads a photo marked uploaded whose server copy is gone", async () => {
    await backupOn();
    await db().photoEntries.add({ week: 12, blob: jpeg(), createdAt: 10, uploadedAt: 99 } as never);
    expect(backend.rows.size).toBe(0); // e.g. another device opted out: every copy deleted

    const summary = await syncPhotos();

    expect(summary).toMatchObject({ outcome: "ok", uploaded: 1 });
    expect([...backend.rows.values()].filter((row) => row.deletedAt === null)).toHaveLength(1);
  });
});

describe("F03 — deletions are jobs, not hopes", () => {
  it("an offline delete is queued, never restored, and sent when back online", async () => {
    await backupOn();
    const uid = "11111111-1111-4111-8111-111111111111";
    await db().photoEntries.add({ uid, week: 12, blob: jpeg(), createdAt: 10 } as never);
    await syncPhotos();
    expect(backend.rows.get(`${ME}|photoEntries|${uid}`)?.deletedAt).toBeNull();

    // Offline: the remote delete fails, the local row goes anyway.
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("offline");
    });
    await deleteRemotePhoto("photoEntries", uid);
    await db().photoEntries.where("uid").equals(uid).delete();
    expect(pendingPhotoDeletions()).toBe(1);
    // Back online.
    vi.stubGlobal("fetch", serve);

    await syncPhotos();

    expect(await db().photoEntries.where("uid").equals(uid).count()).toBe(0); // not resurrected
    expect(backend.rows.get(`${ME}|photoEntries|${uid}`)?.deletedAt).not.toBeNull();
    expect(pendingPhotoDeletions()).toBe(0);
  });

  it("a photo deleted on another device stays here but is never uploaded again", async () => {
    await backupOn();
    const uid = "22222222-2222-4222-8222-222222222222";
    await db().photoEntries.add({ uid, week: 12, blob: jpeg(), createdAt: 10 } as never);
    await syncPhotos();
    await markPhotoDeleted(backend, ME, "photoEntries", uid, Date.now());

    await syncPhotos();
    await syncPhotos();

    const local = await db().photoEntries.where("uid").equals(uid).first();
    expect(local).toBeDefined();
    expect(local?.remoteDeletedAt).toBeTypeOf("number");
    expect(backend.rows.get(`${ME}|photoEntries|${uid}`)?.deletedAt).not.toBeNull();
  });

  it("an opt-out the server could not complete is reported and retried", async () => {
    await backupOn();
    await db().photoEntries.add({ week: 12, blob: jpeg(), createdAt: 10 } as never);
    await syncPhotos();
    setBucketDeleteFails(true);

    expect(await setPhotoBackup(false)).toBe("pending");
    expect(pendingPhotoDeletions()).toBe(1);
    expect([...backend.rows.values()].some((row) => row.deletedAt === null)).toBe(true); // the key is kept

    setBucketDeleteFails(false);
    await syncPhotos();
    expect(pendingPhotoDeletions()).toBe(0);
    expect([...backend.rows.values()].filter((row) => row.store === "photoEntries")).toHaveLength(0);
  });
});

describe("F01 — another account's phone sends nothing", () => {
  it("does not list, upload or download when the data belongs to another account", async () => {
    await backupOn("account-previous");
    await db().photoEntries.add({ week: 12, blob: jpeg(), createdAt: 10 } as never);
    await recordPhoto(backend, ME, { store: "photoEntries", recordId: "theirs", objectKey: "fotos/x", contentType: "image/jpeg", bytes: 6, payload: null, updatedAt: 1 }, 1);

    const summary = await syncPhotos();

    expect(summary.outcome).toBe("account-mismatch");
    expect(requests.filter((r) => r.includes("/api/v1/photos"))).toEqual([]);
    expect(await db().photoEntries.count()).toBe(1);
  });

  it("turning backup off on such a phone deletes nobody's copies", async () => {
    await backupOn("account-previous");
    await recordPhoto(backend, ME, { store: "photoEntries", recordId: "theirs", objectKey: "fotos/x", contentType: "image/jpeg", bytes: 6, payload: null, updatedAt: 1 }, 1);
    expect(await setPhotoBackup(false)).toBe("account-mismatch");
    expect(backend.rows.size).toBe(1);
  });
});

describe("F10 — it runs by itself", () => {
  it("a new phone with photoBackup synced restores without touching the switch", async () => {
    const uid = "33333333-3333-4333-8333-333333333333";
    bucket.set(objectKeyOf(ME, uid), Uint8Array.from([0xff, 0xd8, 0xff]));
    await recordPhoto(backend, ME, { store: "photoEntries", recordId: uid, objectKey: objectKeyOf(ME, uid), contentType: "image/jpeg", bytes: 3, payload: { week: 20, createdAt: 5 }, updatedAt: 5 }, 5);
    await syncedFlagOnly();

    const stop = startPhotoSync(0);
    await vi.waitFor(async () => expect(await db().photoEntries.count()).toBe(1), { timeout: 3000 });
    stop();
    expect((await db().photoEntries.toArray())[0]?.week).toBe(20);
  });
});

describe("0.6 — off means off, on this phone and from another", () => {
  it("switching on on another phone does not make this phone upload; it only restores", async () => {
    // Phone A switched it on: the server is on and the flag synced here.
    await setPhotoBackupOnServer();
    await syncedFlagOnly();
    await db().photoEntries.add({ week: 12, blob: jpeg(), createdAt: 10 } as never);

    const summary = await syncPhotos();

    expect(summary).toMatchObject({ outcome: "ok", uploaded: 0 });
    expect(requests.filter((r) => r.includes("upload-url") || r.includes("confirm"))).toEqual([]);
    expect(state.fixture.signed).toEqual([]);
  });

  it("off on phone A ends phone B's agreement: refused, nothing stored, photo kept and NOT marked deleted", async () => {
    await backupOn();
    // Phone A (not this phone) switches off: generation 0 ends.
    const off = await photosPOST(new NextRequest("http://app.test/api/v1/photos", {
      method: "POST", headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" },
      body: JSON.stringify({ action: "delete-all", generation: 0 }),
    }));
    expect(off!.status).toBe(200);
    await db().photoEntries.add({ week: 12, blob: jpeg(), createdAt: 10 } as never);

    const summary = await syncPhotos();

    expect(summary).toMatchObject({ outcome: "ok", uploaded: 0, stoppedElsewhere: true });
    expect(state.fixture.signed).toEqual([]);
    expect([...backend.rows.values()].filter((row) => row.store === "photoEntries")).toEqual([]);
    const local = (await db().photoEntries.toArray())[0];
    expect(local?.remoteDeletedAt).toBeUndefined();
    expect(local?.uploadedAt).toBeUndefined();
    // And it stays off on this phone: a later run uploads nothing either.
    await syncPhotos();
    expect(state.fixture.signed).toEqual([]);
  });

  it("an upload refused mid-run (switched off elsewhere after listing) stops and is not marked deleted", async () => {
    await backupOn();
    await db().photoEntries.add({ week: 12, blob: jpeg(), createdAt: 10 } as never);
    await db().photoEntries.add({ week: 13, blob: jpeg(), createdAt: 11 } as never);
    onPut = async () => {
      onPut = null;
      // Phone A switches off while this phone's first PUT is on the wire.
      await photosPOST(new NextRequest("http://app.test/api/v1/photos", {
        method: "POST", headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" },
        body: JSON.stringify({ action: "delete-all", generation: 0 }),
      }));
    };

    const summary = await syncPhotos();

    expect(summary).toMatchObject({ uploaded: 0, pending: 2, stoppedElsewhere: true });
    expect([...backend.rows.values()].filter((row) => row.store === "photoEntries" && row.deletedAt === null)).toEqual([]);
    expect((await db().photoEntries.toArray()).every((row) => row.remoteDeletedAt === undefined)).toBe(true);
    expect(state.fixture.signed).toHaveLength(1);
  });

  it("switching off on this phone during a PUT sends no confirm", async () => {
    await backupOn();
    await db().photoEntries.add({ week: 12, blob: jpeg(), createdAt: 10 } as never);
    onPut = () => { localStorage.removeItem("mibebe.photos.uploadAgreement"); };

    await syncPhotos();

    expect(requests.some((r) => r.endsWith(" confirm"))).toBe(false);
    expect([...backend.rows.values()].filter((row) => row.store === "photoEntries")).toEqual([]);
  });

  it("a delete while backup is off on this phone still removes the server copy", async () => {
    const uid = "55555555-5555-4555-8555-555555555555";
    bucket.set(objectKeyOf(ME, uid), Uint8Array.of(1));
    await recordPhoto(backend, ME, { store: "photoEntries", recordId: uid, objectKey: objectKeyOf(ME, uid), contentType: "image/jpeg", bytes: 1, payload: null, updatedAt: 1 }, 1);
    // Linked to the account, backup off here (it was uploaded from another phone).
    await db().profile.add({ photoBackup: false, createdAt: 1 } as never);
    await db().syncState.put({ key: "default", lastPulledAt: 0, accountId: ME });

    await deleteRemotePhoto("photoEntries", uid);

    expect(backend.rows.get(`${ME}|photoEntries|${uid}`)?.deletedAt).not.toBeNull();
    expect(bucket.has(objectKeyOf(ME, uid))).toBe(false);
    expect(pendingPhotoDeletions()).toBe(0);
    // Deleting never switched backup on.
    expect((await db().profile.toArray())[0]?.photoBackup).toBe(false);
    expect(localStorage.getItem("mibebe.photos.uploadAgreement")).toBeNull();
  });

  it("a phone never linked to an account sends nothing when a photo is deleted (opposite failure)", async () => {
    await db().profile.add({ photoBackup: false, createdAt: 1 } as never);
    await deleteRemotePhoto("photoEntries", "66666666-6666-4666-8666-666666666666");
    expect(requests).toEqual([]);
    expect(pendingPhotoDeletions()).toBe(0);
  });

  it("switching off then on again uploads with the new generation", async () => {
    await backupOn();
    await db().photoEntries.add({ week: 12, blob: jpeg(), createdAt: 10 } as never);
    await syncPhotos();
    expect(await setPhotoBackup(false)).toBe("done");
    expect(await setPhotoBackup(true)).toBe("done");
    const summary = await syncPhotos();
    expect(summary).toMatchObject({ outcome: "ok", uploaded: 1 });
    expect(state.fixture.signed.at(-1)).toMatch(/\.g1$/);
  });

  it("a switch-off superseded by a newer switch-on elsewhere says so instead of claiming off", async () => {
    await backupOn(); // this phone agreed to generation 0
    // Meanwhile another phone switched off (generation 1) and on again.
    await photosPOST(new NextRequest("http://app.test/api/v1/photos", {
      method: "POST", headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" },
      body: JSON.stringify({ action: "delete-all", generation: 0 }),
    }));
    await setPhotoBackupOnServer();

    expect(await setPhotoBackup(false)).toBe("superseded");
    expect(localStorage.getItem("mibebe.photos.offSuperseded")).toBe(ME);
    // Switching on here then off again ends the current generation for everyone.
    expect(await setPhotoBackup(true)).toBe("done");
    expect(await setPhotoBackup(false)).toBe("done");
    expect(backend.consent.get(ME)).toMatchObject({ enabled: false, generation: 2 });
  });

  it("fix round 1, finding 1: the switch-on names the generation it read; a switch-off landing in between changes nothing", async () => {
    await db().profile.add({ photoBackup: false, createdAt: 1 } as never);
    await db().syncState.put({ key: "default", lastPulledAt: 0, accountId: ME });
    // Between this phone's read (generation 0) and its switch-on, another
    // phone switches on and off again (generation 1).
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      if (typeof init?.body === "string" && JSON.parse(init.body).action === "enable") {
        await setPhotoBackupOnServer();
        await photosPOST(new NextRequest("http://app.test/api/v1/photos", {
          method: "POST", headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" },
          body: JSON.stringify({ action: "delete-all", generation: 0 }),
        }));
      }
      return serve(input, init);
    });
    expect(await setPhotoBackup(true)).toBe("failed");
    expect(requests.filter((line) => line.endsWith(" enable"))).toHaveLength(1);
    expect(backend.consent.get(ME)).toMatchObject({ enabled: false, generation: 1 });
    expect(localStorage.getItem("mibebe.photos.uploadAgreement")).toBeNull();
    expect((await db().profile.toArray())[0]?.photoBackup).toBe(false);
    // Opposite: the next tap reads generation 1 and switches on.
    vi.stubGlobal("fetch", serve);
    expect(await setPhotoBackup(true)).toBe("done");
    expect(backend.consent.get(ME)).toMatchObject({ enabled: true, generation: 1 });
  });

  it("switching on needs a connection: offline nothing is stored as agreed", async () => {
    await db().profile.add({ photoBackup: false, createdAt: 1 } as never);
    await db().syncState.put({ key: "default", lastPulledAt: 0, accountId: ME });
    vi.stubGlobal("fetch", async () => { throw new TypeError("offline"); });
    expect(await setPhotoBackup(true)).toBe("needs-connection");
    expect(localStorage.getItem("mibebe.photos.uploadAgreement")).toBeNull();
    expect((await db().profile.toArray())[0]?.photoBackup).toBe(false);
  });
});

describe("A24 — restore reports each outcome", () => {
  it("one restored, one already here, one failed download gives 1/1/1, and the run is not offline", async () => {
    const add = async (uid: string, inBucket: boolean) => {
      if (inBucket) bucket.set(objectKeyOf(ME, uid), Uint8Array.from([0xff, 0xd8, 0xff]));
      await recordPhoto(backend, ME, { store: "photoEntries", recordId: uid, objectKey: objectKeyOf(ME, uid), contentType: "image/jpeg", bytes: 3, payload: { week: 20, createdAt: 5 }, updatedAt: 5 }, 5);
    };
    await add("restore-me", true);
    await add("already-here", true);
    await add("download-throws", true);
    await syncedFlagOnly();
    await db().photoEntries.add({ uid: "already-here", week: 20, blob: jpeg(), createdAt: 5 } as never);
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      if (String(input).includes("download-throws")) throw new TypeError("connection reset");
      return serve(input, init);
    });

    const summary = await syncPhotos();

    expect(summary).toMatchObject({ outcome: "ok", restored: 1, skipped: 1, failed: 1 });
  });
});

/** As if phone A had switched backup on (the server's state only). */
async function setPhotoBackupOnServer() {
  // Fix round 1: phone A names the generation it saw, as the client does.
  const listed = await photosGET(new NextRequest("http://app.test/api/v1/photos", {
    headers: { "Sec-Fetch-Site": "same-origin" },
  }));
  const generation = ((await listed!.json()) as { backup: { generation: number } }).backup.generation;
  const response = await photosPOST(new NextRequest("http://app.test/api/v1/photos", {
    method: "POST", headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" },
    body: JSON.stringify({ action: "enable", generation }),
  }));
  expect(response!.status).toBe(200);
}

describe("queued erasure keeps its original account", () => {
  const A = ME;
  const B = B_ACCOUNT;
  const uid = "44444444-4444-4444-8444-444444444444";

  async function storedPhoto(account: string) {
    await recordPhoto(backend, account, {
      store: "photoEntries", recordId: uid,
      objectKey: objectKeyOf(account, uid),
      contentType: "image/jpeg", bytes: 6, payload: null, updatedAt: 1,
    }, 1);
  }
  const has = (account: string) => backend.rows.has(`${account}|photoEntries|${uid}`);

  it("a pending delete-all survives a wipe without erasing B, and resumes for A", async () => {
    await backupOn();
    await storedPhoto(A);
    await storedPhoto(B);
    setBucketDeleteFails(true);
    expect(await setPhotoBackup(false)).toBe("pending");

    await wipeAllData();
    setSession(B);
    setBucketDeleteFails(false);
    await syncPhotos();
    expect(has(B)).toBe(true);
    expect(has(A)).toBe(true);
    expect(pendingPhotoDeletions()).toBe(1);

    await wipeAllData();
    setSession(A);
    await syncPhotos();
    expect(has(A)).toBe(false);
    expect(has(B)).toBe(true);
    expect(pendingPhotoDeletions()).toBe(0);
  });

  it("a pending individual deletion is not aimed at B's matching record id", async () => {
    await backupOn();
    await storedPhoto(A);
    await storedPhoto(B);
    setBucketDeleteFails(true);
    await deleteRemotePhoto("photoEntries", uid);
    expect(pendingPhotoDeletions()).toBe(1);

    await wipeAllData();
    setSession(B);
    setBucketDeleteFails(false);
    await syncPhotos();
    expect(backend.rows.get(`${B}|photoEntries|${uid}`)?.deletedAt).toBeNull();
    expect(pendingPhotoDeletions()).toBe(1);

    await wipeAllData();
    setSession(A);
    await syncPhotos();
    expect(pendingPhotoDeletions()).toBe(0);
    expect(backend.rows.get(`${A}|photoEntries|${uid}`)?.deletedAt).not.toBeNull();
  });

  it("restoring B's backup preserves A's pending erasure", async () => {
    await backupOn();
    await storedPhoto(A);
    await storedPhoto(B);
    setBucketDeleteFails(true);
    await setPhotoBackup(false);

    await importBackup(new File([JSON.stringify({
      app: "mibebe", version: 3, exportedAt: 1, pin: null, account: B,
      tables: {
        profile: [{ id: 1, createdAt: 1, photoBackup: false }], pregnancy: [],
        journalEntries: [], kickSessions: [], contractionEntries: [], weightEntries: [],
        checklistState: [], photoEntries: [], cycles: [], cycleSettings: [],
        carnePhotos: [], clinical: [], sleepEntries: [], favoriteNames: [],
      },
    })], "account-b.json"), async () => true);
    expect((await db().syncState.get("default"))?.accountId).toBe(B);
    setSession(B);
    setBucketDeleteFails(false);
    await syncPhotos();
    expect(has(B)).toBe(true);
    expect(pendingPhotoDeletions()).toBe(1);
  });

  it("binds legacy jobs before the original account link is wiped", async () => {
    await backupOn();
    await storedPhoto(A);
    await storedPhoto(B);
    localStorage.setItem("mibebe.photos.deleteAllPending", "1");
    await wipeAllData();
    setSession(B);
    await syncPhotos();
    expect(has(B)).toBe(true);
    expect(pendingPhotoDeletions()).toBe(1);

    await wipeAllData();
    setSession(A);
    await syncPhotos();
    expect(has(A)).toBe(false);
  });

  it("never assigns unknown legacy jobs to a newly adopted account, even after another wipe", async () => {
    await storedPhoto(B);
    localStorage.setItem("mibebe.photos.deleteAllPending", "1");
    localStorage.setItem("mibebe.photos.deleteQueue", JSON.stringify([{ store: "photoEntries", recordId: uid }]));
    setSession(B);
    await syncPhotos();
    await wipeAllData();
    await syncPhotos();
    expect(backend.rows.get(`${B}|photoEntries|${uid}`)?.deletedAt).toBeNull();
    expect(pendingPhotoDeletions()).toBe(2);
    expect(requests.filter((request) => request.includes("/api/v1/photos"))).toEqual([]);
  });
});
