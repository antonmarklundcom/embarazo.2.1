import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  GIVE_UP_AFTER_MS,
  CLAIM_BUDGET_MS,
  DISPATCH_CONCURRENCY,
  deleteSubscription,
  dispatchDueReminders,
  pruneSentReminders,
  rotateSubscription,
  saveSubscription,
  scheduleCheerPoke,
  scheduleReminders,
  sendTestPoke,
  type SendOutcome,
} from "./push";
import { heldByPause, LEASE_MS, PAUSE_HELD_CATEGORIES, preferMarker, type DueReminder, type PushBackend } from "./pushBackend";
import type { Database } from "./db";
import type { PushCategory } from "@/lib/push/categories";

vi.mock("@/lib/push/vapid", async (original) => ({
  ...await original<typeof import("@/lib/push/vapid")>(),
  vapidHeaders: () => ({}),
}));

// B5, W5 — what the push server decides, asserted.
//
// These run the real `lib/server/push.ts` — the same functions the routes and
// `scheduleCheerPoke`'s caller (`/api/v1/sharing`) use, unmodified — with a Map
// underneath instead of MySQL, the same cut A3's `sync.test.ts` and V2's
// `sharing.test.ts` use. `lib/push/routeContract.test.ts` still watches the
// SQL and the route's own properties; this file is about the decisions.
//
// `dispatchDueReminders` reads VAPID_* from `process.env` itself (mirroring
// `isPushConfigured`), so the "dispatching" block below sets fixture values
// for its own duration and restores whatever was there. The keys never reach
// real crypto in these tests — `send` is a fake, never `fetchSender` — so the
// fixture only has to satisfy `vapidFromEnv`'s presence check.

/** 0.13 fixtures for `pausedAccounts`. */
const pausedUsers = new Set<string>();
const pausedLookups: string[][] = [];
let pausedLookupError: unknown = null;

function memoryBackend(): PushBackend & {
  subs: Map<string, { id: string; endpoint: string; userId: string | null; categories: PushCategory[] }>;
  reminders: Map<string, { id: string; endpoint: string; category: PushCategory; fireAt: number; sentAt: number | null }>;
} {
  const subs = new Map<
    string,
    { id: string; endpoint: string; userId: string | null; categories: PushCategory[] }
  >();
  const reminders = new Map<
    string,
    { id: string; endpoint: string; category: PushCategory; fireAt: number; sentAt: number | null }
  >();

  return {
    subs,
    reminders,

    async upsertSubscription(input) {
      const existing = subs.get(input.endpoint);
      if (existing) {
        // Mirrors `coalesce(values(userId), userId)`: an incoming null never
        // overwrites a stored, non-null owner.
        existing.userId = input.userId ?? existing.userId;
        existing.categories = input.categories;
        return;
      }
      subs.set(input.endpoint, {
        id: crypto.randomUUID(),
        endpoint: input.endpoint,
        userId: input.userId,
        categories: input.categories,
      });
    },

    async deleteAllReminders(endpoint) {
      for (const [id, row] of reminders) {
        if (row.endpoint === endpoint) reminders.delete(id);
      }
    },

    async deleteSubscriptionRow(endpoint) {
      subs.delete(endpoint);
    },

    async deletePendingReminders(endpoint, category) {
      for (const [id, row] of reminders) {
        if (row.endpoint === endpoint && row.category === category && (row.sentAt ?? 0) <= 0) {
          reminders.delete(id);
        }
      }
    },

    async insertReminders(rows) {
      for (const row of rows) reminders.set(row.id, { ...row, sentAt: null });
    },

    async replacePendingReminders(endpoint, category, times) {
      // The real backend holds a DB row lock through these operations.
      // Synchronous Map mutation models the atomic contract, not its SQL proof.
      const wanted = new Set(times);
      const keep = new Set<number>();
      for (const [id, row] of reminders) {
        if (row.endpoint !== endpoint || row.category !== category) continue;
        if (row.sentAt !== null && (row.sentAt > 0 || wanted.has(row.fireAt))) keep.add(row.fireAt);
        else reminders.delete(id);
      }
      for (const fireAt of wanted) {
        if (keep.has(fireAt)) continue;
        const id = crypto.randomUUID();
        reminders.set(id, { id, endpoint, category, fireAt, sentAt: null });
      }
    },

    async rotateSubscription(oldEndpoint, next) {
      const old = subs.get(oldEndpoint);
      if (!old) return "unknown";
      const existing = subs.get(next.endpoint);
      subs.set(next.endpoint, { id: existing?.id ?? crypto.randomUUID(), endpoint: next.endpoint, userId: old.userId ?? existing?.userId ?? null, categories: old.categories });
      if (next.endpoint === oldEndpoint) return "rotated";
      await this.moveUnsentReminders(oldEndpoint, next.endpoint);
      subs.delete(oldEndpoint);
      return "rotated";
    },

    async moveUnsentReminders(oldEndpoint, destination) {
      const all = [...reminders.values()].filter((row) => row.endpoint === destination)
        .concat([...reminders.values()].filter((row) => row.endpoint === oldEndpoint));
      const chosen = new Map<string, (typeof all)[number]>();
      for (const row of all) {
        const key = `${row.category}|${row.fireAt}`;
        const previous = chosen.get(key);
        if (!previous || preferMarker(row.sentAt, previous.sentAt)) chosen.set(key, row);
      }
      for (const row of all) {
        if (chosen.get(`${row.category}|${row.fireAt}`)?.id !== row.id) reminders.delete(row.id);
        else row.endpoint = destination;
      }
    },

    async dueReminders(now, limit): Promise<DueReminder[]> {
      const ready = [...reminders.values()]
        .filter((row) => (row.sentAt === null || (row.sentAt < 0 && -row.sentAt <= now))
          && row.fireAt <= now && subs.has(row.endpoint))
        .sort((a, b) => (a.sentAt === null ? a.fireAt : -a.sentAt) -
          (b.sentAt === null ? b.fireAt : -b.sentAt) || a.fireAt - b.fireAt);
      return ready.slice(0, limit).map((row) => ({ ...row, totalDue: ready.length }));
    },

    async markSent(id, lease, sentAt) {
      const row = reminders.get(id);
      if (row && row.sentAt === lease && lease < 0) row.sentAt = sentAt;
    },

    async claim(snapshot, at) {
      const row = reminders.get(snapshot.id);
      const sub = subs.get(snapshot.endpoint);
      if (!row || !sub || row.endpoint !== snapshot.endpoint || row.sentAt !== snapshot.sentAt ||
          row.fireAt > at || (row.sentAt !== null && (row.sentAt >= 0 || -row.sentAt > at))) return null;
      // 0.13: the paused set is decided by the SQL in pushBackend.ts
      // (`pausedAmong`, MySQL test); here it is a fixture, read at claim time
      // from the subscription's owner, as the real claim does under its lock.
      // A throw takes no lease (the real transaction rolls back).
      let paused = false;
      if (sub.userId && PAUSE_HELD_CATEGORIES.includes(row.category)) {
        pausedLookups.push([sub.userId]);
        if (pausedLookupError) throw pausedLookupError;
        paused = pausedUsers.has(sub.userId);
      }
      row.sentAt = -(at + LEASE_MS);
      return { lease: row.sentAt, categories: sub.categories, paused };
    },

    async release(id, lease, restore = lease + LEASE_MS - 1) {
      const row = reminders.get(id);
      if (row?.sentAt === lease && lease < 0) row.sentAt = restore;
    },

    async expireSubscription(snapshot, lease) {
      const row = reminders.get(snapshot.id);
      if (row?.sentAt !== lease) return;
      if (row.endpoint !== snapshot.endpoint) return this.release(row.id, lease);
      await deleteSubscription(this, row.endpoint);
    },

    async pruneSentBefore(before) {
      for (const [id, row] of reminders) {
        if (row.sentAt !== null && row.sentAt > 0 && row.sentAt < before) reminders.delete(id);
      }
    },

    async subscriptionEndpointsOf(userId) {
      return [...subs.values()].filter((row) => row.userId === userId).map((row) => row.endpoint);
    },

    async subscriptionOf(endpoint) {
      const row = subs.get(endpoint);
      return row ? { userId: row.userId, categories: row.categories } : null;
    },

  };
}

