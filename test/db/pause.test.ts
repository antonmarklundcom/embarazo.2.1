import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "@/lib/db";
import { resetSyncAvailability } from "@/lib/sync/client";
import { flushPendingPause, isPausedHere, pauseHere, readPauseState, rememberServerPause, resumeHere } from "@/lib/pausa/client";
import { clearPauseState, PAUSE_STATE_KEY } from "@/lib/pausa/state";
import { fetchSharedViews, publishCompanionSnapshot } from "@/lib/sharing/client";
import { refreshWeeklyTips } from "@/lib/push/client";

// Piece 0.13 — the phone half of the server-held pause: a pause applies here
// at once and never waits for the network, survives a restart, is retried
// until the server confirms; resuming needs the server's yes; other phones
// learn it from the owner view; while paused this phone publishes nothing and
// every schedule it sends is empty. The server is a small fake with the real
// route's contract (`pause {pauseId, revision}`, `resume {revision}`).

const ME = "account-me";
const PREGNANCY = "preg-1";

interface Fake {
  paused: boolean;
  revision: number;
  lastPauseId: string | null;
  online: boolean;
  posts: Record<string, unknown>[];
  pushPosts: Record<string, unknown>[];
}
let server: Fake;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const pause = () => ({ paused: server.paused, revision: server.revision, pausedAt: server.paused ? 1 : null });

async function fakeFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  if (!server.online) throw new TypeError("offline");
  const url = new URL(String(input), "http://app.test");
  if (url.pathname === "/api/v1/auth-status") return json({ signedIn: true, accountId: ME, accountRequired: true, providers: [] });
  if (url.pathname === "/api/v1/sync") return json({ records: [], serverTime: Date.now(), accountId: ME });
  if (url.pathname === "/api/v1/push") {
    server.pushPosts.push(JSON.parse(String(init?.body)));
    return json({ ok: true });
  }
  if (url.pathname !== "/api/v1/sharing") return json({ error: "?" }, 404);
  if (!init?.method || init.method === "GET") {
    return json({ views: [{ pregnancyId: PREGNANCY, role: "owner", snapshot: null, members: [], pause: pause(),
      sharing: { revision: 0, levels: { peso: false, pataditas: false, fotos: false } } }] });
  }
  const body = JSON.parse(String(init.body)) as Record<string, unknown>;
  server.posts.push(body);
  if (body.action === "pause") {
    if (server.paused || body.pauseId === server.lastPauseId) return json({ ok: true, pause: pause(), pregnancyId: PREGNANCY });
    // Fix round 1 (finding 10): the route requires a revision (zod: 400).
    if (typeof body.revision !== "number") return json({ error: "pedido inválido" }, 400);
    if ((body.revision as number) < server.revision) return json({ ok: false, reason: "pause-conflict", pause: pause(), pregnancyId: PREGNANCY }, 409);
    Object.assign(server, { paused: true, revision: server.revision + 1, lastPauseId: body.pauseId });
    return json({ ok: true, pause: pause(), pregnancyId: PREGNANCY });
  }
  if (body.action === "resume") {
    if (!server.paused) return json({ ok: true, pause: pause(), pregnancyId: PREGNANCY });
    if (body.revision !== server.revision) return json({ ok: false, reason: "pause-conflict", pause: pause(), pregnancyId: PREGNANCY }, 409);
    Object.assign(server, { paused: false, revision: server.revision + 1 });
    return json({ ok: true, pause: pause(), pregnancyId: PREGNANCY });
  }
  if (body.action === "publish") return json({ ok: true, sharing: { revision: 0, levels: {} }, pregnancyId: PREGNANCY });
  return json({ ok: true });
}

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(k: string) { return this.map.get(k) ?? null; }
  setItem(k: string, v: string) { this.map.set(k, String(v)); }
  removeItem(k: string) { this.map.delete(k); }
}

