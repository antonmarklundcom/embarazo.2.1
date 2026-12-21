import { beforeAll, describe, expect, it } from "vitest";
import { mysqlEnabled, sql } from "./setup";

// Plan item 1.8 on a disposable database. NOT RUN by the worker (no database
// in the cloud session); the manager runs `npm run test:mysql` on a throwaway.

describe.skipIf(!mysqlEnabled)("error counts and heartbeats on a disposable database", () => {
  let stats: typeof import("@/lib/server/errorStats");
  let db: typeof import("@/lib/server/db");

  beforeAll(async () => {
    stats = await import("@/lib/server/errorStats");
    db = await import("@/lib/server/db");
  });

  async function rows() {
    const connection = await sql();
    try {
      const [result] = await connection.query("SELECT * FROM errorStats ORDER BY day, routeGroup");
      return result as { day: string; routeGroup: string; kind: string; version: string; count: number }[];
    } finally { await connection.end(); }
  }

  it("counts concurrent reports into one row, and other versions into 'other'", async () => {
    const now = new Date("2026-12-20T10:00:00Z");
    const report = { group: "hoy", kind: "render", version: "abc1234" } as const;
    await Promise.all(Array.from({ length: 20 }, () => stats.recordError(db.db(), report, "abc1234", now)));
    await stats.recordError(db.db(), { ...report, version: "1234567" }, "abc1234", now);
    const result = await rows();
    expect(result.map((row) => [row.version, Number(row.count)])).toEqual(
      expect.arrayContaining([["abc1234", 20], ["other", 1]]),
    );
    expect(Object.keys(result[0]!).sort()).toEqual(["count", "day", "kind", "routeGroup", "version"]);
  });

  it("prunes only days older than the keep window", async () => {
    const now = new Date("2026-12-20T10:00:00Z");
    const old = new Date(now.getTime() - 40 * 86_400_000);
    const recent = new Date(now.getTime() - 13 * 86_400_000);
    const report = { group: "semana", kind: "chunk", version: "unknown" } as const;
    await stats.recordError(db.db(), report, "abc1234", old);
    await stats.recordError(db.db(), report, "abc1234", recent);
    expect(await stats.pruneErrorStats(db.db(), now.getTime())).toBe(1);
    expect((await rows()).map((row) => row.day)).toEqual([recent.toISOString().slice(0, 10)]);
    expect(await stats.errorRows(db.db(), 14, now)).toHaveLength(1);
  });

  it("keeps the latest heartbeat even when an older run writes last", async () => {
    await stats.recordHeartbeat(db.db(), "maintenance", 2_000);
    await stats.recordHeartbeat(db.db(), "maintenance", 1_000);
    expect(await stats.heartbeats(db.db())).toEqual({ "push-dispatch": null, maintenance: 2_000 });
  });
});
