import { describe, expect, it, vi } from "vitest";

import type { Database } from "./db";
import { errorStats, jobHeartbeats } from "./schema";
import {
  ERROR_STATS_KEEP_DAYS,
  errorRows,
  heartbeats,
  pruneErrorStats,
  recordError,
  recordHeartbeat,
  summariseErrors,
} from "./errorStats";

const MISSING = Object.assign(new Error("no table"), { cause: { code: "ER_NO_SUCH_TABLE", errno: 1146 } });
const NOW = new Date("2026-12-20T12:00:00Z");

function inserting() {
  const values = vi.fn();
  const database = {
    insert: vi.fn((table: unknown) => ({
      values: (row: unknown) => {
        values(table, row);
        return { onDuplicateKeyUpdate: async () => undefined };
      },
    })),
  };
  return { database: database as unknown as Database, values };
}

describe("recordError", () => {
  it("writes the day, the three closed words and the server's own version", async () => {
    const { database, values } = inserting();
    await recordError(database, { group: "semana", kind: "chunk", version: "abc1234" }, "abc1234", NOW);
    expect(values).toHaveBeenCalledWith(errorStats, {
      day: "2026-12-20", routeGroup: "semana", kind: "chunk", version: "abc1234", count: 1,
    });
  });

  it("writes any other version as 'other', so the column holds nothing the caller chose", async () => {
    const { database, values } = inserting();
    await recordError(database, { group: "hoy", kind: "render", version: "1234567" }, "abc1234", NOW);
    expect(values.mock.calls[0]![1]).toMatchObject({ version: "other" });
  });
});

describe("before the migration", () => {
  const failing = {
    select: () => ({ from: () => ({ where: async () => { throw MISSING; } }) }),
    delete: () => ({ where: async () => { throw MISSING; } }),
    insert: () => ({ values: () => ({ onDuplicateKeyUpdate: async () => { throw MISSING; } }) }),
  } as unknown as Database;

  it("reads null (the page says the migration is missing) and prunes nothing", async () => {
    expect(await errorRows(failing, 14, NOW)).toBeNull();
    expect(await heartbeats(failing)).toBeNull();
    expect(await pruneErrorStats(failing, NOW.getTime())).toBe(0);
    expect(await recordHeartbeat(failing, "maintenance", NOW.getTime())).toBe(false);
  });

  it("still surfaces an error that is not a missing table", async () => {
    const down = { delete: () => ({ where: async () => { throw new Error("ECONNREFUSED"); } }) } as unknown as Database;
    await expect(pruneErrorStats(down, NOW.getTime())).rejects.toThrow("ECONNREFUSED");
  });
});

describe("pruneErrorStats", () => {
  it("deletes only days older than the keep window and returns the count", async () => {
    const where = vi.fn(async () => [{ affectedRows: 3 }]);
    const database = { delete: vi.fn(() => ({ where })) } as unknown as Database;
    expect(await pruneErrorStats(database, NOW.getTime())).toBe(3);
    const { MySqlDialect } = await import("drizzle-orm/mysql-core");
    const clause = where.mock.calls[0]![0 as never];
    const { sql, params } = new MySqlDialect().sqlToQuery(clause as never);
    expect(sql).toContain("<");
    expect(params).toEqual([new Date(NOW.getTime() - ERROR_STATS_KEEP_DAYS * 86_400_000).toISOString().slice(0, 10)]);
    expect(ERROR_STATS_KEEP_DAYS).toBeGreaterThanOrEqual(14);
  });
});

describe("recordHeartbeat", () => {
  it("upserts the job's time and reports success", async () => {
    const { database, values } = inserting();
    expect(await recordHeartbeat(database, "push-dispatch", 42)).toBe(true);
    expect(values).toHaveBeenCalledWith(jobHeartbeats, { job: "push-dispatch", lastRunAt: 42 });
  });

  it("gives up after its timeout instead of holding the cron's response", async () => {
    const stuck = { insert: () => ({ values: () => ({ onDuplicateKeyUpdate: () => new Promise(() => {}) }) }) } as unknown as Database;
    expect(await recordHeartbeat(stuck, "maintenance", 1, 20)).toBe(false);
  });
});

describe("heartbeats", () => {
  it("returns every known job, null when it never ran", async () => {
    const database = {
      select: () => ({ from: () => ({ where: async () => [{ job: "maintenance", lastRunAt: "1700000000000" }] }) }),
    } as unknown as Database;
    expect(await heartbeats(database)).toEqual({ "push-dispatch": null, maintenance: 1_700_000_000_000 });
  });
});

describe("summariseErrors", () => {
  it("totals the window per day (newest first) and per bucket, ignoring older rows", () => {
    const summary = summariseErrors(
      [
        { day: "2026-12-20", routeGroup: "hoy", kind: "render", version: "abc1234", count: 2 },
        { day: "2026-12-19", routeGroup: "hoy", kind: "render", version: "abc1234", count: 1 },
        { day: "2026-12-19", routeGroup: "semana", kind: "chunk", version: "other", count: 5 },
        { day: "2026-11-01", routeGroup: "hoy", kind: "render", version: "abc1234", count: 99 },
      ],
      14,
      NOW,
    );
    expect(summary.total).toBe(8);
    expect(summary.perDay).toHaveLength(14);
    expect(summary.perDay[0]).toEqual({ day: "2026-12-20", count: 2 });
    expect(summary.perDay[1]).toEqual({ day: "2026-12-19", count: 6 });
    expect(summary.perBucket[0]).toEqual({ routeGroup: "semana", kind: "chunk", version: "other", count: 5 });
    expect(summary.perBucket[1]).toMatchObject({ routeGroup: "hoy", count: 3 });
  });
});
