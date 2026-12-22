import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "@/lib/db";
import { resetSyncAvailability } from "@/lib/sync/client";
import {
  fetchSharedViews,
  flushPendingSharing,
  publishCompanionSnapshot,
  readSharingPreview,
  readSharingView,
  switchSharedField,
  switchSharingLevel,
} from "@/lib/sharing/client";
import { clearSharingPendingState, SHARING_PENDING_KEY } from "@/lib/sharing/levels";

// Wave 0 item 0.7 (A07) — the phone half of "off means off" for sharing
// levels: a switch-off applies on the phone at once, is kept outside the
// synced profile, survives a restart, and is retried until the server
// confirms; a switch-on waits for the server; a stale change ends with the
// phone showing the server's levels. The server here is a small fake with the
// real route's contract (revision-checked `set-levels` and `publish`).

const ME = "account-me";
const PREGNANCY = "preg-1";

interface Fake {
  revision: number;
  levels: { peso: boolean; pataditas: boolean; fotos: boolean };
  publishes: Record<string, unknown>[];
  online: boolean;
  /** Plan 2.9: her field choices, or undefined for a server that never mentions them. */
  fields?: { babyName: boolean; nextAppointmentAt: boolean; birth?: boolean };
  /** Plan 2.2: the server holds a birth, so a publish that says nothing about one is kept out. */
  holdsBirth?: boolean;
  /** What a pull returns; "down" answers 500. */
  pull?: unknown[] | "down";
  /** Answer set-levels with an F01 account-mismatch 409. */
  mismatch: boolean;
}
let server: Fake;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
const sharing = () => ({ revision: server.revision, levels: { ...server.levels } });

async function fakeFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  if (!server.online) throw new TypeError("offline");
  const url = new URL(String(input), "http://app.test");
  if (url.pathname === "/api/v1/auth-status") return json({ signedIn: true, accountId: ME, accountRequired: true, providers: [] });
  if (url.pathname === "/api/v1/sync") {
    if (server.pull === "down") return json({ error: "?" }, 500);
    const push = init?.method === "POST" ? (JSON.parse(String(init.body)) as { records: { store: string; recordId: string }[] }).records : [];
    return json({ records: server.pull ?? [], results: push.map((r) => ({ store: r.store, recordId: r.recordId, outcome: "accepted" })), serverTime: Date.now(), accountId: ME });
  }
  if (url.pathname !== "/api/v1/sharing") return json({ error: "?" }, 404);
  if (!init?.method || init.method === "GET") {
    return json({ views: [{ pregnancyId: PREGNANCY, role: "owner", snapshot: null, members: [], sharing: sharing(), fields: server.fields }] });
  }
  const body = JSON.parse(String(init.body)) as Record<string, unknown>;
  if (body.action === "set-levels") {
    if (server.mismatch) return json({ error: "otra cuenta", reason: "account-mismatch" }, 409);
    if (body.revision !== server.revision) return json({ ok: false, reason: "revision-conflict", sharing: sharing(), pregnancyId: PREGNANCY }, 409);
    server.levels = { ...(body.levels as Fake["levels"]) };
    server.revision += 1;
    return json({ ok: true, sharing: sharing(), pregnancyId: PREGNANCY });
  }
  if (body.action === "set-field") {
    if (server.mismatch) return json({ error: "otra cuenta", reason: "account-mismatch" }, 409);
    server.fields = { ...server.fields!, [body.field as string]: body.shared as boolean };
    return json({ ok: true, fields: server.fields, sharing: sharing(), pregnancyId: PREGNANCY });
  }
  if (body.action === "publish") {
    server.publishes.push(body);
    if (body.revision !== server.revision) return json({ ok: false, reason: "revision-conflict", sharing: sharing(), fields: server.fields, pregnancyId: PREGNANCY }, 409);
    const kept = body.phase === "born" ? !server.fields?.birth : server.holdsBirth && body.phase !== "pregnancy";
    return json({ ok: true, sharing: sharing(), fields: server.fields, pregnancyId: PREGNANCY, ...(kept ? { kept: true } : {}) });
  }
  return json({ error: "?" }, 400);
}

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(k: string) { return this.map.get(k) ?? null; }
  setItem(k: string, v: string) { this.map.set(k, String(v)); }
  removeItem(k: string) { this.map.delete(k); }
}

