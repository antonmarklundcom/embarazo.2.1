import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// Plan item 4.5: opening the app signed in, and syncing, count as using the
// account. The stamp itself is tested in lib/server/accountActivity.test.ts;
// here only who calls it, for whom, and that it never changes the answer.

const state = vi.hoisted(() => ({
  session: null as null | { user: { id: string } },
  touch: vi.fn(async () => true),
}));
vi.mock("@/lib/server/auth", () => ({
  isAuthAvailable: () => true,
  availableProviders: () => [],
  getSession: async () => state.session,
}));
vi.mock("@/lib/server/db", () => ({ dbOrNull: () => ({ fake: true }) }));
vi.mock("@/lib/server/accountActivity", () => ({ touchAccountActivity: state.touch }));
vi.mock("@/lib/server/support", () => ({ userSyncState: async () => ({ syncEpoch: 0 }) }));
vi.mock("@/lib/server/supportBackend", () => ({ drizzleSupportBackend: () => ({}) }));
vi.mock("@/lib/server/sync", async (original) => ({
  ...(await original<typeof import("@/lib/server/sync")>()),
  drizzleBackend: () => ({}),
  pullRecords: async () => ({ records: [], cursor: 0 }),
}));

import { GET as authStatusGET } from "./auth-status/route";
import { GET as syncGET } from "./sync/route";

let ip = 0;
const req = (path: string) =>
  new NextRequest(`http://localhost${path}`, { headers: { "x-forwarded-for": `10.9.0.${++ip}` } });

beforeEach(() => {
  state.session = null;
  state.touch.mockReset();
  state.touch.mockResolvedValue(true);
});

describe("auth-status stamps activity for a signed-in account only", () => {
  it("stamps her own id", async () => {
    state.session = { user: { id: "u1" } };
    const response = await authStatusGET(req("/api/v1/auth-status"));
    expect(response.status).toBe(200);
    expect(state.touch).toHaveBeenCalledWith({ fake: true }, "u1");
  });

  it("stamps nothing for a signed-out device", async () => {
    const response = await authStatusGET(req("/api/v1/auth-status"));
    expect((await response.json()).signedIn).toBe(false);
    expect(state.touch).not.toHaveBeenCalled();
  });

  it("answers the same when the stamp could not be written (e.g. before migration 0022)", async () => {
    state.session = { user: { id: "u1" } };
    state.touch.mockResolvedValue(false);
    const response = await authStatusGET(req("/api/v1/auth-status"));
    expect(response.status).toBe(200);
    expect((await response.json()).signedIn).toBe(true);
  });
});

describe("sync stamps activity, pull included", () => {
  it("stamps on a pull (reading counts as using it)", async () => {
    state.session = { user: { id: "u1" } };
    const response = await syncGET(req("/api/v1/sync?since=0"));
    expect(response!.status).toBe(200);
    expect(state.touch).toHaveBeenCalledWith({ fake: true }, "u1");
  });

  it("stamps nothing without a session", async () => {
    const response = await syncGET(req("/api/v1/sync?since=0"));
    expect(response!.status).toBe(401);
    expect(state.touch).not.toHaveBeenCalled();
  });
});
