import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { ACCOUNT_HEADER } from "@/lib/server/requestGuard";
import { POST } from "./route";

const state = vi.hoisted(() => ({
  session: vi.fn(), save: vi.fn(), schedule: vi.fn(), lookup: vi.fn(),
}));
vi.mock("@/lib/server/db", () => ({ dbOrNull: () => ({}) }));
vi.mock("@/lib/server/auth", () => ({ getSession: state.session }));
vi.mock("@/lib/rateLimit", () => ({ isRateLimited: () => false, clientKeyFromHeaders: () => "fixture" }));
vi.mock("@/lib/server/accountWrite", () => ({
  AccountWriteDenied: class extends Error {},
  withAccountWrite: (_db: unknown, _owners: unknown, run: (tx: unknown) => Promise<void>) => run({}),
}));
vi.mock("@/lib/server/push", () => ({
  isPushConfigured: () => true, saveSubscription: state.save, scheduleReminders: state.schedule,
}));
vi.mock("@/lib/server/pushBackend", () => ({
  UnknownPushSubscription: class extends Error {},
  drizzlePushBackend: () => ({ subscriptionOf: state.lookup }),
}));

function post(mode?: string, account?: string) {
  const headers = new Headers({ "Content-Type": "application/json", Origin: "https://example.test", Host: "example.test", "Sec-Fetch-Site": "same-origin" });
  if (mode !== undefined) headers.set("X-Push-Mode", mode);
  if (account) headers.set(ACCOUNT_HEADER, account);
  return POST(new NextRequest("https://example.test/api/v1/push", {
    method: "POST", headers,
    body: JSON.stringify({
      endpoint: "https://fcm.googleapis.com/fixture", keys: { p256dh: "fixture", auth: "fixture" },
      categories: ["mimos"], consejos: [],
    }),
  }));
}
beforeEach(() => {
  vi.resetAllMocks();
  state.session.mockResolvedValue(null);
  state.lookup.mockResolvedValue(null);
});

it("accepts anonymous opt-in and unmarked installed clients, rejects malformed mode", async () => {
  for (const mode of ["opt-in", undefined]) {
    expect((await post(mode)).status).toBe(200);
    expect(state.save).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ refreshOnly: false, userId: null }));
  }
  expect((await post("other")).status).toBe(400);
  expect(state.save).toHaveBeenCalledTimes(2);
});

it("does not schedule when a passive refresh finds no row under lock", async () => {
  const { UnknownPushSubscription } = await import("@/lib/server/pushBackend");
  state.save.mockRejectedValueOnce(new UnknownPushSubscription());
  expect((await post("refresh")).status).toBe(404);
  expect(state.save).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ refreshOnly: true }));
  expect(state.schedule).not.toHaveBeenCalled();
  state.lookup.mockResolvedValue({ userId: null });
  expect((await post("refresh")).status).toBe(200);
  expect(state.schedule).toHaveBeenCalledOnce();
});

it("still refuses expired and switched sessions and accepts a matching refresh", async () => {
  expect((await post("refresh", "owner")).status).toBe(401);
  state.session.mockResolvedValue({ user: { id: "owner" } });
  expect((await post("refresh", "other")).ok).toBe(false);
  expect(state.save).not.toHaveBeenCalled();
  state.lookup.mockResolvedValue({ userId: "owner" });
  expect((await post("refresh", "owner")).status).toBe(200);
  expect(state.save).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ userId: "owner", refreshOnly: true }));
});