const ENDPOINT = "https://fcm.googleapis.com/fcm/send/abc";
const NOW = 1_760_000_000_000;

describe("subscribing", () => {
  it("stores a new subscription with its owner", async () => {
    const backend = memoryBackend();

    await saveSubscription(backend, {
      endpoint: ENDPOINT,
      p256dh: "p",
      auth: "a",
      categories: ["recordatorios"],
      userId: "user-1",
    });

    expect(backend.subs.get(ENDPOINT)).toMatchObject({ userId: "user-1" });
  });

  it("does not un-own a subscription on an anonymous replay", async () => {
    // The bug this whole cut exists to keep fixed: an unauthenticated POST
    // carrying a known endpoint must not detach it from account deletion.
    const backend = memoryBackend();
    await saveSubscription(backend, {
      endpoint: ENDPOINT,
      p256dh: "p",
      auth: "a",
      categories: ["recordatorios"],
      userId: "user-1",
    });

    await saveSubscription(backend, {
      endpoint: ENDPOINT,
      p256dh: "p2",
      auth: "a2",
      categories: ["recordatorios"],
      userId: null,
    });

    expect(backend.subs.get(ENDPOINT)?.userId).toBe("user-1");
  });

  it("still links the subscription once a session appears", async () => {
    const backend = memoryBackend();
    await saveSubscription(backend, {
      endpoint: ENDPOINT,
      p256dh: "p",
      auth: "a",
      categories: [],
      userId: null,
    });

    await saveSubscription(backend, {
      endpoint: ENDPOINT,
      p256dh: "p",
      auth: "a",
      categories: [],
      userId: "user-1",
    });

    expect(backend.subs.get(ENDPOINT)?.userId).toBe("user-1");
  });

  it("drops an unrecognised category rather than storing it", async () => {
    const backend = memoryBackend();

    await saveSubscription(backend, {
      endpoint: ENDPOINT,
      p256dh: "p",
      auth: "a",
      categories: ["recordatorios", "made-up"],
      userId: null,
    });

    expect(backend.subs.get(ENDPOINT)?.categories).toEqual(["recordatorios"]);
  });
});

