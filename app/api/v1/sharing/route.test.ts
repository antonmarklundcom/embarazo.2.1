import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// Wave 0 item 0.7 (correction 14) — code deployed before migration 0019 meets
// columns that do not exist yet. The real sharing route must answer a calm
// "no disponible" (404, the same as an unconfigured deployment), not a 500.

const missingColumn = () => Object.assign(new Error("Failed query"), { cause: { code: "ER_BAD_FIELD_ERROR", errno: 1054 } });

vi.mock("@/lib/server/auth", () => ({ isAuthAvailable: () => true, getSession: async () => ({ user: { id: "owner" } }) }));
vi.mock("@/lib/rateLimit", () => ({ clientKeyFromHeaders: () => "synthetic", isRateLimited: () => false }));
vi.mock("@/lib/server/db", () => ({
  dbOrNull: () => ({ transaction: async (run: (tx: unknown) => unknown) => run({
    select: () => ({ from: () => ({ where: () => ({ limit: () => ({ for: async () => [{ id: "owner", deletedAt: null }] }) }) }) }),
  }) }),
}));
vi.mock("@/lib/server/pushBackend", () => ({ drizzlePushBackend: () => ({}) }));
vi.mock("@/lib/server/sharingBackend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/sharingBackend")>();
  const behind = new Proxy({}, { get: () => async () => { throw missingColumn(); } });
  return { ...actual, drizzleSharingBackend: () => behind };
});

import { GET, POST } from "./route";

function post(body: unknown) {
  return new NextRequest("http://localhost/api/v1/sharing", {
    method: "POST", headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" }, body: JSON.stringify(body),
  });
}

describe("0.7 — before migration 0019, sharing fails closed", () => {
  it("GET answers 404 no disponible", async () => {
    const response = await GET(new NextRequest("http://localhost/api/v1/sharing"));
    expect(response!.status).toBe(404);
    expect(await response!.json()).toEqual({ error: "no disponible" });
  });

  it.each([
    { action: "set-levels", revision: 0, levels: { peso: false, pataditas: false, fotos: false } },
    { action: "publish", revision: 0, week: 20, dueDate: null, nextAppointmentAt: null, babyName: null },
    { action: "accept", code: "ABCDEFGHJK" },
    { action: "invite", role: "partner" },
  ])("POST $action answers 404 no disponible", async (body) => {
    const response = await POST(post(body));
    expect(response!.status).toBe(404);
  });
});
