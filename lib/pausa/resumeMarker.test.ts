import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PAUSE_SEEN_KEY } from "./marker";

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
    expect(typeof bodies[0]!.week).toBe("number");
  });

  it("a paused publish sends the neutral state and remembers the pause", async () => {
    fixture.profile.pausedAt = 5;
    await publish();
    expect(bodies[0]).toEqual({ action: "publish", week: null, dueDate: null, nextAppointmentAt: null, babyName: null, paused: true });
    expect(storage.get(PAUSE_SEEN_KEY)).toBe("1");
  });

  it("an offline resume is carried by the next successful publish, then cleared", async () => {
    fixture.profile.pausedAt = 5;
    await publish();
    fixture.profile.pausedAt = null;

    online = false;
    expect(await publish()).toBe(false);
    expect(storage.get(PAUSE_SEEN_KEY)).toBe("1");

    online = true;
    expect(await publish()).toBe(true);
    expect(bodies.at(-1)).toMatchObject({ paused: false });
    // After a real resume the family gets the week again.
    expect(typeof bodies.at(-1)!.week).toBe("number");
    expect(storage.has(PAUSE_SEEN_KEY)).toBe(false);

    await publish();
    expect(bodies.at(-1)).not.toHaveProperty("paused");
  });

  it("a phone that saw the pause through sync (app start) delivers the resume it later syncs", async () => {
    const { notePaused } = await import("./marker");
    notePaused(true); // app start after sync brought the pause
    fixture.profile.pausedAt = null; // a later sync brought the resume
    await publish();
    expect(bodies[0]).toMatchObject({ paused: false });
  });
});