describe("rotating a subscription (pushsubscriptionchange)", () => {
  const NEW_ENDPOINT = "https://fcm.googleapis.com/fcm/send/new";
  const NEW_SUB = { endpoint: NEW_ENDPOINT, p256dh: "p2", auth: "a2" };

  it("carries the owner and the category opt-ins to the new endpoint", async () => {
    const backend = memoryBackend();
    await saveSubscription(backend, {
      endpoint: ENDPOINT,
      p256dh: "p",
      auth: "a",
      categories: ["recordatorios", "consejos"],
      userId: "user-1",
    });

    expect(await rotateSubscription(backend, ENDPOINT, NEW_SUB, NOW)).toBe("rotated");

    expect(backend.subs.get(NEW_ENDPOINT)).toMatchObject({
      userId: "user-1",
      categories: ["recordatorios", "consejos"],
    });
    expect(backend.subs.has(ENDPOINT)).toBe(false);
  });

  it("moves pending reminders and preserves claimed/sent history with the same IDs", async () => {
    const backend = memoryBackend();
    await saveSubscription(backend, { endpoint: ENDPOINT, p256dh: "p", auth: "a", categories: [], userId: null });
    await scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW + 1000, NOW + 2000]);
    await scheduleReminders(backend, ENDPOINT, "consejos", [NOW + 3000]);
    const sentId = [...backend.reminders.values()].find((r) => r.fireAt === NOW + 1000)!.id;
    backend.reminders.get(sentId)!.sentAt = NOW;

    await rotateSubscription(backend, ENDPOINT, NEW_SUB, NOW);

    const rows = [...backend.reminders.values()];
    expect(rows.find((r) => r.id === sentId)).toMatchObject({ endpoint: NEW_ENDPOINT, sentAt: NOW });
    expect(rows.some((r) => r.endpoint === ENDPOINT)).toBe(false);
    expect(
      rows
        .filter((r) => r.endpoint === NEW_ENDPOINT && r.sentAt === null)
        .map((r) => [r.category, r.fireAt])
        .sort(),
    ).toEqual([
      ["consejos", NOW + 3000],
      ["recordatorios", NOW + 2000],
    ]);
    expect(rows.filter((r) => r.sentAt !== null)).toHaveLength(1);
  });

  it("does nothing, and says so, when the old endpoint is not stored", async () => {
    const backend = memoryBackend();
    await saveSubscription(backend, {
      endpoint: "https://fcm.googleapis.com/fcm/send/other",
      p256dh: "p",
      auth: "a",
      categories: [],
      userId: "user-2",
    });

    expect(await rotateSubscription(backend, ENDPOINT, NEW_SUB, NOW)).toBe("unknown");

    expect(backend.subs.has(NEW_ENDPOINT)).toBe(false);
    expect(backend.subs.size).toBe(1);
  });

  it("keeps an anonymous owner anonymous", async () => {
    const backend = memoryBackend();
    await saveSubscription(backend, { endpoint: ENDPOINT, p256dh: "p", auth: "a", categories: ["recordatorios"], userId: null });

    await rotateSubscription(backend, ENDPOINT, NEW_SUB, NOW);

    expect(backend.subs.get(NEW_ENDPOINT)?.userId).toBeNull();
  });

  it("a key-only refresh (same endpoint) keeps the subscription and its reminders", async () => {
    const backend = memoryBackend();
    await saveSubscription(backend, { endpoint: ENDPOINT, p256dh: "p", auth: "a", categories: ["recordatorios"], userId: "user-1" });
    await scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW + 1000]);

    expect(
      await rotateSubscription(backend, ENDPOINT, { ...NEW_SUB, endpoint: ENDPOINT }, NOW),
    ).toBe("rotated");

    expect(backend.subs.get(ENDPOINT)?.userId).toBe("user-1");
    expect([...backend.reminders.values()]).toHaveLength(1);
  });

  it("skips a reminder the new endpoint already has, and drops it from the old one", async () => {
    const backend = memoryBackend();
    await saveSubscription(backend, { endpoint: ENDPOINT, p256dh: "p", auth: "a", categories: ["recordatorios"], userId: null });
    await scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW + 1000, NOW + 2000]);
    // The app re-posted the new endpoint's schedule before the rotate arrived.
    await scheduleReminders(backend, NEW_ENDPOINT, "recordatorios", [NOW + 1000]);

    await rotateSubscription(backend, ENDPOINT, NEW_SUB, NOW);

    const rows = [...backend.reminders.values()];
    expect(rows.some((r) => r.endpoint === ENDPOINT)).toBe(false);
    expect(rows.map((r) => [r.endpoint, r.category, r.fireAt]).sort()).toEqual([
      [NEW_ENDPOINT, "recordatorios", NOW + 1000],
      [NEW_ENDPOINT, "recordatorios", NOW + 2000],
    ]);
  });

  it("moves a reminder that differs from the new endpoint's in category or time", async () => {
    const backend = memoryBackend();
    await saveSubscription(backend, { endpoint: ENDPOINT, p256dh: "p", auth: "a", categories: [], userId: null });
    await scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW + 1000]);
    await scheduleReminders(backend, ENDPOINT, "consejos", [NOW + 2000]);
    await scheduleReminders(backend, NEW_ENDPOINT, "consejos", [NOW + 1000]);
    await scheduleReminders(backend, NEW_ENDPOINT, "recordatorios", [NOW + 3000]);

    await rotateSubscription(backend, ENDPOINT, NEW_SUB, NOW);

    expect(
      [...backend.reminders.values()].map((r) => [r.category, r.fireAt]).sort(),
    ).toEqual([
      ["consejos", NOW + 1000],
      ["consejos", NOW + 2000],
      ["recordatorios", NOW + 1000],
      ["recordatorios", NOW + 3000],
    ]);
  });

  it("preserves a sent row without queuing the same category/time again on rotation", async () => {
    const backend = memoryBackend();
    await saveSubscription(backend, { endpoint: ENDPOINT, p256dh: "p", auth: "a", categories: [], userId: null });
    await scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW + 1000]);
    await scheduleReminders(backend, NEW_ENDPOINT, "recordatorios", [NOW + 1000]);
    const sent = [...backend.reminders.values()].find((r) => r.endpoint === NEW_ENDPOINT)!;
    sent.sentAt = NOW;

    await rotateSubscription(backend, ENDPOINT, NEW_SUB, NOW);

    const rows = [...backend.reminders.values()];
    expect(rows).toHaveLength(1);
    expect(backend.reminders.get(sent.id)).toMatchObject({ endpoint: NEW_ENDPOINT, sentAt: NOW });
    expect(rows.filter((r) => r.sentAt === null)).toHaveLength(0);
  });

  it("a rotated reminder is dispatched to the new endpoint, not the old", async () => {
    const backend = memoryBackend();
    await saveSubscription(backend, { endpoint: ENDPOINT, p256dh: "p", auth: "a", categories: ["recordatorios"], userId: null });
    await scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW - 1000]);
    await rotateSubscription(backend, ENDPOINT, NEW_SUB, NOW);

    const due = await backend.dueReminders(NOW, 10);
    expect(due.map((r) => r.endpoint)).toEqual([NEW_ENDPOINT]);
  });
});

describe("unsubscribing", () => {
  it("removes the subscription and every reminder scheduled for it", async () => {
    const backend = memoryBackend();
    await saveSubscription(backend, { endpoint: ENDPOINT, p256dh: "p", auth: "a", categories: [], userId: null });
    await scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW + 1000]);

    await deleteSubscription(backend, ENDPOINT);

    expect(backend.subs.has(ENDPOINT)).toBe(false);
    expect([...backend.reminders.values()].some((r) => r.endpoint === ENDPOINT)).toBe(false);
  });

  it("does not error when the endpoint was never subscribed", async () => {
    const backend = memoryBackend();
    await expect(deleteSubscription(backend, "https://no-such-endpoint")).resolves.toBeUndefined();
  });
});

