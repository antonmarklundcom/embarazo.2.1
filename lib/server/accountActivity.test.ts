import { beforeEach, describe, expect, it, vi } from "vitest";

const account = vi.hoisted(() => ({
  deleteAccountData: vi.fn(async () => ({ users: 1 })),
  deletePhotoBlobs: vi.fn(async () => 0),
}));
vi.mock("./account", () => ({
  deleteAccountData: account.deleteAccountData,
  drizzleAccountExecutor: () => ({ marker: "executor", deletePhotoBlobs: account.deletePhotoBlobs }),
}));

import type { Database } from "./db";
import {
  DELETE_GRACE_DAYS,
  RETENTION_DAYS,
  STALE_WARNING_DAYS,
  WARN_AFTER_DAYS,
  WARNING_LEAD_DAYS,
  drizzleRetentionStore,
  hasWorkingAddress,
  isClaimable,
  isDueForDeletion,
  isDueForWarning,
  resetActivityThrottleForTests,
  runRetention,
  touchAccountActivity,
  type ActivityRow,
  type RetentionDeps,
  type RetentionStore,
  type RetentionUser,
} from "./accountActivity";

const DAY = 86_400_000;
const T0 = Date.UTC(2027, 0, 1); // her last activity, in every scenario
const at = (days: number) => T0 + days * DAY;
/** Warning at 700 days, deletion at warning + 30 days + 1 day of grace. */
const DUE = RETENTION_DAYS + DELETE_GRACE_DAYS;

// ---------------------------------------------------------------------------
// A store that applies the reference rules to rows in memory. Each mutating
// method does its check and its write in one synchronous step after an await,
// which is what the conditional UPDATE / FOR UPDATE give the real store.
// ---------------------------------------------------------------------------

function world(users: RetentionUser[], rows: ActivityRow[]) {
  const deleted: string[] = [];
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 1));
  const user = (id: string) => users.find((u) => u.id === id && !u.deleting);
  const row = (id: string) => rows.find((r) => r.userId === id);
  const live = () => rows.filter((r) => {
    const u = user(r.userId);
    return u && hasWorkingAddress(u);
  });
  const calls: string[] = [];
  const store: RetentionStore = {
    async deletionCandidates(now, limit) {
      calls.push("deletionCandidates");
      return live().filter((r) => isDueForDeletion(r, now)).map((r) => r.userId).slice(0, limit);
    },
    async deleteIfStillDue(id, now) {
      calls.push("deleteIfStillDue");
      await tick();
      const r = row(id);
      const u = user(id);
      if (!r || !u || !hasWorkingAddress(u) || !isDueForDeletion(r, now)) return 0;
      // "The existing path": the real store calls deleteAccountData (tested below).
      u.deleting = true;
      rows.splice(rows.indexOf(r), 1);
      deleted.push(id);
      return 1;
    },
    async warningCandidates(now, limit) {
      calls.push("warningCandidates");
      return live().filter((r) => isDueForWarning(r, now) && isClaimable(r, now))
        .map((r) => ({ userId: r.userId, email: user(r.userId)!.email, lastActiveAt: r.lastActiveAt }))
        .slice(0, limit);
    },
    async claimWarning(id, observed, now) {
      calls.push("claimWarning");
      await tick();
      const r = row(id);
      if (!r || r.lastActiveAt !== observed || !isDueForWarning(r, now) || !isClaimable(r, now)) return false;
      r.warnClaimAt = now;
      return true;
    },
    async recordWarned(id, observed, claimAt) {
      await tick();
      const r = row(id);
      if (!r || r.warnClaimAt !== claimAt || r.lastActiveAt !== observed) return false;
      Object.assign(r, { warnedAt: claimAt, warnedActiveAt: observed, warnClaimAt: null });
      return true;
    },
  };
  /** What touchAccountActivity's SQL does. */
  const touch = (id: string, now: number) => {
    const r = row(id);
    if (!r || !user(id)) return;
    Object.assign(r, { lastActiveAt: Math.max(r.lastActiveAt, now), warnClaimAt: null, warnedAt: null, warnedActiveAt: null });
  };
  return { store, deleted, touch, row, calls };
}

function her(overrides: Partial<RetentionUser> = {}): RetentionUser {
  return { id: "u1", email: "ana@example.com", emailVerified: true, oauthLinked: false, hasPassword: false, role: "user", deleting: false, ...overrides };
}
function activity(overrides: Partial<ActivityRow> = {}): ActivityRow {
  return { userId: "u1", lastActiveAt: T0, warnClaimAt: null, warnedAt: null, warnedActiveAt: null, ...overrides };
}