beforeEach(async () => {
  server = { revision: 3, levels: { peso: true, pataditas: true, fotos: false }, publishes: [], online: true, mismatch: false };
  resetSyncAvailability();
  Object.defineProperty(globalThis, "localStorage", { value: new MemoryStorage(), configurable: true });
  vi.stubGlobal("location", { origin: "http://app.test" });
  vi.stubGlobal("fetch", fakeFetch);
  await db().profile.add({ createdAt: 1, sharing: { peso: true, pataditas: true, fotos: false } } as never);
  await db().syncState.put({ key: "default", lastPulledAt: 0, accountId: ME });
  await db().weightEntries.add({ uid: "w1", date: 10, kg: 68.4 } as never);
  // The owner opened Familia once: the phone knows the server's levels.
  await fetchSharedViews();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const lastPublish = () => server.publishes.at(-1) as { revision?: number; extras?: { weightGrams: number | null }; sharing?: unknown };

describe("0.7 — a sharing switch-off never waits for the network", () => {
  it("offline: the next publish carries no weight; restart keeps it pending; it is confirmed when back online", async () => {
    server.online = false;
    expect(await switchSharingLevel("peso", false)).toBe("pending");
    expect((await readSharingView()).pendingOff).toEqual(["peso"]);
    expect(JSON.parse(localStorage.getItem(SHARING_PENDING_KEY)!)).toMatchObject({ accountId: ME, pregnancyId: PREGNANCY, pendingOff: ["peso"] });
    // A restart: everything in memory is gone, the stored key is not.
    resetSyncAvailability();
    expect((await readSharingView()).levels.peso).toBe(false);

    server.online = true;
    expect(await flushPendingSharing()).toBe(true);
    expect(server.levels.peso).toBe(false);
    expect((await readSharingView()).pendingOff).toEqual([]);
    // And the publish that follows carries the revision, no weight, no levels.
    expect(await publishCompanionSnapshot()).toBe(true);
    expect(lastPublish().extras?.weightGrams).toBeNull();
    expect(lastPublish().revision).toBe(server.revision);
    expect(lastPublish()).not.toHaveProperty("sharing");
  });

  it("before the server confirms, a publish already leaves the weight out", async () => {
    server.online = false;
    await switchSharingLevel("peso", false);
    server.online = true;
    server.mismatch = true; // the switch-off cannot land yet
    await publishCompanionSnapshot();
    expect(lastPublish().extras?.weightGrams).toBeNull();
    expect((await readSharingView()).pendingOff).toEqual(["peso"]);
  });

  it("an account-mismatch 409 is not a revision conflict: the switch-off stays pending", async () => {
    server.mismatch = true;
    expect(await switchSharingLevel("peso", false)).toBe("pending");
    expect(server.levels.peso).toBe(true);
    expect((await readSharingView()).pendingOff).toEqual(["peso"]);
  });

  it("a pending OFF survives a revision conflict: applied on top of the server's current levels, never a stale ON", async () => {
    server.online = false;
    await switchSharingLevel("peso", false);
    // Meanwhile another phone switched pataditas off (revision 4).
    server.levels = { peso: true, pataditas: false, fotos: false };
    server.revision = 4;
    server.online = true;
    expect(await flushPendingSharing()).toBe(true);
    expect(server.levels).toEqual({ peso: false, pataditas: false, fotos: false });
  });

  it("a stale switch-on is refused and the phone ends up showing the server's levels", async () => {
    server.levels = { peso: false, pataditas: false, fotos: false };
    server.revision = 3;
    await fetchSharedViews(); // phone at revision 3, all off
    server.levels = { peso: false, pataditas: true, fotos: false };
    server.revision = 5; // changed on another phone
    expect(await switchSharingLevel("peso", true)).toBe("conflict");
    expect(server.levels.peso).toBe(false);
    expect((await readSharingView()).levels).toEqual({ peso: false, pataditas: true, fotos: false });
  });

  it("opposite: online, switching on with the current revision works and the publish carries the weight", async () => {
    server.levels = { peso: false, pataditas: false, fotos: false };
    await fetchSharedViews();
    expect(await switchSharingLevel("peso", true)).toBe("done");
    expect(server.levels.peso).toBe(true);
    await publishCompanionSnapshot();
    expect(lastPublish().extras?.weightGrams).toBe(68_400);
  });

  it("switching on offline needs the server's yes: nothing changes", async () => {
    server.levels = { peso: false, pataditas: false, fotos: false };
    await fetchSharedViews();
    server.online = false;
    expect(await switchSharingLevel("peso", true)).toBe("needs-connection");
    expect((await readSharingView()).levels.peso).toBe(false);
  });

  it("another phone's profile.sharing arriving through sync is not an instruction to the server", async () => {
    server.levels = { peso: false, pataditas: false, fotos: false };
    await fetchSharedViews();
    // Sync writes another phone's copy with peso on.
    await db().profile.toCollection().modify({ sharing: { peso: true, pataditas: true, fotos: false } });
    await publishCompanionSnapshot();
    expect(lastPublish().extras?.weightGrams).toBeNull();
    expect(server.levels.peso).toBe(false);
  });

  it("review finding: with no stored state, a switch-off never sends the synced copy's other levels", async () => {
    localStorage.removeItem(SHARING_PENDING_KEY);
    server.levels = { peso: true, pataditas: false, fotos: false };
    server.revision = 0;
    // Another phone's synced copy says pataditas is on.
    await db().profile.toCollection().modify({ sharing: { peso: true, pataditas: true, fotos: false } });
    expect(await switchSharingLevel("peso", false)).toBe("done");
    expect(server.levels).toEqual({ peso: false, pataditas: false, fotos: false });
  });

  it("review finding: switching a level back on supersedes its pending switch-off", async () => {
    server.mismatch = true;
    await switchSharingLevel("peso", false); // pending: the server refused the account
    server.mismatch = false;
    server.levels = { peso: true, pataditas: true, fotos: false };
    await fetchSharedViews();
    expect(await switchSharingLevel("peso", true)).toBe("done");
    expect((await readSharingView()).pendingOff).toEqual([]);
    expect(await flushPendingSharing()).toBe(true);
    expect(server.levels.peso).toBe(true);
  });

  it("review finding: with storage blocked, a switch-off reports failure instead of done", async () => {
    Object.defineProperty(globalThis, "localStorage", {
      value: { getItem: () => null, setItem: () => { throw new Error("blocked"); }, removeItem: () => undefined },
      configurable: true,
    });
    expect(await switchSharingLevel("peso", false)).toBe("failed");
  });

  it("a wipe clears the pending key, and a late answer does not recreate it", async () => {
    server.online = false;
    await switchSharingLevel("peso", false);
    clearSharingPendingState();
    await db().syncState.delete("default");
    server.online = true;
    await flushPendingSharing();
    expect(localStorage.getItem(SHARING_PENDING_KEY)).toBeNull();
  });
});

describe("plan 2.9 — the phone sends an optional field only when she shares it", () => {
  const CONTROL = Date.now() + 5 * 86_400_000;
  const sent = () => server.publishes.map((p) => [p.babyName, p.nextAppointmentAt]);

  beforeEach(async () => {
    const profile = (await db().profile.toArray())[0]!;
    await db().profile.update(profile.id!, { nextAppointment: CONTROL, babies: [{ name: "Silvia" }] } as never);
  });

  it("does not know her choices: sends neither, and there is no preview", async () => {
    expect(await publishCompanionSnapshot()).toBe(true);
    expect(sent()).toEqual([[null, null]]);
    expect(await readSharingPreview()).toBeNull();
  });

  it("learns them from the first answer and sends what she shares right after", async () => {
    server.fields = { babyName: true, nextAppointmentAt: false };
    expect(await publishCompanionSnapshot()).toBe(true);
    expect(sent()).toEqual([[null, null], ["Silvia", null]]);
    // Known from now on: one publish each time.
    await publishCompanionSnapshot();
    expect(sent()).toHaveLength(3);
    expect(sent().at(-1)).toEqual(["Silvia", null]);
  });

  it("the preview is what the publish sends", async () => {
    server.fields = { babyName: true, nextAppointmentAt: true };
    await publishCompanionSnapshot();
    const preview = (await readSharingPreview())!;
    const published = server.publishes.at(-1)!;
    for (const field of ["week", "dueDate", "nextAppointmentAt", "babyName"] as const) {
      expect(preview.snapshot[field]).toBe(published[field]);
    }
    expect(preview.extras).toEqual(published.extras);
    expect(preview.snapshot.babyName).toBe("Silvia");
  });

  it("leaving one out: confirmed by the server, gone from the preview and the next publish", async () => {
    server.fields = { babyName: true, nextAppointmentAt: true };
    await publishCompanionSnapshot();
    expect(await switchSharedField("babyName", false)).toBe("done");
    expect((await readSharingPreview())?.snapshot.babyName).toBeNull();
    await publishCompanionSnapshot();
    expect(sent().at(-1)).toEqual([null, CONTROL]);
    // Shared again: the current value goes out at once.
    expect(await switchSharedField("babyName", true)).toBe("done");
    expect(sent().at(-1)).toEqual(["Silvia", CONTROL]);
  });

  it("offline or another account: nothing changes and the switch still says shared", async () => {
    server.fields = { babyName: true, nextAppointmentAt: true };
    await publishCompanionSnapshot();
    server.mismatch = true;
    expect(await switchSharedField("babyName", false)).toBe("account-mismatch");
    server.mismatch = false;
    server.online = false;
    expect(await switchSharedField("babyName", false)).not.toBe("done");
    expect((await readSharingPreview())?.fields.babyName).toBe(true);
    expect(server.fields.babyName).toBe(true);
  });

  it("switching a level afterwards does not forget the choices", async () => {
    server.fields = { babyName: false, nextAppointmentAt: true };
    await publishCompanionSnapshot();
    expect(await switchSharingLevel("peso", false)).toBe("done");
    expect((await readSharingPreview())?.fields).toEqual({ babyName: false, nextAppointmentAt: true, birth: false });
  });
});

describe("plan 2.2 — what the phone sends once the baby was born", () => {
  const DAY = 86_400_000;
  const BIRTH = new Date(new Date().setHours(0, 0, 0, 0) - 23 * DAY).getTime(); // 3 weeks and 2 days
  const LMP = BIRTH - 275 * DAY;
  const SHARED = { babyName: true, nextAppointmentAt: true, birth: true };
  const row = async () => (await db().pregnancy.toArray())[0]!;
  const phases = () => server.publishes.map((p) => p.phase);

  beforeEach(async () => {
    const profile = (await db().profile.toArray())[0]!;
    await db().profile.update(profile.id!, { nextAppointment: Date.now() + 5 * DAY, babies: [{ name: "Silvia" }] } as never);
    await db().pregnancy.add({ lmpDate: LMP, dueDate: LMP + 280 * DAY, birthDate: BIRTH, birthRecordedAt: Date.now() } as never);
  });

  it("she has not said yes: nothing at all is sent, whether or not the phone knew that", async () => {
    server.fields = { ...SHARED, birth: false };
    expect(await publishCompanionSnapshot()).toBe(false);
    expect(await publishCompanionSnapshot()).toBe(false);
    expect(server.publishes).toEqual([]);
    expect(await readSharingPreview()).toMatchObject({ birth: "untold", snapshot: { born: false, week: null, babyName: null } });
  });

  it("a server that does not say: nothing is sent", async () => {
    expect(await publishCompanionSnapshot()).toBe(false);
    expect(server.publishes).toEqual([]);
  });

  it("her yes sends the age in weeks; no date, week, control, weight or kicks leaves the phone", async () => {
    server.fields = { ...SHARED, birth: false };
    await publishCompanionSnapshot();
    expect(await switchSharedField("birth", true)).toBe("done");
    expect(server.publishes).toEqual([{
      action: "publish", phase: "born", babyAgeWeeks: 3, babyName: "Silvia", week: null, dueDate: null, nextAppointmentAt: null,
      revision: 3, extras: { weightGrams: null, weightAt: null, kickCount: null, kickAt: null },
    }]);
    expect(await readSharingPreview()).toMatchObject({ birth: "told", snapshot: { born: true, babyAgeWeeks: 3, babyName: "Silvia" } });
  });

  it("in Planeando nothing is sent, even with her earlier yes", async () => {
    server.fields = SHARED;
    const profile = (await db().profile.toArray())[0]!;
    await db().profile.update(profile.id!, { mode: "planeando" } as never);
    expect(await publishCompanionSnapshot()).toBe(false);
    expect(server.publishes).toEqual([]);
    expect((await readSharingPreview())?.birth ?? "held").toBe("held");
  });

  it("a phone that has not heard of Planeando, or cannot check, says nothing about the birth", async () => {
    server.fields = SHARED;
    server.pull = "down";
    expect(await publishCompanionSnapshot()).toBe(false);
    expect(server.publishes).toEqual([]);
    const { id, ...profile } = (await db().profile.toArray())[0]!;
    const later = Date.now() + 60_000;
    server.pull = [{ store: "profile", recordId: (profile as { uid?: string }).uid!, payload: { ...profile, mode: "planeando" }, updatedAt: later, deletedAt: null, serverUpdatedAt: later }];
    expect(await publishCompanionSnapshot()).toBe(false);
    expect((await db().profile.get(id!))?.mode).toBe("planeando");
    expect(server.publishes).toEqual([]);
  });

  it("undone: goes back to the week only after sync confirms this phone is current", async () => {
    server.fields = SHARED;
    server.holdsBirth = true;
    await db().pregnancy.update((await row()).id!, { birthDate: undefined, birthRecordedAt: undefined });
    server.pull = "down";
    expect(await publishCompanionSnapshot()).toBe(false);
    expect(phases()).not.toContain("pregnancy");
    server.pull = [];
    expect(await publishCompanionSnapshot()).toBe(true);
    expect(phases().at(-1)).toBe("pregnancy");
    expect(server.publishes.at(-1)).toMatchObject({ week: expect.any(Number) });
    expect(server.publishes.at(-1)).not.toHaveProperty("babyAgeWeeks");
  });

  it("a second phone that had not synced learns of the birth first, and sends that instead of a week", async () => {
    server.fields = SHARED;
    server.holdsBirth = true;
    const current = await row();
    const { id, ...payload } = current;
    const uid = (current as { uid?: string }).uid!;
    await db().pregnancy.update(id!, { birthDate: undefined, birthRecordedAt: undefined });
    const later = Date.now() + 60_000;
    server.pull = [{ store: "pregnancy", recordId: uid, payload, updatedAt: later, deletedAt: null, serverUpdatedAt: later }];
    expect(await publishCompanionSnapshot()).toBe(true);
    expect((await row()).birthDate).toBe(BIRTH);
    // The first try says nothing about a birth, and the server refuses it.
    expect(phases()).toEqual([undefined, "born"]);
  });

  it("Planeando without a birth on this phone never claims a pregnancy over one the family knows", async () => {
    server.fields = SHARED;
    server.holdsBirth = true;
    await db().pregnancy.update((await row()).id!, { birthDate: undefined, birthRecordedAt: undefined });
    const profile = (await db().profile.toArray())[0]!;
    await db().profile.update(profile.id!, { mode: "planeando" } as never);
    expect(await publishCompanionSnapshot()).toBe(false);
    expect(phases()).not.toContain("pregnancy");
    expect(phases()).not.toContain("born");
  });

  it("an ordinary pregnancy publish carries neither a phase nor an age", async () => {
    server.fields = { ...SHARED, birth: false };
    await db().pregnancy.update((await row()).id!, { birthDate: undefined, birthRecordedAt: undefined });
    expect(await publishCompanionSnapshot()).toBe(true);
    for (const post of server.publishes) {
      expect(post).not.toHaveProperty("phase");
      expect(post).not.toHaveProperty("babyAgeWeeks");
    }
  });
});