describe("scheduling reminders", () => {
  it("concurrent equal schedules contain one event per time", async () => {
    const backend = memoryBackend();
    await Promise.all(Array.from({ length: 8 }, () => scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW, NOW, NOW + 1000])));
    expect([...backend.reminders.values()].map((row) => row.fireAt).sort()).toEqual([NOW, NOW + 1000]);
  });

  it("does not enqueue an equal event already claimed/sent", async () => {
    const backend = memoryBackend();
    await scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW]);
    const first = [...backend.reminders.values()][0]!;
    await saveSubscription(backend, { endpoint: ENDPOINT, p256dh: "p", auth: "a", categories: ["recordatorios"], userId: null });
    expect(await backend.claim({ ...first, totalDue: 1 }, NOW)).not.toBeNull();
    await scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW]);
    expect([...backend.reminders.values()]).toEqual([first]);
  });

  it("different replacements resolve as whole lists, with the last call winning", async () => {
    const backend = memoryBackend();
    await Promise.all([scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW]), scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW + 1000, NOW + 2000])]);
    expect([...backend.reminders.values()].map((row) => row.fireAt)).toEqual([NOW + 1000, NOW + 2000]);
  });
  it("replaces the pending list for one category", async () => {
    const backend = memoryBackend();
    await scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW, NOW + 1000]);

    await scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW + 2000]);

    const pending = [...backend.reminders.values()].filter((r) => r.category === "recordatorios");
    expect(pending.map((r) => r.fireAt)).toEqual([NOW + 2000]);
  });

  it("leaves another category's schedule alone", async () => {
    // Load-bearing: topping up `consejos` must not cancel a `recordatorios`
    // reminder scheduled from data that call site does not have.
    const backend = memoryBackend();
    await scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW]);

    await scheduleReminders(backend, ENDPOINT, "consejos", [NOW + 1000]);

    const reminderCategories = [...backend.reminders.values()].map((r) => r.category).sort();
    expect(reminderCategories).toEqual(["consejos", "recordatorios"]);
  });

  it("does not touch a reminder that has already been sent", async () => {
    const backend = memoryBackend();
    await scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW]);
    const [sent] = [...backend.reminders.values()];
    sent!.sentAt = NOW;

    await scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW + 5000]);

    expect(backend.reminders.has(sent!.id)).toBe(true);
  });

  it("clears the schedule when handed an empty list", async () => {
    const backend = memoryBackend();
    await scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW]);

    await scheduleReminders(backend, ENDPOINT, "recordatorios", []);

    expect(backend.reminders.size).toBe(0);
  });
});