function deps(overrides: Partial<RetentionDeps> = {}) {
  const sent: { to: string; date: string }[] = [];
  const value: RetentionDeps = {
    enabled: async () => true,
    sendWarning: async (to, date) => { await new Promise((r) => setTimeout(r, 2)); sent.push({ to, date }); },
    canSend: () => true,
    appUrl: () => "https://app.example.test",
    ...overrides,
  };
  return { deps: value, sent };
}

const run = (store: RetentionStore, now: number, d: RetentionDeps) =>
  runRetention(store, now, performance.now() + 60_000, d);

beforeEach(() => {
  account.deleteAccountData.mockClear();
  account.deletePhotoBlobs.mockClear();
});

describe("the period", () => {
  it("is 24 months with the warning 30 days before (23 months)", () => {
    expect(RETENTION_DAYS).toBe(730);
    expect(WARNING_LEAD_DAYS).toBe(30);
    expect(WARN_AFTER_DAYS).toBe(700);
  });
});

describe("retention, table-driven with a fake clock", () => {
  it("just under 23 months: no e-mail, nothing deleted", async () => {
    const w = world([her()], [activity()]);
    const { deps: d, sent } = deps();
    expect(await run(w.store, at(WARN_AFTER_DAYS) - 1, d)).toBe(0);
    expect(sent).toEqual([]);
    expect(w.row("u1")!.warnedAt).toBeNull();
  });

  it("at 23 months: one e-mail naming the deletion date, recorded, nothing deleted", async () => {
    const w = world([her()], [activity()]);
    const { deps: d, sent } = deps();
    expect(await run(w.store, at(WARN_AFTER_DAYS), d)).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe("ana@example.com");
    // 30 days from the warning, in Asunción's calendar.
    expect(sent[0]!.date).toBe("30 de diciembre de 2028");
    expect(w.row("u1")).toMatchObject({ warnedAt: at(WARN_AFTER_DAYS), warnedActiveAt: T0, warnClaimAt: null });
    expect(w.deleted).toEqual([]);
    // The same run again the next day sends nothing more.
    await run(w.store, at(WARN_AFTER_DAYS + 1), d);
    expect(sent).toHaveLength(1);
  });

  it("activity after the e-mail cancels it: not deleted at 24 months or later", async () => {
    const w = world([her()], [activity()]);
    const { deps: d, sent } = deps();
    await run(w.store, at(WARN_AFTER_DAYS), d);
    w.touch("u1", at(WARN_AFTER_DAYS + 5));
    for (const day of [RETENTION_DAYS, RETENTION_DAYS + 1, RETENTION_DAYS + 60]) {
      await run(w.store, at(day), d);
    }
    expect(w.deleted).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(w.row("u1")).toMatchObject({ warnedAt: null, lastActiveAt: at(WARN_AFTER_DAYS + 5) });
  });

  it("24 months with no activity since the e-mail: deleted, once", async () => {
    const w = world([her()], [activity()]);
    const { deps: d } = deps();
    await run(w.store, at(WARN_AFTER_DAYS), d);
    // The e-mail's date (warning + 30 days) is itself still safe: she can
    // come back that day. Deletion is the day after.
    expect(await run(w.store, at(RETENTION_DAYS), d)).toBe(0);
    expect(await run(w.store, at(DUE) - 1, d)).toBe(0);
    expect(w.deleted).toEqual([]);
    expect(await run(w.store, at(DUE), d)).toBe(1);
    expect(w.deleted).toEqual(["u1"]);
    await run(w.store, at(DUE + 1), d);
    expect(w.deleted).toEqual(["u1"]);
  });

  it("never deletes without a recorded warning, however old the account", async () => {
    const w = world([her()], [activity()]);
    const { deps: d } = deps({ canSend: () => false });
    for (const day of [WARN_AFTER_DAYS, RETENTION_DAYS, RETENTION_DAYS * 2]) await run(w.store, at(day), d);
    expect(w.deleted).toEqual([]);
    expect(w.calls).not.toContain("claimWarning");
  });

  it.each([
    ["no e-mail address", her({ email: "" })],
    ["a malformed address", her({ email: "ana" })],
    ["an unverified address", her({ emailVerified: false, oauthLinked: false })],
    ["an administrator", her({ role: "admin" })],
  ])("%s: never e-mailed, never deleted", async (_label, user) => {
    const w = world([user], [activity()]);
    const { deps: d, sent } = deps();
    for (const day of [WARN_AFTER_DAYS, RETENTION_DAYS, RETENTION_DAYS + 30, RETENTION_DAYS * 2]) {
      await run(w.store, at(day), d);
    }
    expect(sent).toEqual([]);
    expect(w.deleted).toEqual([]);
  });

  it("review fix: a password account with an unconfirmed address is not vouched for by a later OAuth link", async () => {
    // A mistyped signup address plus "Continuar con Google" while signed in:
    // the warning would go to the typo. Never warned, never deleted.
    const w = world([her({ emailVerified: false, oauthLinked: true, hasPassword: true })], [activity()]);
    const { deps: d, sent } = deps();
    for (const day of [WARN_AFTER_DAYS, DUE, DUE + 60]) await run(w.store, at(day), d);
    expect(sent).toEqual([]);
    expect(w.deleted).toEqual([]);
  });

  it("opposite failure: an account an OAuth provider created (no password) is warned and then deleted", async () => {
    const w = world([her({ emailVerified: false, oauthLinked: true })], [activity()]);
    const { deps: d, sent } = deps();
    await run(w.store, at(WARN_AFTER_DAYS), d);
    await run(w.store, at(DUE), d);
    expect(sent).toHaveLength(1);
    expect(w.deleted).toEqual(["u1"]);
  });

  it("a failed send is never recorded and never leads to a deletion; it is retried a day later", async () => {
    const w = world([her()], [activity()]);
    const failing = deps({ sendWarning: async () => { throw new Error("provider down"); } });
    await expect(run(w.store, at(WARN_AFTER_DAYS), failing.deps)).rejects.toThrow("retention");
    expect(w.row("u1")!.warnedAt).toBeNull();
    // The claim holds for a day: no retry storm.
    await expect(run(w.store, at(WARN_AFTER_DAYS) + DAY / 2, failing.deps)).resolves.toBe(0);
    for (const day of [RETENTION_DAYS, RETENTION_DAYS + 100]) {
      await run(w.store, at(day), failing.deps).catch(() => 0);
    }
    expect(w.deleted).toEqual([]);
    // When the provider works again she is warned, and the 30 days start then.
    const working = deps();
    await run(w.store, at(RETENTION_DAYS + 102), working.deps);
    expect(working.sent).toHaveLength(1);
    await run(w.store, at(RETENTION_DAYS + 102 + WARNING_LEAD_DAYS) - 1, working.deps);
    expect(w.deleted).toEqual([]);
  });

  it("flag off: no query, nothing e-mailed, nothing deleted, at any age", async () => {
    const w = world([her()], [activity({ warnedAt: at(WARN_AFTER_DAYS), warnedActiveAt: T0 })]);
    const { deps: d, sent } = deps({ enabled: async () => false });
    for (const day of [WARN_AFTER_DAYS, RETENTION_DAYS, RETENTION_DAYS + 60]) {
      expect(await run(w.store, at(day), d)).toBe(0);
    }
    expect(w.calls).toEqual([]);
    expect(sent).toEqual([]);
    expect(w.deleted).toEqual([]);
  });

  it("a flag read that fails counts as off", async () => {
    const w = world([her()], [activity()]);
    const { deps: d, sent } = deps({ enabled: async () => { throw new Error("db"); } });
    expect(await run(w.store, at(RETENTION_DAYS), d)).toBe(0);
    expect(w.calls).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("two overlapping maintenance runs: one e-mail, then one deletion", async () => {
    const w = world([her()], [activity()]);
    const { deps: d, sent } = deps();
    await Promise.all([run(w.store, at(WARN_AFTER_DAYS), d), run(w.store, at(WARN_AFTER_DAYS), d)]);
    expect(sent).toHaveLength(1);
    await Promise.all([run(w.store, at(WARN_AFTER_DAYS) + 5, d), run(w.store, at(WARN_AFTER_DAYS) + 7, d)]);
    expect(sent).toHaveLength(1);
    const counts = await Promise.all([run(w.store, at(DUE), d), run(w.store, at(DUE), d)]);
    expect(counts.sort()).toEqual([0, 1]);
    expect(w.deleted).toEqual(["u1"]);
  });

  it("activity while the e-mail is being sent: the warning is not recorded, so no deletion", async () => {
    const w = world([her()], [activity()]);
    const { deps: d } = deps({
      sendWarning: async () => { w.touch("u1", at(WARN_AFTER_DAYS) + 1_000); },
    });
    expect(await run(w.store, at(WARN_AFTER_DAYS), d)).toBe(0);
    expect(w.row("u1")!.warnedAt).toBeNull();
    await run(w.store, at(RETENTION_DAYS + 10), deps().deps);
    expect(w.deleted).toEqual([]);
  });

  it("a warning left unacted for more than 90 days (flag off meanwhile) is renewed, not acted on", async () => {
    const w = world([her()], [activity()]);
    const { deps: d, sent } = deps();
    await run(w.store, at(WARN_AFTER_DAYS), d);
    // Flag off for four months, then on again.
    const late = at(WARN_AFTER_DAYS + STALE_WARNING_DAYS + 30);
    await run(w.store, late, d);
    expect(w.deleted).toEqual([]);
    expect(sent).toHaveLength(2);
    await run(w.store, late + (WARNING_LEAD_DAYS + DELETE_GRACE_DAYS) * DAY, d);
    expect(w.deleted).toEqual(["u1"]);
  });

  it("touches only her: a bystander active yesterday is never a candidate", async () => {
    const bystander = her({ id: "u2", email: "b@example.com" });
    const w = world([her(), bystander], [activity(), activity({ userId: "u2", lastActiveAt: at(RETENTION_DAYS - 1) })]);
    const { deps: d, sent } = deps();
    await run(w.store, at(WARN_AFTER_DAYS), d);
    await run(w.store, at(DUE), d);
    expect(sent.map((s) => s.to)).toEqual(["ana@example.com"]);
    expect(w.deleted).toEqual(["u1"]);
  });
});

describe("the real store deletes through the existing path", () => {
  function fakeTx(found: boolean) {
    const tx = {
      select: () => ({ from: () => ({ innerJoin: () => ({ where: () => ({ for: async () => (found ? [{ userId: "u1" }] : []) }) }) }) }),
    };
    return { transaction: async (work: (t: unknown) => Promise<number>) => work(tx) } as unknown as Database;
  }

  it("rechecks under the lock and calls deleteAccountData, keeping storage outside the lock", async () => {
    const store = drizzleRetentionStore(fakeTx(true), performance.now() + 60_000);
    expect(await store.deleteIfStillDue("u1", at(RETENTION_DAYS))).toBe(1);
    expect(account.deleteAccountData).toHaveBeenCalledOnce();
    const [executor, userId] = account.deleteAccountData.mock.calls[0] as unknown as [{ deletePhotoBlobs: () => Promise<number>; marker: string }, string];
    expect(userId).toBe("u1");
    expect(executor.marker).toBe("executor");
    expect(await executor.deletePhotoBlobs()).toBe(0);
    expect(account.deletePhotoBlobs).toHaveBeenCalledWith("u1");
  });

  it("deletes nothing when the recheck no longer matches (she came back)", async () => {
    const store = drizzleRetentionStore(fakeTx(false), performance.now() + 60_000);
    expect(await store.deleteIfStillDue("u1", at(RETENTION_DAYS))).toBe(0);
    expect(account.deleteAccountData).not.toHaveBeenCalled();
  });
});

describe("touchAccountActivity", () => {
  beforeEach(() => resetActivityThrottleForTests());

  it("stamps once, then is throttled for an hour", async () => {
    const execute = vi.fn(async () => [{ affectedRows: 1 }]);
    const database = { execute } as unknown as Database;
    expect(await touchAccountActivity(database, "u1", 1_000)).toBe(true);
    expect(await touchAccountActivity(database, "u1", 1_000 + 30 * 60_000)).toBe(true);
    expect(execute).toHaveBeenCalledOnce();
    await touchAccountActivity(database, "u1", 1_000 + 61 * 60_000);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("writes for a live user only and clears a pending warning", async () => {
    const execute = vi.fn(async () => [{ affectedRows: 1 }]);
    await touchAccountActivity({ execute } as unknown as Database, "u1", 5);
    const { MySqlDialect } = await import("drizzle-orm/mysql-core");
    const query = new MySqlDialect().sqlToQuery((execute.mock.calls[0] as unknown as [never])[0]);
    expect(query.sql).toMatch(/deletedAt`? is null/);
    expect(query.sql).toMatch(/warnedAt`? = null/);
    expect(query.sql).toMatch(/warnClaimAt`? = null/);
    expect(query.params).toContain("u1");
  });

  it("never throws: missing table or a stuck database returns false and is not throttled", async () => {
    const missing = { execute: async () => { throw Object.assign(new Error("x"), { errno: 1146 }); } } as unknown as Database;
    expect(await touchAccountActivity(missing, "u1", 1)).toBe(false);
    const execute = vi.fn(async () => [{}]);
    expect(await touchAccountActivity({ execute } as unknown as Database, "u1", 2)).toBe(true);
    expect(execute).toHaveBeenCalledOnce();
  });
});
