import { afterEach, beforeEach, expect, it, vi } from "vitest";

// "Planeando" reaches the server whoever wrote the mode: Ajustes, a sync pull
// from her other phone, a restore. Real Dexie, so the live query is real too.
vi.mock("@/lib/sync/client", () => ({ ACCOUNT_HEADER: "x-account", ensureAccountLink: async () => ({ status: "anonymous" }) }));
vi.mock("@/lib/sharing/client", () => ({ fetchSharedViews: async () => [] }));

import { db } from "@/lib/db";
import { watchModeChange } from "@/lib/push/client";

const posts: { categories: string[]; consejos?: number[] }[] = [];
const storage = new Map<string, string>();
let stop: () => void = () => undefined;

beforeEach(async () => {
  posts.length = 0;
  storage.clear();
  storage.set("mibebe.push.categories", JSON.stringify(["consejos", "mimos"]));
  const subscription = { endpoint: "https://fcm.googleapis.com/test-only", toJSON: () => ({ keys: { p256dh: "x", auth: "x" } }) };
  vi.stubGlobal("window", { PushManager: {}, Notification: {} });
  vi.stubGlobal("Notification", { permission: "granted" });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("navigator", { userAgent: "Chrome", serviceWorker: { ready: Promise.resolve({ pushManager: { getSubscription: async () => subscription } }) } });
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (init?.method === "POST") posts.push(JSON.parse(init.body as string));
    return { ok: true };
  }));
  await db().profile.clear();
});

afterEach(async () => {
  stop();
  vi.unstubAllGlobals();
  await db().profile.clear();
});

it("publishes the change when something other than Ajustes writes the mode", async () => {
  const id = await db().profile.add({ mode: "embarazada", createdAt: 1 });
  stop = watchModeChange();
  await new Promise((resolve) => setTimeout(resolve, 50));
  await db().profile.update(id, { department: "Central" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(posts).toHaveLength(0);

  await db().profile.update(id, { mode: "planeando" });
  await vi.waitFor(() => expect(posts.at(-1)).toMatchObject({ categories: [], reminders: [], consejos: [] }));

  await db().profile.update(id, { mode: "embarazada" });
  await vi.waitFor(() => expect(posts.at(-1)?.categories).toEqual(["consejos", "mimos"]));
});
