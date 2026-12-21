import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "./route";

const state = vi.hoisted(() => ({
  database: vi.fn(), configured: vi.fn(), dispatch: vi.fn(), prune: vi.fn(), maintain: vi.fn(),
  heartbeat: vi.fn(),
}));
vi.mock("@/lib/server/errorStats", () => ({ recordHeartbeat: state.heartbeat }));
vi.mock("@/lib/server/db", () => ({ dbOrNull: state.database }));
vi.mock("@/lib/server/pushBackend", () => ({ drizzlePushBackend: () => ({}) }));
vi.mock("@/lib/server/maintenance", () => ({ runMaintenance: state.maintain }));
vi.mock("@/lib/server/push", () => ({
  isPushConfigured: state.configured, dispatchDueReminders: state.dispatch, pruneSentReminders: state.prune,
}));

const credential = crypto.randomUUID();
function request(mode = "?mode=maintenance", bearer: string = credential) {
  return POST(new NextRequest("https://example.test/api/v1/push/dispatch" + mode, {
    method: "POST", headers: bearer ? { authorization: "Bearer " + bearer } : {},
  }));
}
beforeEach(() => {
  vi.stubEnv("PUSH_DISPATCH_SECRET", credential);
  state.database.mockReturnValue({});
  state.configured.mockReturnValue(false);
  state.maintain.mockResolvedValue({ expiredTokens: { ok: true, count: 1 } });
  state.dispatch.mockResolvedValue({ sent: 2 });
});
afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks(); });

it("requires a configured matching secret and database for maintenance", async () => {
  expect((await request(undefined, "")).status).toBe(404);
  expect((await request(undefined, crypto.randomUUID())).status).toBe(404);
  state.database.mockReturnValue(null);
  expect((await request()).status).toBe(404);
  vi.stubEnv("PUSH_DISPATCH_SECRET", "");
  state.database.mockReturnValue({});
  expect((await request()).status).toBe(404);
  expect(state.maintain).not.toHaveBeenCalled();
  expect(state.dispatch).not.toHaveBeenCalled();
});

it("runs maintenance without checking VAPID or touching reminders", async () => {
  const response = await request();
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ maintenance: { expiredTokens: { ok: true, count: 1 } } });
  expect(state.configured).not.toHaveBeenCalled();
  expect((await request("")).status).toBe(404);
  expect(state.dispatch).not.toHaveBeenCalled();
  expect(state.prune).not.toHaveBeenCalled();
});

it("keeps dispatch successful and reports redacted failures", async () => {
  state.configured.mockReturnValue(true);
  state.maintain.mockRejectedValueOnce(new Error("sensitive provider details"));
  const response = await request("");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ sent: 2, maintenance: { ok: false, step: "maintenance" } });
  expect(state.prune).toHaveBeenCalledOnce();
  const failure = { uploadIntents: { ok: false, step: "uploadIntents" } };
  state.maintain.mockResolvedValueOnce(failure);
  expect(await (await request("")).json()).toEqual({ sent: 2, maintenance: failure });
});

it("1.8: stamps 'last ran' per job, only for an authenticated run", async () => {
  state.heartbeat.mockResolvedValue(true);
  await request(undefined, crypto.randomUUID());
  expect(state.heartbeat).not.toHaveBeenCalled();
  await request();
  expect(state.heartbeat).toHaveBeenCalledWith({}, "maintenance", expect.any(Number));
  state.configured.mockReturnValue(true);
  await request("");
  expect(state.heartbeat).toHaveBeenLastCalledWith({}, "push-dispatch", expect.any(Number));
});

it("1.8: a heartbeat that cannot be written does not change the response", async () => {
  state.heartbeat.mockResolvedValue(false);
  const response = await request();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ maintenance: { expiredTokens: { ok: true, count: 1 } } });
});