describe("dispatching due reminders", () => {
  const ORIGINAL_ENV = {
    VAPID_PUBLIC_KEY: process.env.VAPID_PUBLIC_KEY,
    VAPID_PRIVATE_KEY: process.env.VAPID_PRIVATE_KEY,
    VAPID_SUBJECT: process.env.VAPID_SUBJECT,
  };

  beforeEach(() => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    // Presence only — `vapidFromEnv` never parses these as real keys, and the
    // fake `send` below never reaches `fetchSender`'s crypto.
    process.env.VAPID_PUBLIC_KEY = "fixture-public-key";
    process.env.VAPID_PRIVATE_KEY = "fixture-private-key";
    process.env.VAPID_SUBJECT = "mailto:hola@mibebe.com.py";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function fakeSender(outcome: SendOutcome) {
    return vi.fn(async () => outcome);
  }

  async function queued(times = [NOW]) {
    const backend = memoryBackend();
    await saveSubscription(backend, { endpoint: ENDPOINT, p256dh: "p", auth: "a", categories: ["consejos"], userId: null });
    await scheduleReminders(backend, ENDPOINT, "consejos", times);
    return backend;
  }

  it("dispatches an anonymous reminder with a bodyless POST", async () => {
    const backend = await queued();
    const post = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 201 }));
    vi.stubGlobal("fetch", post);
    try {
      expect((await dispatchDueReminders(backend, NOW)).sent).toBe(1);
      expect(post).toHaveBeenCalledTimes(1);
      expect(post.mock.calls[0]![1]?.method).toBe("POST");
      expect(post.mock.calls[0]![1]?.body).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("resolves with one failure when the initial queue read fails", async () => {
    const backend = await queued();
    backend.dueReminders = async () => { throw new Error("read failed"); };
    const send = fakeSender("sent");
    await expect(dispatchDueReminders(backend, NOW, send)).resolves.toEqual({
      due: 0, sent: 0, failed: 1, expired: 0, left: 0,
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("isolates claim and finish errors, drains the other rows and releases the failed finish", async () => {
    const backend = await queued(Array.from({ length: 8 }, (_, i) => NOW - 8 + i));
    const [first, second] = await backend.dueReminders(NOW, 2);
    const claim = backend.claim.bind(backend);
    const finish = backend.markSent.bind(backend);
    backend.claim = async (row, at) => {
      if (row.id === first!.id) throw new Error("claim failed");
      return claim(row, at);
    };
    backend.markSent = async (id, lease, at) => {
      if (id === second!.id) throw new Error("finish failed");
      return finish(id, lease, at);
    };
    const send = fakeSender("sent");
    await expect(dispatchDueReminders(backend, NOW, send)).resolves.toEqual({
      due: 8, sent: 6, failed: 2, expired: 0, left: 0,
    });
    expect(send).toHaveBeenCalledTimes(7);
    expect((await backend.dueReminders(NOW + 1, 8)).map((row) => row.id)).toEqual([first!.id, second!.id]);
  });

  it.each(["failed", "gone"] as const)("counts a %s cleanup error once even if release also fails", async (outcome) => {
    const backend = await queued([NOW - 1, NOW]);
    backend.release = vi.fn(async () => { throw new Error("release failed"); });
    backend.expireSubscription = async () => { throw new Error("cleanup failed"); };
    const send = fakeSender("sent").mockResolvedValueOnce(outcome);
    await expect(dispatchDueReminders(backend, NOW, send)).resolves.toEqual({
      due: 2, sent: 1, failed: 1, expired: 0, left: 0,
    });
    expect(backend.release).toHaveBeenCalledTimes(outcome === "gone" ? 1 : 2);
    expect(await backend.dueReminders(NOW + LEASE_MS - 1, 2)).toHaveLength(0);
    expect(await backend.dueReminders(NOW + LEASE_MS, 2)).toHaveLength(1);
  });

  it.each([null, -(NOW - 10)])("restores a deferred row's previous queue position (%s)", async (previous) => {
    const backend = await queued([NOW - 20, NOW - 5]);
    const [first] = await backend.dueReminders(NOW, 1);
    backend.reminders.get(first!.id)!.sentAt = previous;
    const claim = backend.claim.bind(backend);
    backend.claim = async (row, at) => {
      const held = await claim(row, at);
      vi.mocked(performance.now).mockReturnValue(CLAIM_BUDGET_MS);
      return held;
    };
    const send = fakeSender("sent");
    expect((await dispatchDueReminders(backend, NOW, send, 1)).left).toBe(2);
    expect(send).not.toHaveBeenCalled();
    backend.claim = claim;
    expect((await dispatchDueReminders(backend, NOW + CLAIM_BUDGET_MS, send, 1)).sent).toBe(1);
    expect(backend.reminders.get(first!.id)!.sentAt).toBe(NOW + CLAIM_BUDGET_MS);
  });

  it("does not send if the worker resumes after another run acquired its lease", async () => {
    const backend = await queued();
    const claim = backend.claim.bind(backend);
    backend.claim = async (row, at) => {
      const stale = await claim(row, at);
      vi.mocked(performance.now).mockReturnValue(LEASE_MS);
      const [retry] = await backend.dueReminders(NOW + LEASE_MS, 1);
      await claim(retry!, NOW + LEASE_MS);
      return stale;
    };
    const send = fakeSender("sent");
    expect((await dispatchDueReminders(backend, NOW, send)).left).toBe(1);
    expect(send).not.toHaveBeenCalled();
    expect(await backend.dueReminders(NOW + LEASE_MS, 1)).toHaveLength(0);
  });

  it("recovers a killed claimant after expiry, never during the lease or after completion", async () => {
    const backend = await queued([NOW - 1, NOW]);
    const [abandoned, legacy] = await backend.dueReminders(NOW, 2);
    backend.reminders.get(legacy!.id)!.sentAt = NOW;
    expect(await backend.claim(abandoned!, NOW)).not.toBeNull();
    await pruneSentReminders(backend, NOW - 1);
    const send = fakeSender("sent");
    await dispatchDueReminders(backend, NOW + LEASE_MS - 1, send);
    expect(send).not.toHaveBeenCalled();
    await dispatchDueReminders(backend, NOW + LEASE_MS, send);
    await dispatchDueReminders(backend, NOW + 2 * LEASE_MS, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(backend.reminders.get(legacy!.id)?.sentAt).toBe(NOW);
    expect(backend.reminders.get(abandoned!.id)?.sentAt).toBe(NOW + LEASE_MS);
  });

  it("ignores stale release, finish and gone results after another worker takes over", async () => {
    const backend = await queued();
    const [row] = await backend.dueReminders(NOW, 1);
    const first = await backend.claim(row!, NOW);
    const [retry] = await backend.dueReminders(NOW + LEASE_MS, 1);
    const second = await backend.claim(retry!, NOW + LEASE_MS);
    await backend.release(row!.id, first!.lease);
    await backend.markSent(row!.id, first!.lease, NOW);
    await backend.expireSubscription(row!, first!.lease);
    expect(backend.reminders.get(row!.id)?.sentAt).toBe(second!.lease);
    expect(backend.subs.has(ENDPOINT)).toBe(true);
  });

  it.each(["cancel", "replace", "opt out", "rotate"])("respects %s after the due read", async (change) => {
    const backend = await queued();
    const read = backend.dueReminders.bind(backend);
    backend.dueReminders = async (now, limit) => {
      const rows = await read(now, limit);
      if (change === "opt out") backend.subs.get(ENDPOINT)!.categories = [];
      else if (change === "rotate") await rotateSubscription(backend, ENDPOINT,
        { endpoint: ENDPOINT + "-new", p256dh: "p", auth: "a" }, NOW);
      else await scheduleReminders(backend, ENDPOINT, "consejos", change === "cancel" ? [] : [NOW + 1000]);
      return rows;
    };
    const send = fakeSender("sent");
    await dispatchDueReminders(backend, NOW, send);
    expect(send).not.toHaveBeenCalled();
    if (change === "opt out") expect(await read(NOW + LEASE_MS, 10)).toHaveLength(0);
  });

  it.each([[], [NOW + 1000]].map((times) => ({ times })))("omitted claims never return after expiry ($times)", async ({ times }) => {
    const backend = await queued();
    const [row] = await backend.dueReminders(NOW, 1);
    await backend.claim(row!, NOW);
    await scheduleReminders(backend, ENDPOINT, "consejos", times);
    expect((await backend.dueReminders(NOW + LEASE_MS, 10)).map((r) => r.fireAt)).toEqual(times);
  });

  it.each([[-1, 1], [0, 1], [1, 0]] as const)("24 h plus %i ms gives %i sends", async (delta, calls) => {
    const backend = await queued([NOW - GIVE_UP_AFTER_MS - delta]);
    const send = fakeSender("sent");
    await dispatchDueReminders(backend, NOW, send);
    expect(send).toHaveBeenCalledTimes(calls);
    expect(await backend.dueReminders(NOW + LEASE_MS, 10)).toHaveLength(0);
  });

  it("bounds in-flight sends, stops claiming on budget and rotates slow failures behind waiting work", async () => {
    const times = Array.from({ length: DISPATCH_CONCURRENCY + 3 }, (_, i) => NOW - 100 + i);
    const backend = await queued(times);
    let active = 0, peak = 0;
    const slow = vi.fn(async () => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      vi.mocked(performance.now).mockReturnValue(CLAIM_BUDGET_MS);
      active--;
      return "failed" as const;
    });
    const result = await dispatchDueReminders(backend, NOW, slow, times.length - 1);
    expect(peak).toBe(DISPATCH_CONCURRENCY);
    expect(result).toMatchObject({ due: times.length, left: 3, failed: DISPATCH_CONCURRENCY });
    expect([...backend.reminders.values()].filter((row) => row.sentAt === null)).toHaveLength(3);
    expect((await backend.dueReminders(NOW + 1, 3)).map((r) => r.fireAt)).toEqual(times.slice(-3));
    expect((await dispatchDueReminders(backend, NOW + 1, fakeSender("sent"), 3)).sent).toBe(3);
    expect((await backend.dueReminders(NOW + 1, 10)).map((r) => r.fireAt)).toEqual(times.slice(0, -3));
  });

  it.each(["sent", "failed", "gone"] as const)("rotation during an old-endpoint send (%s) preserves one event and its retry", async (outcome) => {
    const backend = memoryBackend();
    const next = "https://fcm.googleapis.com/fcm/send/rotated-during-send";
    await saveSubscription(backend, { endpoint: ENDPOINT, p256dh: "p", auth: "a", categories: ["consejos"], userId: null });
    await scheduleReminders(backend, ENDPOINT, "consejos", [NOW - 1000]);
    const originalId = [...backend.reminders.keys()][0]!;
    let beginSend!: () => void; let finishSend!: () => void;
    const started = new Promise<void>((resolve) => { beginSend = resolve; });
    const finish = new Promise<void>((resolve) => { finishSend = resolve; });
    const firstSend = vi.fn(async () => { beginSend(); await finish; return outcome; });
    const firstRun = dispatchDueReminders(backend, NOW, firstSend);
    await started;
    await saveSubscription(backend, { endpoint: next, p256dh: "p", auth: "a", categories: ["consejos"], userId: null });
    await scheduleReminders(backend, next, "consejos", [NOW - 1000]);
    await rotateSubscription(backend, ENDPOINT, { endpoint: next, p256dh: "p", auth: "a" }, NOW);
    expect([...backend.reminders.values()]).toEqual([{ id: originalId, endpoint: next, category: "consejos", fireAt: NOW - 1000, sentAt: -(NOW + LEASE_MS) }]);
    const secondSend = fakeSender("sent");
    await dispatchDueReminders(backend, NOW + 1, secondSend);
    expect(secondSend).not.toHaveBeenCalled();
    finishSend(); await firstRun;
    if (outcome !== "sent") {
      expect(await backend.dueReminders(NOW + 1, 1)).toHaveLength(1);
      await dispatchDueReminders(backend, NOW + 2, secondSend);
      expect(secondSend).toHaveBeenCalledTimes(1);
      expect(secondSend).toHaveBeenCalledWith(next, expect.any(Object), NOW + 2);
    } else {
      await dispatchDueReminders(backend, NOW + 2, secondSend);
      expect(secondSend).not.toHaveBeenCalled();
    }
  });
  it("a stale old-endpoint due snapshot cannot consume a rotated pending event", async () => {
    const backend = memoryBackend();
    const next = "https://fcm.googleapis.com/fcm/send/rotated-before-claim";
    await saveSubscription(backend, { endpoint: ENDPOINT, p256dh: "p", auth: "a", categories: ["consejos"], userId: null });
    await scheduleReminders(backend, ENDPOINT, "consejos", [NOW - 1000]);
    const originalRead = backend.dueReminders.bind(backend);
    let rotated = false;
    backend.dueReminders = async (at, limit) => {
      const snapshot = await originalRead(at, limit);
      if (!rotated) {
        rotated = true;
        await rotateSubscription(backend, ENDPOINT, { endpoint: next, p256dh: "p", auth: "a" }, NOW);
      }
      return snapshot;
    };
    const send = fakeSender("sent");
    expect((await dispatchDueReminders(backend, NOW, send)).sent).toBe(0);
    expect(send).not.toHaveBeenCalled();
    expect((await dispatchDueReminders(backend, NOW + 1, send)).sent).toBe(1);
    expect(send).toHaveBeenCalledWith(next, expect.any(Object), NOW + 1);
  });
  it("N5: two overlapping runs send a due reminder once", async () => {
    const backend = memoryBackend();
    await saveSubscription(backend, { endpoint: ENDPOINT, p256dh: "p", auth: "a", categories: ["recordatorios"], userId: null });
    await scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW - 1000]);
    const send = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return "sent" as const;
    });

    await Promise.all([dispatchDueReminders(backend, NOW, send), dispatchDueReminders(backend, NOW, send)]);

    expect(send).toHaveBeenCalledTimes(1);
  });

  it("N5: a failure is retried by a later run, then given up after a day", async () => {
    const backend = memoryBackend();
    await saveSubscription(backend, { endpoint: ENDPOINT, p256dh: "p", auth: "a", categories: ["recordatorios"], userId: null });
    await scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW - 1000]);
    const row = () => [...backend.reminders.values()][0]!;

    await dispatchDueReminders(backend, NOW, fakeSender("failed"));
    expect(await backend.dueReminders(NOW + 1, 1)).toHaveLength(1);

    await dispatchDueReminders(backend, NOW + GIVE_UP_AFTER_MS, fakeSender("failed"));
    expect(row().sentAt).toBe(NOW + GIVE_UP_AFTER_MS); // given up: no longer due
  });

  it("N5: a backlog of failures cannot starve a healthy reminder", async () => {
    const backend = memoryBackend();
    for (let i = 0; i < 30; i += 1) {
      const endpoint = `https://push.example.test/broken-${i}`;
      await saveSubscription(backend, { endpoint, p256dh: "p", auth: "a", categories: ["consejos"], userId: null });
      await scheduleReminders(backend, endpoint, "consejos", Array.from({ length: 12 }, (_, k) => NOW - 2 * GIVE_UP_AFTER_MS + k));
    }
    await saveSubscription(backend, { endpoint: ENDPOINT, p256dh: "p", auth: "a", categories: ["recordatorios"], userId: null });
    await scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW - 1000]);
    const send = vi.fn(async (endpoint: string) => (endpoint === ENDPOINT ? ("sent" as const) : ("failed" as const)));

    let healthy = 0;
    for (let run = 0; run < 3 && healthy === 0; run += 1) {
      healthy += (await dispatchDueReminders(backend, NOW + run, send)).sent;
    }

    expect(healthy).toBe(1);
  });

  it("sends a due, opted-in reminder and marks it sent", async () => {
    const backend = memoryBackend();
    await saveSubscription(backend, { endpoint: ENDPOINT, p256dh: "p", auth: "a", categories: ["recordatorios"], userId: null });
    await scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW - 1000]);
    const send = fakeSender("sent");

    const result = await dispatchDueReminders(backend, NOW, send);

    expect(result).toEqual({ due: 1, sent: 1, expired: 0, failed: 0, left: 0 });
    expect(send).toHaveBeenCalledTimes(1);
    expect([...backend.reminders.values()][0]?.sentAt).toBe(NOW);
  });

  it("does not send a reminder that is not due yet", async () => {
    const backend = memoryBackend();
    await saveSubscription(backend, { endpoint: ENDPOINT, p256dh: "p", auth: "a", categories: ["recordatorios"], userId: null });
    await scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW + 60_000]);
    const send = fakeSender("sent");

    const result = await dispatchDueReminders(backend, NOW, send);

    expect(result).toEqual({ due: 0, sent: 0, expired: 0, failed: 0, left: 0 });
    expect(send).not.toHaveBeenCalled();
  });

  it("marks a category the device opted out of as handled, without sending", async () => {
    // Enforced at send time, not only in the settings UI: the toggle must
    // still work even for a poke that was already scheduled.
    const backend = memoryBackend();
    await saveSubscription(backend, { endpoint: ENDPOINT, p256dh: "p", auth: "a", categories: [], userId: null });
    await scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW - 1000]);
    const send = fakeSender("sent");

    const result = await dispatchDueReminders(backend, NOW, send);

    expect(send).not.toHaveBeenCalled();
    expect(result).toEqual({ due: 1, sent: 0, expired: 0, failed: 0, left: 0 });
    expect([...backend.reminders.values()][0]?.sentAt).toBe(NOW);
  });

  it("deletes the subscription when the push service reports it gone", async () => {
    const backend = memoryBackend();
    await saveSubscription(backend, { endpoint: ENDPOINT, p256dh: "p", auth: "a", categories: ["recordatorios"], userId: null });
    await scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW - 1000]);
    const send = fakeSender("gone");

    const result = await dispatchDueReminders(backend, NOW, send);

    expect(result).toEqual({ due: 1, sent: 0, expired: 1, failed: 0, left: 0 });
    expect(backend.subs.has(ENDPOINT)).toBe(false);
  });

  it("makes a failed send available for retry", async () => {
    const backend = memoryBackend();
    await saveSubscription(backend, { endpoint: ENDPOINT, p256dh: "p", auth: "a", categories: ["recordatorios"], userId: null });
    await scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW - 1000]);
    const send = fakeSender("failed");

    const result = await dispatchDueReminders(backend, NOW, send);

    expect(result).toEqual({ due: 1, sent: 0, expired: 0, failed: 1, left: 0 });
    expect(await backend.dueReminders(NOW + 1, 1)).toHaveLength(1);
  });

  it("does not reach a push service when push is not configured", async () => {
    const backend = memoryBackend();
    await saveSubscription(backend, { endpoint: ENDPOINT, p256dh: "p", auth: "a", categories: ["recordatorios"], userId: null });
    await scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW - 1000]);
    const send = fakeSender("sent");

    // Overrides this block's own `beforeEach` fixture for one test, exactly
    // like the deployments this checks: dispatch never reaches a push service
    // for a due reminder whose keys are absent.
    delete process.env.VAPID_PUBLIC_KEY;
    delete process.env.VAPID_PRIVATE_KEY;

    const result = await dispatchDueReminders(backend, NOW, send);

    expect(result).toEqual({ due: 0, sent: 0, expired: 0, failed: 0, left: 0 });
    expect(send).not.toHaveBeenCalled();
  });
});

