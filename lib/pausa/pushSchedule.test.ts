import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { weekStartTimes } from "@/lib/push/weekly";
import { appointmentReminderTimes } from "@/lib/appointments";

// Piece 0.13 — the REAL push client (lib/push/client.ts) deciding what this
// phone publishes while tracking is paused, and after it resumes. The server
// replaces each category's queue with what it is sent, so an empty list here is
// what cancels reminders that were already queued.

const NOW = new Date(2026, 10, 4, 12, 0).getTime();
const LMP = new Date(2026, 6, 6).getTime();
const CONTROL = NOW + 3 * 24 * 60 * 60 * 1000;

const fixture = vi.hoisted(() => ({
  profile: {} as Record<string, unknown>,
  views: [] as unknown[],
}));

vi.mock("@/lib/db", () => ({
  db: () => ({
    profile: { toArray: async () => [fixture.profile] },
    pregnancy: { toArray: async () => [{ lmpDate: LMP }] },
  }),
  notDeleted: (rows: unknown[]) => rows,
}));
vi.mock("@/lib/sync/client", () => ({ ACCOUNT_HEADER: "x-account", ensureAccountLink: async () => ({ status: "anonymous" }) }));
vi.mock("@/lib/sharing/client", () => ({ fetchSharedViews: async () => fixture.views, publishCompanionSnapshot: async () => true }));

const ALL = ["recordatorios", "consejos", "mimos"];

describe("push schedule and the pause", () => {
  const storage = new Map<string, string>();
  const saved: Record<string, unknown>[] = [];
  const policies: unknown[] = [];
  const permission = vi.fn(async () => "granted");
  const subscription = { endpoint: "https://fcm.googleapis.com/test-only", toJSON: () => ({ keys: { p256dh: "fixture", auth: "fixture" } }) };

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    storage.clear(); saved.length = 0; policies.length = 0; permission.mockClear();
    fixture.profile = { id: 1, nextAppointment: CONTROL, createdAt: NOW };
    fixture.views = [];
    storage.set("mibebe.push.categories", JSON.stringify(ALL));
    vi.stubGlobal("window", { PushManager: {}, Notification: {} });
    vi.stubGlobal("Notification", { permission: "granted", requestPermission: permission });
    vi.stubGlobal("caches", { open: async () => ({ delete: async () => true, put: async (_k: unknown, res: Response) => { policies.push(JSON.parse(await res.text())); }, match: async () => undefined }) });
    vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) });
    vi.stubGlobal("navigator", { userAgent: "Chrome", serviceWorker: { ready: Promise.resolve({ pushManager: { getSubscription: async () => subscription, subscribe: async () => subscription } }) } });
    vi.stubGlobal("fetch", vi.fn(async (_input: unknown, init?: RequestInit) => {
      if (init?.method === "POST") { saved.push(JSON.parse(init.body as string)); return { ok: true }; }
      return { ok: true, json: async () => ({ publicKey: "BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }) };
    }));
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("unpaused: she still gets everything she had (control, weekly, mimos)", async () => {
    const client = await import("@/lib/push/client");
    await client.applyPauseToPush();
    expect(saved[0]?.categories).toEqual(ALL);
    expect(saved[0]?.reminders).toEqual(appointmentReminderTimes(CONTROL, NOW));
    expect((saved[0]?.reminders as number[]).length).toBeGreaterThan(0);
    expect(saved[0]?.consejos).toEqual(weekStartTimes(LMP, NOW));
    expect(policies.at(-1)).toEqual(ALL);
  });

  it("paused: publishes nothing for the pregnancy, which empties the server's queue", async () => {
    fixture.profile.pausedAt = NOW - 1000;
    const client = await import("@/lib/push/client");
    await client.applyPauseToPush();
    expect(saved[0]).toMatchObject({ categories: [], reminders: [], consejos: [] });
    // The service worker is told too, so a poke already in flight says nothing.
    expect(policies.at(-1)).toEqual([]);
    // Her own choice is untouched, so resuming needs no new question.
    expect(storage.get("mibebe.push.categories")).toBe(JSON.stringify(ALL));
    expect(permission).not.toHaveBeenCalled();
  });

  it("paused: the app-start refresh also empties the control reminders", async () => {
    fixture.profile.pausedAt = NOW - 1000;
    const client = await import("@/lib/push/client");
    await client.refreshWeeklyTips();
    expect(saved[0]).toMatchObject({ categories: [], reminders: [], consejos: [] });
  });

  it("paused: changing a toggle in Ajustes still publishes nothing", async () => {
    fixture.profile.pausedAt = NOW - 1000;
    const client = await import("@/lib/push/client");
    await client.setCategories(["recordatorios", "consejos"]);
    expect(saved[0]).toMatchObject({ categories: [], reminders: [], consejos: [] });
  });

  it("planning mode with a pregnancy row: no pregnancy week is scheduled", async () => {
    fixture.profile.mode = "planeando";
    const client = await import("@/lib/push/client");
    await client.setCategories(["consejos"]);
    expect(saved[0]?.consejos).toEqual([]);
  });

  it("resumed: the first app start re-sends the full schedule, without asking permission", async () => {
    fixture.profile.pausedAt = NOW - 1000;
    let client = await import("@/lib/push/client");
    await client.applyPauseToPush();
    expect(storage.get(client.PAUSE_APPLIED_KEY)).toBe("1");

    fixture.profile.pausedAt = null;
    vi.resetModules();
    client = await import("@/lib/push/client");
    await client.refreshWeeklyTips();

    const last = saved.at(-1)!;
    expect(last.categories).toEqual(ALL);
    expect(last.reminders).toEqual(appointmentReminderTimes(CONTROL, NOW));
    expect(last.consejos).toEqual(weekStartTimes(LMP, NOW));
    expect(storage.has(client.PAUSE_APPLIED_KEY)).toBe(false);
    expect(permission).not.toHaveBeenCalled();
  });

  it("a companion whose owner paused gets no weekly poke keyed to her", async () => {
    fixture.profile = { id: 1, createdAt: NOW };
    fixture.views = [{ role: "partner", snapshot: { paused: true, week: null, dueDate: null, nextAppointmentAt: null, babyName: null, updatedAt: NOW } }];
    vi.doMock("@/lib/db", () => ({
      db: () => ({ profile: { toArray: async () => [fixture.profile] }, pregnancy: { toArray: async () => [] } }),
      notDeleted: (rows: unknown[]) => rows,
    }));
    const client = await import("@/lib/push/client");
    await client.refreshWeeklyTips();
    expect(saved[0]?.consejos).toEqual([]);
    vi.doUnmock("@/lib/db");
  });
});
