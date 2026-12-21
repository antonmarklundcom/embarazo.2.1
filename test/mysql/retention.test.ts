import { beforeAll, describe, expect, it } from "vitest";
import { mysqlEnabled, sql } from "./setup";

// Plan item 4.5 on a disposable database. NOT RUN by the worker (no database
// in the cloud session); the manager runs `npm run test:mysql` on a throwaway.
// The SQL rules must agree with the plain-function rules the unit tests use.

const DAY = 86_400_000;
const T0 = Date.UTC(2027, 0, 1);
const at = (days: number) => T0 + days * DAY;

describe.skipIf(!mysqlEnabled)("inactive-account retention on a disposable database", () => {
  let activity: typeof import("@/lib/server/accountActivity");
  let db: typeof import("@/lib/server/db");

  beforeAll(async () => {
    activity = await import("@/lib/server/accountActivity");
    db = await import("@/lib/server/db");
  });

  async function seed(id: string, options: { verified?: boolean; oauth?: boolean; password?: boolean; email?: string; admin?: boolean; lastActiveAt?: number } = {}) {
    const connection = await sql();
    try {
      await connection.query(
        "INSERT INTO users (id, email, emailVerified, role, passwordHash) VALUES (?, ?, ?, ?, ?)",
        [id, options.email ?? `${id}@example.test`, options.verified === false ? null : new Date("2025-01-01T00:00:00Z"), options.admin ? "admin" : "user", options.password ? "x" : null],
      );
      if (options.oauth) {
        await connection.query(
          "INSERT INTO accounts (userId, type, provider, providerAccountId) VALUES (?, 'oauth', 'google', ?)",
          [id, `g-${id}`],
        );
      }
      await connection.query("INSERT INTO accountActivity (userId, lastActiveAt) VALUES (?, ?)", [id, options.lastActiveAt ?? T0]);
    } finally { await connection.end(); }
  }
  async function row(id: string) {
    const connection = await sql();
    try {
      const [rows] = await connection.query("SELECT * FROM accountActivity WHERE userId = ?", [id]);
      return (rows as Record<string, unknown>[])[0];
    } finally { await connection.end(); }
  }
  async function userExists(id: string) {
    const connection = await sql();
    try {
      const [rows] = await connection.query("SELECT COUNT(*) AS n FROM users WHERE id = ?", [id]);
      return Number((rows as { n: number }[])[0]!.n) === 1;
    } finally { await connection.end(); }
  }
  function deps(sent: string[], fail = false) {
    return {
      enabled: async () => true,
      sendWarning: async (to: string) => { if (fail) throw new Error("down"); sent.push(to); },
      canSend: () => true,
      appUrl: () => "https://app.example.test",
    };
  }
  const run = (now: number, d: ReturnType<typeof deps>) =>
    activity.runRetention(activity.drizzleRetentionStore(db.db(), performance.now() + 60_000), now, performance.now() + 60_000, d);

  it("the migration backfill gives every user a row (nobody starts out old)", async () => {
    // setup.ts empties tables after migrating, so this re-runs the backfill line.
    const connection = await sql();
    try {
      await connection.query("INSERT INTO users (id, email) VALUES ('b1', 'b1@example.test')");
      await connection.query("INSERT IGNORE INTO `accountActivity` (`userId`, `lastActiveAt`) SELECT `id`, CAST(UNIX_TIMESTAMP(NOW(3)) * 1000 AS UNSIGNED) FROM `users`");
    } finally { await connection.end(); }
    const backfilled = Number((await row("b1"))!.lastActiveAt);
    expect(Math.abs(backfilled - Date.now())).toBeLessThan(120_000);
  });

  it("warns at 23 months, deletes at 24 through deleteAccountData, never before", async () => {
    await seed("u1");
    const sent: string[] = [];
    await run(at(activity.WARN_AFTER_DAYS) - 1, deps(sent));
    expect(sent).toEqual([]);
    await run(at(activity.WARN_AFTER_DAYS), deps(sent));
    expect(sent).toEqual(["u1@example.test"]);
    expect(Number((await row("u1"))!.warnedActiveAt)).toBe(T0);
    await run(at(activity.RETENTION_DAYS), deps(sent));
    expect(await userExists("u1")).toBe(true);
    await run(at(activity.RETENTION_DAYS + activity.DELETE_GRACE_DAYS), deps(sent));
    expect(await userExists("u1")).toBe(false);
    // The existing path removed the activity row too (deletion coverage).
    expect(await row("u1")).toBeUndefined();
  });

  it("a stamp after the warning cancels it; a stamp for a deleted account writes nothing", async () => {
    await seed("u2");
    const sent: string[] = [];
    await run(at(activity.WARN_AFTER_DAYS), deps(sent));
    activity.resetActivityThrottleForTests();
    expect(await activity.touchAccountActivity(db.db(), "u2", at(activity.WARN_AFTER_DAYS + 3))).toBe(true);
    expect((await row("u2"))!.warnedAt).toBeNull();
    await run(at(activity.RETENTION_DAYS + 5), deps(sent));
    expect(await userExists("u2")).toBe(true);
    await activity.touchAccountActivity(db.db(), "ghost", at(1));
    expect(await row("ghost")).toBeUndefined();
  });

  it("never: unverified, malformed address, admin, failed send; OAuth-vouched: yes", async () => {
    await seed("n1", { verified: false });
    await seed("n2", { email: "no-address" });
    await seed("n3", { admin: true });
    await seed("n4");
    await seed("n5", { verified: false, oauth: true, password: true });
    await seed("y1", { verified: false, oauth: true });
    const sent: string[] = [];
    await run(at(activity.WARN_AFTER_DAYS), { ...deps(sent), sendWarning: async (to: string) => { if (to.startsWith("n4")) throw new Error("down"); sent.push(to); } }).catch(() => 0);
    expect(sent).toEqual(["y1@example.test"]);
    await run(at(activity.RETENTION_DAYS + 1), deps([], true)).catch(() => 0);
    for (const id of ["n1", "n2", "n3", "n4", "n5"]) expect(await userExists(id), id).toBe(true);
    expect(await userExists("y1")).toBe(false);
    const dry = await activity.retentionDryRun(db.db(), at(activity.RETENTION_DAYS + 1));
    expect(dry!.neverWithoutAddress).toBe(4);
  });

  it("two overlapping runs: one e-mail, one deletion", async () => {
    await seed("u3");
    const sent: string[] = [];
    await Promise.all([run(at(activity.WARN_AFTER_DAYS), deps(sent)), run(at(activity.WARN_AFTER_DAYS), deps(sent))]);
    expect(sent).toEqual(["u3@example.test"]);
    const due = at(activity.RETENTION_DAYS + activity.DELETE_GRACE_DAYS);
    const counts = await Promise.all([run(due, deps(sent)), run(due, deps(sent))]);
    expect(counts.sort()).toEqual([0, 1]);
  });

  it("the dry run counts what a run would do, and changes nothing", async () => {
    await seed("d1");
    await seed("d2", { lastActiveAt: at(400) });
    const dry = await activity.retentionDryRun(db.db(), at(activity.WARN_AFTER_DAYS));
    expect(dry).toEqual({ wouldWarn: 1, wouldDelete: 0, neverWithoutAddress: 0 });
    expect((await row("d1"))!.warnClaimAt).toBeNull();
  });
});