describe("0.13 — a paused pregnancy holds pregnancy notifications at dispatch", () => {
  const ORIGINAL_ENV = { ...process.env };
  beforeEach(() => {
    process.env.VAPID_PUBLIC_KEY = "fixture-public-key";
    process.env.VAPID_PRIVATE_KEY = "fixture-private-key";
    process.env.VAPID_SUBJECT = "mailto:hola@mibebe.com.py";
    pausedUsers.clear();
    pausedLookups.length = 0;
    pausedLookupError = null;
  });
  afterEach(() => {
    for (const key of ["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT"]) {
      if (ORIGINAL_ENV[key] === undefined) delete process.env[key];
      else process.env[key] = ORIGINAL_ENV[key];
    }
  });

  async function oneOf(category: PushCategory, userId: string | null) {
    const backend = memoryBackend();
    await saveSubscription(backend, { endpoint: ENDPOINT, p256dh: "p", auth: "a", categories: ["consejos", "recordatorios", "mimos", "avisos"], userId });
    await scheduleReminders(backend, ENDPOINT, category, [NOW - 1000]);
    return backend;
  }

  it.each(["consejos", "recordatorios", "mimos"] as const)("holds %s for a paused account: never sent, taken, counted", async (category) => {
    pausedUsers.add("mother");
    const backend = await oneOf(category, "mother");
    const send = vi.fn(async () => "sent" as const);
    expect(await dispatchDueReminders(backend, NOW, send)).toEqual({ due: 1, sent: 0, expired: 0, failed: 0, left: 0, held: 1 });
    expect(send).not.toHaveBeenCalled();
    expect([...backend.reminders.values()][0]?.sentAt).toBe(NOW);
    // A later run does not send it either.
    pausedUsers.clear();
    expect((await dispatchDueReminders(backend, NOW + 1, send)).sent).toBe(0);
  });

  it("does not hold product notices (avisos)", async () => {
    pausedUsers.add("mother");
    const backend = await oneOf("avisos", "mother");
    expect((await dispatchDueReminders(backend, NOW, vi.fn(async () => "sent" as const))).sent).toBe(1);
  });

  it("opposite: nothing is held when the account is not paused, or for an anonymous subscription", async () => {
    pausedUsers.add("someone-else");
    expect((await dispatchDueReminders(await oneOf("consejos", "mother"), NOW, vi.fn(async () => "sent" as const))).sent).toBe(1);
    expect((await dispatchDueReminders(await oneOf("consejos", null), NOW, vi.fn(async () => "sent" as const))).sent).toBe(1);
  });

  it("merge with PR 188: the pause is read at claim time, not from the due snapshot", async () => {
    const backend = await oneOf("consejos", "mother");
    // She pauses after the batch was read and before the reminder is claimed.
    const read = backend.dueReminders.bind(backend);
    backend.dueReminders = async (now, limit) => {
      const due = await read(now, limit);
      pausedUsers.add("mother");
      return due;
    };
    const send = vi.fn(async () => "sent" as const);
    expect(await dispatchDueReminders(backend, NOW, send)).toMatchObject({ sent: 0, held: 1 });
    expect(send).not.toHaveBeenCalled();
    expect(pausedLookups).toEqual([["mother"]]);
  });

  it("an opted-out category is finished as before and not counted as held", async () => {
    pausedUsers.add("mother");
    const backend = await oneOf("consejos", "mother");
    await saveSubscription(backend, { endpoint: ENDPOINT, p256dh: "p", auth: "a", categories: ["avisos"], userId: "mother" });
    const result = await dispatchDueReminders(backend, NOW, vi.fn(async () => "sent" as const));
    expect(result).toMatchObject({ sent: 0 });
    expect(result).not.toHaveProperty("held");
  });

  it("a failed pause read is a failed claim: released for a later run, never sent", async () => {
    pausedLookupError = new Error("connection lost");
    const backend = await oneOf("consejos", "mother");
    const send = vi.fn(async () => "sent" as const);
    expect(await dispatchDueReminders(backend, NOW, send)).toMatchObject({ sent: 0, failed: 1 });
    expect(send).not.toHaveBeenCalled();
    // No lease was taken; the row stays due for the next run.
    expect([...backend.reminders.values()][0]?.sentAt).toBeNull();
  });
});

