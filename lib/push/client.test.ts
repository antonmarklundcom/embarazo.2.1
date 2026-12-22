import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const profile = vi.hoisted(() => ({
  mode: "embarazada",
  nextAppointment: undefined as number | undefined,
  companionReminder: false,
}));

vi.mock("@/lib/db", () => ({ db: () => ({ profile: { toArray: async () => [profile] }, pregnancy: { toArray: async () => [] } }), notDeleted: (rows: unknown[]) => rows }));
vi.mock("@/lib/sync/client", () => ({ ACCOUNT_HEADER: "x-account", ensureAccountLink: async () => ({ status: "anonymous" }) }));
vi.mock("@/lib/sharing/client", () => ({ fetchSharedViews: async () => [] }));

describe("weekly notification consent", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    profile.nextAppointment = undefined;
    profile.companionReminder = false;
    profile.mode = "embarazada";
  });
  const storage = new Map<string, string>();
  const saved: Record<string, unknown>[] = [];
  const permission = vi.fn(async () => "granted");
  let existing: object | null;
  let saveOk: boolean;
  const subscription = { endpoint: "https://fcm.googleapis.com/test-only", toJSON: () => ({ keys: { p256dh: "fixture", auth: "fixture" } }) };

  beforeEach(() => {
    vi.resetModules();
    storage.clear(); saved.length = 0; permission.mockClear(); existing = null; saveOk = true;
    vi.stubGlobal("window", { PushManager: {}, Notification: {} });
    vi.stubGlobal("Notification", { permission: "default", requestPermission: permission });
    vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) });
    vi.stubGlobal("navigator", { userAgent: "Chrome", serviceWorker: { ready: Promise.resolve({ pushManager: { getSubscription: async () => existing, subscribe: async () => subscription } }) } });
    vi.stubGlobal("fetch", vi.fn(async (_input: unknown, init?: RequestInit) => {
      if (init?.method === "POST") { saved.push(JSON.parse(init.body as string)); return { ok: saveOk }; }
      return { ok: true, json: async () => ({ publicKey: "BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }) };
    }));
  });

  it("sends no category and an empty queue while planning, keeping her choices", async () => {
    const { applyModeChange } = await import("./client");
    existing = subscription;
    vi.stubGlobal("Notification", { permission: "granted" });
    const chosen = JSON.stringify(["recordatorios", "consejos", "mimos"]);
    storage.set("mibebe.push.categories", chosen);
    profile.nextAppointment = Date.now() + 5 * 86_400_000;
    profile.mode = "planeando";
    await applyModeChange();
    expect(saved.at(-1)).toMatchObject({ categories: [], reminders: [], consejos: [] });
    expect(storage.get("mibebe.push.categories")).toBe(chosen);

    profile.mode = "embarazada";
    await applyModeChange();
    expect(saved.at(-1)?.categories).toEqual(["recordatorios", "consejos", "mimos"]);
    expect((saved.at(-1)?.reminders as number[]).length).toBeGreaterThan(0);
    expect((saved.at(-1)?.consejos as number[]).length).toBeGreaterThan(0);
  });

  it("switched offline, stops the server on the next start", async () => {
    const { applyModeChange, refreshWeeklyTips, pushResyncPending } = await import("./client");
    existing = subscription;
    vi.stubGlobal("Notification", { permission: "granted" });
    storage.set("mibebe.push.categories", JSON.stringify(["consejos", "mimos"]));
    profile.mode = "planeando";
    saveOk = false;
    await applyModeChange();
    expect(pushResyncPending()).toBe(true);
    saveOk = true;
    await refreshWeeklyTips();
    expect(saved.at(-1)).toMatchObject({ categories: [], reminders: [], consejos: [] });
    expect(pushResyncPending()).toBe(false);
  });

  it("corrects the server when she switches while an older publish is on its way", async () => {
    const { refreshReminders } = await import("./client");
    existing = subscription;
    vi.stubGlobal("Notification", { permission: "granted" });
    storage.set("mibebe.push.categories", JSON.stringify(["consejos", "mimos"]));
    const send = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementationOnce(async (input, init) => {
      profile.mode = "planeando";
      return send(input, init);
    });
    await refreshReminders();
    expect(saved).toHaveLength(2);
    expect(saved[0]?.categories).toEqual(["consejos", "mimos"]);
    expect(saved[1]).toMatchObject({ categories: [], reminders: [], consejos: [] });
  });

  it("replaces moved and cleared slots while keeping companion times out of the preview", async () => {
    const { refreshReminders } = await import("./client");
    const at = (day: number, hour = 0) => new Date(2026, 7, day, hour).getTime();
    vi.spyOn(Date, "now").mockReturnValue(at(20, 20));
    existing = subscription;
    vi.stubGlobal("Notification", { permission: "granted" });
    storage.set("mibebe.push.categories", JSON.stringify(["recordatorios"]));
    profile.companionReminder = true;
    const preview = vi.fn();
    for (const value of [at(21), at(23), undefined]) {
      profile.nextAppointment = value;
      await refreshReminders(at(21), null, preview);
    }
    expect(saved.map((body) => body.reminders)).toEqual([
      [at(21, 8)],
      [at(21, 8), at(22, 18), at(23, 8)],
      [at(21, 8)],
    ]);
    expect(preview.mock.calls).toEqual([[[at(21, 8)]], [[at(22, 18), at(23, 8)]], [[]]]);
  });

  it("does not promise an alert without a subscription, category or successful sync", async () => {
    const { refreshReminders } = await import("./client");
    vi.stubGlobal("Notification", { permission: "granted" });
    const preview = vi.fn();
    profile.nextAppointment = Date.now() + 3600000;
    await refreshReminders(null, null, preview);
    existing = subscription;
    storage.set("mibebe.push.categories", JSON.stringify(["mimos"]));
    await refreshReminders(null, null, preview);
    storage.set("mibebe.push.categories", JSON.stringify(["recordatorios"]));
    saveOk = false;
    await refreshReminders(null, null, preview);
    expect(preview.mock.calls).toEqual([["off"], ["off"], ["error"]]);
  });

  it("prepares without prompting, then asks directly on the user's click and enables only weeks", async () => {
    const client = await import("./client");
    await client.readPushState();
    expect(permission).not.toHaveBeenCalled();
    const enabling = client.enableWeekStartNotice();
    expect(permission).toHaveBeenCalledOnce();
    expect(await enabling).toBe("on");
    expect(saved[0]?.categories).toEqual(["consejos"]);
    expect(saved[0]?.reminders).toEqual([]);
  });

  it("preserves existing choices and does not replace companion appointment times", async () => {
    existing = subscription;
    storage.set("mibebe.push.categories", JSON.stringify(["recordatorios", "mimos"]));
    const client = await import("./client");
    await client.readPushState();
    await client.enableWeekStartNotice();
    expect(saved[0]?.categories).toEqual(["recordatorios", "consejos", "mimos"]);
    expect(saved[0]).not.toHaveProperty("reminders");
  });

  it("distinguishes anonymous opt-in from startup, schedule and full resync", async () => {
    const client = await import("./client");
    await client.enableOnboardingNotices(["consejos"]);
    existing = subscription;
    await client.refreshWeeklyTips();
    await client.refreshReminders();
    storage.set("mibebe.push.resync", "1");
    await client.refreshWeeklyTips();
    await client.enableWeekStartNotice();
    await client.setCategories(["consejos", "mimos"]);
    await client.setCategories(["mimos"]);
    const modes = vi.mocked(fetch).mock.calls
      .filter(([, init]) => init?.method === "POST")
      .map(([, init]) => new Headers(init?.headers).get("X-Push-Mode"));
    expect(modes).toEqual(["opt-in", "refresh", "refresh", "refresh", "opt-in", "opt-in", "refresh"]);
  });

  it("retries failed opt-in across restart until the server creates the row, then refreshes", async () => {
    const client = await import("./client");
    existing = subscription;
    let row = false;
    const modes: string[] = [];
    const original = fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== "POST") return original(input, init);
      const mode = new Headers(init.headers).get("X-Push-Mode")!;
      modes.push(mode);
      if (modes.length === 1) throw new TypeError("offline");
      if (modes.length === 2) return { ok: false };
      if (mode === "opt-in") row = true;
      return { ok: row };
    });
    expect(await client.enableOnboardingNotices(["consejos"])).toBe("on");
    expect(client.pushResyncPending()).toBe(true);
    vi.resetModules();
    const restarted = await import("./client");
    await restarted.refreshReminders();
    await restarted.refreshWeeklyTips();
    expect(modes).toEqual(["opt-in", "opt-in", "opt-in"]);
    expect(row).toBe(true);
    expect(restarted.pushResyncPending()).toBe(false);
    await restarted.refreshWeeklyTips();
    expect(modes.at(-1)).toBe("refresh");
  });

  it("forgets pending opt-in even if the failed POST settles after sign-out", async () => {
    const client = await import("./client");
    existing = subscription;
    let finish!: () => void;
    const waiting = new Promise<void>(resolve => { finish = resolve; });
    const original = fetch;
    const modes: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== "POST") return original(input, init);
      modes.push(new Headers(init.headers).get("X-Push-Mode")!);
      await waiting;
      return { ok: false };
    });
    const enabling = client.enablePush(["consejos"]);
    await vi.waitFor(() => expect(modes).toHaveLength(1));
    await client.endPushForSignOut();
    finish();
    await enabling;
    expect(storage.has("mibebe.push.resync")).toBe(false);
    await client.refreshWeeklyTips();
    expect(modes).toEqual(["opt-in"]);
    storage.set("mibebe.push.categories", '["consejos"]');
    await client.refreshWeeklyTips();
    expect(modes).toEqual(["opt-in", "refresh"]);
  });

  it("cannot restore pending consent if a settings subscription read fails after sign-out", async () => {
    const client = await import("./client");
    let rejectRead!: () => void;
    const getSubscription = vi.fn().mockImplementationOnce(() => new Promise((_resolve, reject) => {
      rejectRead = () => reject(new Error("browser"));
    })).mockResolvedValue(null);
    vi.stubGlobal("navigator", { serviceWorker: { ready: Promise.resolve({ pushManager: { getSubscription } }) } });
    const setting = client.setCategories(["consejos"]);
    await vi.waitFor(() => expect(getSubscription).toHaveBeenCalledOnce());
    await client.endPushForSignOut();
    rejectRead();
    await setting;
    expect(storage.has("mibebe.push.resync")).toBe(false);
  });

  it("treats selecting a default category with no stored choices as opt-in", async () => {
    const client = await import("./client");
    existing = subscription;
    expect(storage.has("mibebe.push.categories")).toBe(false);
    await client.setCategories(["recordatorios"]);
    const post = vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === "POST");
    expect(new Headers(post?.[1]?.headers).get("X-Push-Mode")).toBe("opt-in");
  });

  it("retains a pending resync when the server refuses the subscription", async () => {
    saveOk = false;
    const client = await import("./client");
    await client.enableWeekStartNotice();
    expect(client.pushResyncPending()).toBe(true);
  });
});