beforeEach(async () => {
  server = { paused: false, revision: 0, lastPauseId: null, online: true, posts: [], pushPosts: [] };
  resetSyncAvailability();
  Object.defineProperty(globalThis, "localStorage", { value: new MemoryStorage(), configurable: true });
  vi.stubGlobal("location", { origin: "http://app.test" });
  vi.stubGlobal("fetch", fakeFetch);
  await db().profile.add({ createdAt: 1, mode: "embarazada" } as never);
  await db().pregnancy.add({ lmpDate: Date.now() - 100 * 86_400_000, dueDate: Date.now() + 180 * 86_400_000, createdAt: 1 } as never);
  await db().syncState.put({ key: "default", lastPulledAt: 0, accountId: ME });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("0.13 — a pause never waits for the network", () => {
  it("offline: applies at once, survives a restart, is retried and confirmed when back", async () => {
    server.online = false;
    expect(await pauseHere()).toBe("pending");
    expect(isPausedHere()).toBe(true);
    expect(readPauseState()).toMatchObject({ accountId: ME, paused: true, pendingPauseId: expect.any(String) });
    // A restart: memory is gone, the stored key is not.
    resetSyncAvailability();
    expect(isPausedHere()).toBe(true);
    server.online = true;
    expect(await flushPendingPause()).toBe(true);
    expect(server.paused).toBe(true);
    expect(readPauseState()).toMatchObject({ paused: true, pendingPauseId: null, revision: 1 });
  });

  it("while paused this phone publishes nothing to the family", async () => {
    await pauseHere();
    expect(await publishCompanionSnapshot()).toBe(false);
    expect(server.posts.filter((post) => post.action === "publish")).toEqual([]);
  });

  it("resume needs the server's yes: offline it stays paused", async () => {
    await pauseHere();
    server.online = false;
    expect(await resumeHere()).toBe("needs-connection");
    expect(isPausedHere()).toBe(true);
    server.online = true;
    expect(await resumeHere()).toBe("done");
    expect(isPausedHere()).toBe(false);
    expect(server.paused).toBe(false);
  });

  it("a stale resume (paused again on another phone) ends with the server's state", async () => {
    await pauseHere(); // revision 1
    // Another phone resumed (2) and paused again (3).
    Object.assign(server, { paused: true, revision: 3 });
    expect(await resumeHere()).toBe("conflict");
    expect(readPauseState()).toMatchObject({ paused: true, revision: 3 });
    expect(server.paused).toBe(true);
  });

  it("a late pause after a resume elsewhere is refused and the phone says so", async () => {
    await fetchSharedViews(); // this phone saw revision 0
    server.online = false;
    await pauseHere(); // tapped at revision 0
    // Meanwhile the account was paused and resumed elsewhere (revision 2).
    Object.assign(server, { paused: false, revision: 2, lastPauseId: "someone-else" });
    server.online = true;
    expect(await flushPendingPause()).toBe(true);
    expect(server.paused).toBe(false);
    expect(readPauseState()).toMatchObject({ paused: false, pendingPauseId: null, resumedElsewhere: true });
  });

  it("review: a phone that never saw the server's pause reads it first and is not refused as late (server at revision 2)", async () => {
    Object.assign(server, { paused: false, revision: 2, lastPauseId: "earlier" });
    server.online = false;
    await pauseHere();
    server.online = true;
    expect(await flushPendingPause()).toBe(true);
    // Fix round 1 (finding 10): never a null revision; the one it read.
    expect(server.posts.at(-1)).toMatchObject({ action: "pause", revision: 2 });
    expect(server.paused).toBe(true);
    expect(readPauseState()).toMatchObject({ paused: true, pendingPauseId: null, revision: 3, resumedElsewhere: false });
  });

  it("fix round 1, finding 10: a pause whose answer was lost is not re-applied after a pause and resume elsewhere", async () => {
    server.online = false;
    await pauseHere(); // never saw the server: revision unknown on this phone
    server.online = true;
    // The first send reaches the server (applied) but its answer is lost.
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const response = await fakeFetch(input, init);
      if (init?.method === "POST" && String(init.body).includes("\"pause\"")) throw new TypeError("connection reset");
      return response;
    });
    expect(await flushPendingPause()).toBe(false);
    expect(server.paused).toBe(true);
    // Elsewhere: resumed, paused again, resumed again.
    Object.assign(server, { paused: false, revision: 4, lastPauseId: "someone-else" });
    vi.stubGlobal("fetch", fakeFetch);
    expect(await flushPendingPause()).toBe(true);
    expect(server.paused).toBe(false);
    expect(readPauseState()).toMatchObject({ paused: false, pendingPauseId: null, resumedElsewhere: true });
  });

  it("review: an owner view older than this phone's confirmed state changes nothing", async () => {
    await pauseHere(); // confirmed at revision 1
    const stale = { pause: { paused: false, revision: 0, pausedAt: null }, pregnancyId: PREGNANCY };
    await rememberServerPause(ME, stale);
    expect(isPausedHere()).toBe(true);
    // Opposite: a newer one is applied.
    await rememberServerPause(ME, { pause: { paused: false, revision: 2, pausedAt: null }, pregnancyId: PREGNANCY });
    expect(isPausedHere()).toBe(false);
  });

  it("review: after a sign-out the pause is not stuck here, and comes back from the server on sign-in", async () => {
    await pauseHere(); // confirmed at revision 1
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      if (String(input).includes("auth-status")) return json({ signedIn: false, providers: [] });
      return fakeFetch(input, init);
    });
    resetSyncAvailability();
    expect(await resumeHere()).toBe("done");
    expect(isPausedHere()).toBe(false);
    expect(server.paused).toBe(true); // the account's pause stays
    vi.stubGlobal("fetch", fakeFetch);
    await fetchSharedViews();
    expect(isPausedHere()).toBe(true);
  });

  it("another phone learns the pause and the resume from the owner view", async () => {
    Object.assign(server, { paused: true, revision: 5 });
    await fetchSharedViews();
    expect(isPausedHere()).toBe(true);
    Object.assign(server, { paused: false, revision: 6 });
    await fetchSharedViews();
    expect(isPausedHere()).toBe(false);
  });

  it("a fetch that says 'not paused' never clears a pause this phone has not delivered yet", async () => {
    server.online = false;
    await pauseHere();
    server.online = true;
    server.posts.length = 0;
    // The GET answers before the pending pause is sent.
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      if (init?.method === "POST" && String(init.body).includes("\"pause\"")) throw new TypeError("offline");
      return fakeFetch(input, init);
    });
    await fetchSharedViews();
    expect(isPausedHere()).toBe(true);
  });

  it("another phone's synced profile cannot pause or resume this phone (the pause is not in the profile)", async () => {
    await db().profile.toCollection().modify({ pausedAt: 123 } as never);
    expect(isPausedHere()).toBe(false);
  });

  it("a wipe clears the key, and a late answer does not recreate it", async () => {
    server.online = false;
    await pauseHere();
    clearPauseState();
    await db().syncState.delete("default");
    server.online = true;
    await flushPendingPause();
    expect(localStorage.getItem(PAUSE_STATE_KEY)).toBeNull();
  });

  it("a pause tapped before the phone knew its account reaches the server once linked", async () => {
    await db().syncState.delete("default");
    expect(await pauseHere()).toBe("done");
    expect(server.posts).toEqual([]);
    // The link is made (the identity probe answers): the next flush adopts it.
    expect(await flushPendingPause()).toBe(true);
    expect(server.paused).toBe(true);
    expect(readPauseState()).toMatchObject({ accountId: ME, paused: true, pendingPauseId: null });
  });

  it("with no account the pause is this phone's alone and resumes without a server", async () => {
    server.online = false; // no link can be made
    await db().syncState.delete("default");
    expect(await pauseHere()).toBe("done");
    expect(server.posts).toEqual([]);
    expect(await resumeHere()).toBe("done");
  });
});