describe("0.13 — the claim's pause read before migration 0020", () => {
  const failingConnection = (error: unknown) => {
    const chain: Record<string, unknown> = {};
    for (const step of ["select", "from", "leftJoin", "innerJoin"]) chain[step] = () => chain;
    chain.where = async () => { throw error; };
    return chain as unknown as Database;
  };

  it("a missing column holds nothing, so dispatch keeps sending", async () => {
    const missing = Object.assign(new Error("Failed query"), { cause: { errno: 1054 } });
    expect(await heldByPause(failingConnection(missing), "mother")).toBe(false);
  });

  it("opposite: any other error is rethrown", async () => {
    await expect(heldByPause(failingConnection(new Error("connection lost")), "mother")).rejects.toThrow("connection lost");
  });
});

describe("housekeeping", () => {
  it("forgets a reminder sent long ago", async () => {
    const backend = memoryBackend();
    await scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW]);
    const [row] = [...backend.reminders.values()];
    row!.sentAt = NOW - 1000;

    await pruneSentReminders(backend, NOW);

    expect(backend.reminders.size).toBe(0);
  });

  it("keeps a reminder that has not been sent yet", async () => {
    const backend = memoryBackend();
    await scheduleReminders(backend, ENDPOINT, "recordatorios", [NOW]);

    await pruneSentReminders(backend, NOW + 10_000);

    expect(backend.reminders.size).toBe(1);
  });
});

