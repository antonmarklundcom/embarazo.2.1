import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PAUSE_SEEN_KEY, notePaused, resumePending } from "./marker";

// Piece 0.13 — only a resume this phone observed lifts a pause on the server.
// The REAL publishCompanionSnapshot, with the account link and fetch stubbed.

const fixture = vi.hoisted(() => ({ profile: {} as Record<string, unknown> }));

vi.mock("@/lib/db", () => ({
  db: () => ({
    profile: { toArray: async () => [fixture.profile] },
    pregnancy: { toArray: async () => [{ lmpDate: Date.now() - 100 * 86_400_000, dueDate: Date.now() + 180 * 86_400_000 }] },
    weightEntries: { toArray: async () => [] },
    kickSessions: { toArray: async () => [] },
  }),
  notDeleted: (rows: unknown[]) => rows,
}));
vi.mock("@/lib/sync/client", () => ({
  ensureAccountLink: async () => ({ status: "linked", accountId: "owner-1" }),
  accountHeaders: () => ({ "Content-Type": "application/json" }),
}));

const storage = new Map<string, string>();
const bodies: Record<string, unknown>[] = [];
let online = true;

beforeEach(() => {
  storage.clear(); bodies.length = 0; online = true;
  fixture.profile = { id: 1, createdAt: 1 };
  vi.stubGlobal("localStorage", { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) });
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (!online) throw new TypeError("offline");
    bodies.push(JSON.parse(String(init?.body)));
    return { ok: true };
  }));
});
afterEach(() => vi.unstubAllGlobals());

async function publish() {
  const { publishCompanionSnapshot } = await import("@/lib/sharing/client");
  return publishCompanionSnapshot();
}

describe("the resume signal", () => {
  it("an ordinary publish from a phone that never saw the pause carries no pause flag", async () => {
    expect(await publish()).toBe(true);
    expect(bodies[0]).not.toHaveProperty("paused");
    expect(bodies[0]).not.toHaveProperty("pausedAt");
    expect(typeof bodies[0]!.week).toBe("number");
  });

  it("a paused publish sends the neutral state with WHICH pause, and remembers it", async () => {
    fixture.profile.pausedAt = 5000;
    await publish();
    expect(bodies[0]).toEqual({ action: "publish", week: null, dueDate: null, nextAppointmentAt: null, babyName: null, paused: true, pausedAt: 5000 });
    expect(storage.get(PAUSE_SEEN_KEY)).toBe("5000");
  });

  it("(2) an offline resume is carried by the next successful publish with the pause it ends, then cleared", async () => {
    fixture.profile.pausedAt = 5000;
    await publish();
    fixture.profile.pausedAt = null;

    online = false;
    expect(await publish()).toBe(false);
    expect(storage.get(PAUSE_SEEN_KEY)).toBe("5000");

    online = true;
    expect(await publish()).toBe(true);
    expect(bodies.at(-1)).toMatchObject({ paused: false, pausedAt: 5000 });
    // After a real resume the family gets the week again.
    expect(typeof bodies.at(-1)!.week).toBe("number");
    expect(storage.has(PAUSE_SEEN_KEY)).toBe(false);

    await publish();
    expect(bodies.at(-1)).not.toHaveProperty("paused");
  });

  it("(3) a phone that saw pause and resume only through sync delivers that resume", async () => {
    notePaused(7000); // app start after sync brought the pause
    fixture.profile.pausedAt = null; // a later sync brought the resume
    await publish();
    expect(bodies[0]).toMatchObject({ paused: false, pausedAt: 7000 });
  });

  it("(5) remembers the LATER of two pauses it saw, never an earlier one", () => {
    notePaused(9000);
    notePaused(8000);
    expect(resumePending(false)).toEqual({ pausedAt: 9000 });
    notePaused(9500);
    expect(resumePending(false)).toEqual({ pausedAt: 9500 });
    expect(resumePending(true)).toBeNull();
  });

  it("(4) a marker in the previous format ('1') resumes without an identity, and is replaced by the next pause seen", async () => {
    storage.set(PAUSE_SEEN_KEY, "1");
    expect(resumePending(false)).toEqual({});
    await publish();
    expect(bodies[0]).toMatchObject({ paused: false });
    expect(bodies[0]).not.toHaveProperty("pausedAt");

    storage.set(PAUSE_SEEN_KEY, "1");
    notePaused(6000);
    expect(storage.get(PAUSE_SEEN_KEY)).toBe("6000");
  });
});