describe("0.13 — every schedule this phone sends is empty while paused", () => {
  beforeEach(() => {
    const subscription = { endpoint: "https://push.example/abc", toJSON: () => ({ keys: { p256dh: "p", auth: "a" } }) };
    vi.stubGlobal("navigator", { serviceWorker: { ready: Promise.resolve({ pushManager: { getSubscription: async () => subscription } }) } });
    vi.stubGlobal("window", Object.assign(globalThis, { PushManager: class {}, Notification: { permission: "granted" } }));
    vi.stubGlobal("caches", { open: async () => ({ put: async () => undefined, match: async () => undefined, delete: async () => true }) });
    localStorage.setItem("mibebe.push.categories", JSON.stringify(["consejos", "recordatorios", "mimos", "avisos"]));
  });

  it("refreshWeeklyTips while paused sends consejos: [] and reminders: [], and no pregnancy category", async () => {
    await pauseHere();
    server.pushPosts.length = 0;
    await refreshWeeklyTips();
    expect(server.pushPosts.at(-1)).toMatchObject({ consejos: [], reminders: [], categories: ["avisos"] });
  });

  it("opposite: unpaused, the app-start refresh sends her weekly times as before", async () => {
    await refreshWeeklyTips();
    const post = server.pushPosts.at(-1) as { consejos: number[]; categories: string[] };
    expect(post.consejos.length).toBeGreaterThan(0);
    expect(post.categories).toContain("consejos");
  });

  it("the first start after a resume re-sends everything (the pause emptied both lists)", async () => {
    await pauseHere();
    await refreshWeeklyTips();
    await resumeHere();
    server.pushPosts.length = 0;
    await refreshWeeklyTips();
    const post = server.pushPosts.at(-1) as Record<string, unknown>;
    expect(post).toHaveProperty("reminders");
    expect((post.consejos as number[]).length).toBeGreaterThan(0);
  });
});