describe("the cheer poke", () => {
  it("schedules an immediate poke to every one of the owner's endpoints", async () => {
    const backend = memoryBackend();
    await saveSubscription(backend, { endpoint: "https://a", p256dh: "p", auth: "a", categories: [], userId: "owner-1" });
    await saveSubscription(backend, { endpoint: "https://b", p256dh: "p", auth: "a", categories: [], userId: "owner-1" });
    await saveSubscription(backend, { endpoint: "https://c", p256dh: "p", auth: "a", categories: [], userId: "somebody-else" });

    await scheduleCheerPoke(backend, "owner-1", NOW);

    const endpoints = [...backend.reminders.values()].map((r) => r.endpoint).sort();
    expect(endpoints).toEqual(["https://a", "https://b"]);
    expect([...backend.reminders.values()].every((r) => r.category === "mimos" && r.fireAt === NOW)).toBe(true);
  });

  it("does nothing for an owner with no subscribed device", async () => {
    const backend = memoryBackend();

    await scheduleCheerPoke(backend, "owner-1", NOW);

    expect(backend.reminders.size).toBe(0);
  });

  it("never records what the cheer was about", async () => {
    const backend = memoryBackend();
    await saveSubscription(backend, { endpoint: "https://a", p256dh: "p", auth: "a", categories: [], userId: "owner-1" });

    await scheduleCheerPoke(backend, "owner-1", NOW);

    const [row] = [...backend.reminders.values()];
    expect(Object.keys(row!).sort()).toEqual(["category", "endpoint", "fireAt", "id", "sentAt"]);
  });

  it("swallows a backend failure rather than losing the cheer", async () => {
    const backend = memoryBackend();
    backend.subscriptionEndpointsOf = async () => {
      throw new Error("connection lost");
    };

    await expect(scheduleCheerPoke(backend, "owner-1", NOW)).resolves.toBeUndefined();
  });
});

describe("the owner's test poke", () => {
  const ORIGINAL_ENV = {
    VAPID_PUBLIC_KEY: process.env.VAPID_PUBLIC_KEY,
    VAPID_PRIVATE_KEY: process.env.VAPID_PRIVATE_KEY,
    VAPID_SUBJECT: process.env.VAPID_SUBJECT,
  };

  beforeEach(() => {
    process.env.VAPID_PUBLIC_KEY = "fixture-public-key";
    process.env.VAPID_PRIVATE_KEY = "fixture-private-key";
    process.env.VAPID_SUBJECT = "mailto:hola@mibebe.com.py";
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function ownedBy(userId: string | null) {
    const backend = memoryBackend();
    await saveSubscription(backend, { endpoint: ENDPOINT, p256dh: "p", auth: "a", categories: ["recordatorios"], userId });
    return backend;
  }

  it("sends one poke, immediately, to the account's own device", async () => {
    const backend = await ownedBy("u1");
    const send = vi.fn(async (): Promise<SendOutcome> => "sent");

    expect(await sendTestPoke(backend, "u1", ENDPOINT, NOW, send)).toBe("sent");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(ENDPOINT, expect.anything(), NOW);
    // Nothing is queued: a test never lingers in the dispatcher's table.
    expect(backend.reminders.size).toBe(0);
  });

  it("refuses another account's device", async () => {
    const backend = await ownedBy("u2");
    const send = vi.fn(async (): Promise<SendOutcome> => "sent");

    expect(await sendTestPoke(backend, "u1", ENDPOINT, NOW, send)).toBe("not-subscribed");
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses an anonymous subscription, even with the right endpoint", async () => {
    const backend = await ownedBy(null);
    const send = vi.fn(async (): Promise<SendOutcome> => "sent");

    expect(await sendTestPoke(backend, "u1", ENDPOINT, NOW, send)).toBe("not-subscribed");
    expect(send).not.toHaveBeenCalled();
  });

  it("finds nothing to send to after the device turned notifications off", async () => {
    const backend = await ownedBy("u1");
    await deleteSubscription(backend, ENDPOINT);
    const send = vi.fn(async (): Promise<SendOutcome> => "sent");

    expect(await sendTestPoke(backend, "u1", ENDPOINT, NOW, send)).toBe("not-subscribed");
    expect(send).not.toHaveBeenCalled();
  });

  it("forgets an endpoint the push service reports gone", async () => {
    const backend = await ownedBy("u1");

    expect(await sendTestPoke(backend, "u1", ENDPOINT, NOW, async () => "gone")).toBe("gone");
    expect(backend.subs.has(ENDPOINT)).toBe(false);
  });

  it("reports a failed send without deleting anything", async () => {
    const backend = await ownedBy("u1");

    expect(await sendTestPoke(backend, "u1", ENDPOINT, NOW, async () => "failed")).toBe("failed");
    expect(backend.subs.has(ENDPOINT)).toBe(true);
  });

  it("does not reach a push service when push is not configured", async () => {
    const backend = await ownedBy("u1");
    delete process.env.VAPID_PRIVATE_KEY;
    const send = vi.fn(async (): Promise<SendOutcome> => "sent");

    expect(await sendTestPoke(backend, "u1", ENDPOINT, NOW, send)).toBe("unconfigured");
    expect(send).not.toHaveBeenCalled();
  });
});
