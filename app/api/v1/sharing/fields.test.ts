import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { leftOutKey } from "@/lib/sharing/choices";

// Plan 2.9 — the real route over a small in-memory backend: what a companion
// receives, what the owner receives, and which requests are refused.

const CONTROL = 1_800_000_000_000;
const state = vi.hoisted(() => ({
  user: "owner",
  tasks: new Set<string>(),
  snapshot: null as Record<string, unknown> | null,
}));

vi.mock("@/lib/server/auth", () => ({ isAuthAvailable: () => true, getSession: async () => ({ user: { id: state.user } }) }));
vi.mock("@/lib/rateLimit", () => ({ clientKeyFromHeaders: () => "synthetic", isRateLimited: () => false }));
vi.mock("@/lib/server/db", () => ({
  dbOrNull: () => ({ transaction: async (run: (tx: unknown) => unknown) => run({
    select: () => ({ from: () => ({ where: () => ({ limit: () => ({ for: async () => [{ id: state.user, deletedAt: null }] }) }) }) }),
  }) }),
}));
vi.mock("@/lib/server/pushBackend", () => ({ drizzlePushBackend: () => ({}) }));
vi.mock("@/lib/server/sharingBackend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/sharingBackend")>();
  const roles: Record<string, string> = { owner: "owner", partner: "partner", family: "family" };
  const row = (userId: string) => ({ pregnancyId: "p1", userId, role: roles[userId], accompanyingAt: userId === "owner" ? null : CONTROL, createdAt: new Date(0) });
  const backend = {
    findPregnancyByOwner: async (userId: string) => (userId === "owner" ? "p1" : null),
    findPregnancyOwner: async () => "owner",
    liveMembership: async (userId: string) => (roles[userId] ? row(userId) : null),
    liveMembershipsOf: async (userId: string) => (roles[userId] ? [row(userId)] : []),
    liveMembersOf: async () => Object.keys(roles).map(row),
    findSharingAuthority: async () => ({ revision: 0, sharePeso: false, sharePataditas: false, shareFotos: false }),
    findSnapshot: async () => state.snapshot,
    upsertSnapshot: async (next: Record<string, unknown>) => { state.snapshot = { ...next }; },
    tasksOf: async () => [...state.tasks].map((itemKey) => ({ itemKey, doneAt: null, updatedAt: 1 })),
    upsertTask: async (task: { itemKey: string }) => { state.tasks.add(task.itemKey); },
    deleteTask: async (_: string, itemKey: string) => { state.tasks.delete(itemKey); },
    cheersOf: async () => [],
  };
  return { ...actual, drizzleSharingBackend: () => backend };
});

import { GET, POST } from "./route";

const PUBLISH = { action: "publish", week: 24, dueDate: CONTROL + 1, nextAppointmentAt: CONTROL, babyName: "Silvia" };

async function post(user: string, body: unknown) {
  state.user = user;
  const response = await POST(new NextRequest("http://localhost/api/v1/sharing", {
    method: "POST", headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" }, body: JSON.stringify(body),
  }));
  return { status: response!.status, body: await response!.json() };
}

async function view(user: string) {
  state.user = user;
  const response = await GET(new NextRequest("http://localhost/api/v1/sharing"));
  return (await response!.json()).views[0] as Record<string, unknown> & { snapshot: Record<string, unknown> };
}

beforeEach(() => {
  state.tasks.clear();
  state.snapshot = null;
});

describe("plan 2.9 — the sharing route", () => {
  it("tells the owner her choices, on her view and on every publish; never a companion", async () => {
    expect((await post("owner", { ...PUBLISH, revision: 0 })).body.fields).toEqual({ babyName: true, nextAppointmentAt: true, birth: false });
    // Also on a refused publish, so a new phone learns them at once.
    const refused = await post("owner", { ...PUBLISH, revision: 7 });
    expect(refused.status).toBe(409);
    expect(refused.body.fields).toEqual({ babyName: true, nextAppointmentAt: true, birth: false });
    expect(await view("owner")).toHaveProperty("fields");
    await post("owner", { action: "set-field", field: "babyName", shared: false });
    for (const user of ["partner", "family"]) expect(await view(user)).not.toHaveProperty("fields");
  });

  it("control date left out: a companion gets neither the date nor the marker that repeats it", async () => {
    await post("owner", { ...PUBLISH, revision: 0 });
    expect(await view("partner")).toMatchObject({ accompanyingAt: CONTROL, snapshot: { nextAppointmentAt: CONTROL } });
    const answer = await post("owner", { action: "set-field", field: "nextAppointmentAt", shared: false });
    expect(answer).toMatchObject({ status: 200, body: { ok: true, fields: { babyName: true, nextAppointmentAt: false, birth: false } } });
    // An old installed app publishes the date again.
    expect((await post("owner", PUBLISH)).status).toBe(200);
    for (const user of ["partner", "family"]) {
      const seen = await view(user);
      expect(JSON.stringify(seen)).not.toContain(String(CONTROL) + ",");
      expect(seen).toMatchObject({ accompanyingAt: null, snapshot: { nextAppointmentAt: null, babyName: "Silvia" } });
      expect(JSON.stringify(seen)).not.toContain(leftOutKey("nextAppointmentAt"));
    }
  });

  it("refuses any other field, a missing answer, and a reserved key through the task actions", async () => {
    for (const body of [
      { action: "set-field", field: "week", shared: false },
      { action: "set-field", field: "babyName" },
      { action: "set-field", field: "babyName", shared: false, pregnancyId: "p1" },
      { action: "assign-task", itemKey: leftOutKey("babyName") },
      { action: "unassign-task", itemKey: leftOutKey("babyName") },
    ]) expect((await post("owner", body)).status).toBe(400);
  });
});

describe("plan 2.2 — the birth on the wire", () => {
  const BORN = { action: "publish", revision: 0, phase: "born", babyAgeWeeks: 5, week: null, dueDate: null, nextAppointmentAt: null, babyName: "Silvia" };

  it("needs her yes first; then companions get born and an age, never a date", async () => {
    await post("owner", { ...PUBLISH, revision: 0 });
    expect((await post("owner", BORN)).body).toMatchObject({ ok: true, kept: true });
    expect((await view("family")).snapshot).toMatchObject({ week: 24, born: false });
    await post("owner", { action: "set-field", field: "birth", shared: true });
    await post("owner", BORN);
    for (const user of ["partner", "family"]) {
      const seen = await view(user);
      expect(seen.snapshot).toEqual({
        week: null, dueDate: null, nextAppointmentAt: null, babyName: "Silvia", born: true, babyAgeWeeks: 5, updatedAt: expect.any(Number),
      });
      expect(seen.accompanyingAt).toBeNull();
    }
  });

  it("refuses a birth date, an age without a birth, a birth without an age, and stored values sent as a week", async () => {
    for (const change of [
      { birthDate: CONTROL },
      { phase: undefined },
      { phase: "pregnancy" },
      { babyAgeWeeks: undefined },
      { babyAgeWeeks: 261 },
      { babyAgeWeeks: -1 },
      { babyAgeWeeks: 5.5 },
      { phase: "withdrawn" },
      { week: 1005 },
      { week: 0 },
    ]) expect((await post("owner", { ...BORN, ...change })).status, JSON.stringify(change)).toBe(400);
  });
});
