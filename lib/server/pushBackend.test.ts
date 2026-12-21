import { describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/mysql2";
import type { Connection } from "mysql2/promise";
import { schema } from "./schema";
import { drizzlePushBackend, LEASE_MS, type DueReminder } from "./pushBackend";
import { withAccountWrite } from "./accountWrite";

// Real Drizzle SQL and transaction code, fake driver. No database/credentials.
// Physical MySQL lock acceptance is in the opt-in test/mysql/push.test.ts.
function fixture(options: { missing?: boolean; failInsert?: boolean; owner?: string; guardedOwners?: readonly string[] } = {}) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const client = {
    async query(query: { sql: string }, params: unknown[] = []) {
      const sql = query.sql;
      calls.push({ sql, params });
      if (sql.startsWith("select") && sql.includes("`users`")) return [[["authorized-owner", null]], []];
      if (sql.startsWith("select") && sql.includes("`pushSubscriptions`")) return [options.missing ? [] : [sql.startsWith("select `userId`") ? [options.owner ?? null] : ["subscription-id", options.owner ?? null]], []];
      if (sql.startsWith("select") && sql.includes("`pushReminders`")) return [[[100, 50], [200, null]], []];
      if (options.failInsert && sql.startsWith("insert")) throw new Error("synthetic insert failure");
      return [{ affectedRows: 1 }, []];
    },
  };
  const database = drizzle(client as unknown as Connection, { schema, mode: "default" });
  return { backend: drizzlePushBackend(database, options.guardedOwners), database, calls };
}

describe("atomic schedule replacement SQL", () => {
  it("refuses a disappeared refresh endpoint under lock without reserving it", async () => {
    const { backend, calls } = fixture({ missing: true });
    await expect(backend.upsertSubscription({
      endpoint: "fixture", p256dh: "synthetic", auth: "synthetic", categories: [], userId: null, refreshOnly: true,
    })).rejects.toThrow();
    expect(calls.map(call => call.sql.split(" ")[0])).toEqual(["begin", "select", "rollback"]);
    expect(calls[1]?.sql).toContain("for update");
  });

  it("locks the existing endpoint and reminders inside one transaction, deduplicates and excludes already sent events", async () => {
    const { backend, calls } = fixture();
    await backend.replacePendingReminders("endpoint-fixture", "consejos", [100, 200, 200, 300]);
    expect(calls.map((call) => call.sql.split(" ")[0])).toEqual(["begin", "select", "select", "delete", "insert", "commit"]);
    expect(calls[1]?.sql).toContain("for update");
    expect(calls[2]?.sql).toContain("for update");
    expect(calls[1]?.params).toEqual(["endpoint-fixture"]);
    expect(calls[3]?.sql).toContain("`pushReminders`.`sentAt` is null");
    const inserted = calls[4]!.params.filter((param) => typeof param === "number");
    expect(inserted).toEqual([200, 300]);
  });

  it("rolls back a failed replacement instead of committing an empty schedule", async () => {
    const { backend, calls } = fixture({ failInsert: true });
    await expect(backend.replacePendingReminders("endpoint-fixture", "consejos", [300])).rejects.toThrow();
    expect(calls.at(-1)?.sql).toBe("rollback");
    expect(calls.some((call) => call.sql === "commit")).toBe(false);
  });

  it("does not resurrect an endpoint removed while the request was waiting", async () => {
    const { backend, calls } = fixture({ missing: true });
    await backend.replacePendingReminders("endpoint-fixture", "consejos", [300]);
    expect(calls.map((call) => call.sql.split(" ")[0])).toEqual(["begin", "select", "commit"]);
  });

  it("refuses a subscription whose owner changed after account locks were acquired", async () => {
    const { backend, calls } = fixture({ owner: "other-owner", guardedOwners: ["authorized-owner"] });
    await expect(backend.replacePendingReminders("endpoint-fixture", "consejos", [300])).rejects.toMatchObject({ name: "AccountWriteDenied" });
    expect(calls.at(-1)?.sql).toBe("rollback");
    expect(calls.some((call) => call.sql.startsWith("delete"))).toBe(false);
  });

  it("refuses to rebind another non-null owner even when both accounts are live", async () => {
    const { backend, calls } = fixture({ owner: "old-owner", guardedOwners: ["old-owner", "new-owner"] });
    await expect(backend.upsertSubscription({ endpoint: "endpoint-fixture", categories: [], p256dh: "synthetic", auth: "synthetic", userId: "new-owner" })).rejects.toMatchObject({ name: "AccountWriteDenied" });
    const inserts = calls.filter((call) => call.sql.startsWith("insert"));
    expect(inserts).toHaveLength(1);
    // Only a no-op unique-key reservation may precede the owner refusal.
    expect(inserts[0]!.sql.split("on duplicate key update")[1]).toBe(" `endpoint` = ?");
    expect(calls.at(-1)?.sql).toBe("rollback");
  });

  it("claims a missing unique endpoint before selecting it for update", async () => {
    const { backend, calls } = fixture({ missing: true });
    await backend.upsertSubscription({ endpoint: "endpoint-fixture", categories: [], p256dh: "synthetic", auth: "synthetic", userId: null });
    expect(calls.map((call) => call.sql.split(" ")[0])).toEqual(["begin", "insert", "select", "insert", "commit"]);
    expect(calls[1]!.sql.split("on duplicate key update")[1]).toBe(" `endpoint` = ?");
    expect(calls[2]!.sql).toContain("for update");
  });

  it("keeps anonymous coalescing while requiring a held lock for an existing owner", async () => {
    const allowed = fixture({ owner: "old-owner", guardedOwners: ["old-owner"] });
    await allowed.backend.upsertSubscription({ endpoint: "endpoint-fixture", categories: [], p256dh: "synthetic", auth: "synthetic", userId: null });
    expect(allowed.calls.some((call) => call.sql.includes("coalesce("))).toBe(true);
    const denied = fixture({ owner: "old-owner", guardedOwners: [] });
    await expect(denied.backend.upsertSubscription({ endpoint: "endpoint-fixture", categories: [], p256dh: "synthetic", auth: "synthetic", userId: null })).rejects.toMatchObject({ name: "AccountWriteDenied" });
  });

  it("uses savepoints within the account erasure barrier rather than committing its locks early", async () => {
    const { database, calls } = fixture({ owner: "authorized-owner" });
    await withAccountWrite(database, "authorized-owner", async (transaction) => {
      const guarded = drizzlePushBackend(transaction, ["authorized-owner"]);
      await guarded.upsertSubscription({ endpoint: "endpoint-fixture", categories: ["consejos"], p256dh: "synthetic", auth: "synthetic", userId: "authorized-owner" });
      await guarded.replacePendingReminders("endpoint-fixture", "consejos", [300]);
    });
    expect(calls.filter((call) => call.sql === "begin")).toHaveLength(1);
    expect(calls.filter((call) => call.sql === "commit")).toHaveLength(1);
    expect(calls.filter((call) => call.sql === "savepoint sp1")).toHaveLength(2);
    expect(calls.filter((call) => call.sql === "release savepoint sp1")).toHaveLength(2);
    expect(calls[1]?.sql).toContain("`users`");
    expect(calls[1]?.sql).toContain("for update");
    expect(calls.at(-1)?.sql).toBe("commit");
  });

  it("rolls the whole guarded request back when nested scheduling fails", async () => {
    const { database, calls } = fixture({ owner: "authorized-owner", failInsert: true });
    await expect(withAccountWrite(database, "authorized-owner", (transaction) =>
      drizzlePushBackend(transaction, ["authorized-owner"]).replacePendingReminders("endpoint-fixture", "consejos", [300]),
    )).rejects.toMatchObject({ cause: { message: "synthetic insert failure" } });
    expect(calls.some((call) => call.sql === "rollback to savepoint sp1")).toBe(true);
    expect(calls.at(-1)?.sql).toBe("rollback");
    expect(calls.some((call) => call.sql === "commit")).toBe(false);
  });
});

type RotationRow = { id: string; endpoint: string; category: string; fireAt: number; sentAt: number | null };
function rotationFixture(oldSentAt: number | null, newSentAt: number | null, destinationRow = true, oldExists = true, destinationExists = true) {
  const rows = new Map<string, RotationRow>([
    ["old-id", { id: "old-id", endpoint: "old", category: "consejos", fireAt: 100, sentAt: oldSentAt }],
    ["new-id", { id: "new-id", endpoint: "new", category: "consejos", fireAt: 100, sentAt: newSentAt }],
  ]);
  if (!destinationRow) rows.delete("new-id");
  const endpoints = new Set(["old", "new"]);
  if (!oldExists) endpoints.delete("old");
  if (!destinationExists) endpoints.delete("new");
  const calls: { sql: string; params: unknown[] }[] = [];
  const client = {
    async query(query: { sql: string }, params: unknown[] = []) {
      const sql = query.sql;
      calls.push({ sql, params });
      if (/^(begin|commit|rollback|savepoint|release savepoint)/.test(sql)) return [{ affectedRows: 0 }, []];
      if (sql.startsWith("select") && sql.includes("`pushSubscriptions`")) {
        const exists = endpoints.has(String(params[0]));
        // 0.13: claim also reads the owner (anonymous here, so no pause read).
        if (sql.startsWith("select `categories`, `userId`")) return [exists ? [[["consejos"], null]] : [], []];
        if (sql.startsWith("select `categories`")) return [exists ? [[["consejos"]]] : [], []];
        if (sql.startsWith("select `userId`, `categories`")) return [exists ? [[null, '["consejos"]']] : [], []];
        if (sql.startsWith("select `userId`")) return [exists ? [[null]] : [], []];
        return [exists ? [[`subscription-${params[0]}`]] : [], []];
      }
      if (sql.startsWith("insert into `pushSubscriptions`")) return [{ affectedRows: 1 }, []];
      if (sql.startsWith("select") && sql.includes("`pushReminders`")) {
        return [[...rows.values()].filter((row) => row.endpoint === params[0])
          .map((row) => [row.id, row.category, row.fireAt, row.sentAt]), []];
      }
      if (sql.startsWith("delete from `pushReminders`")) {
        const ids = sql.includes("`id` in") ? params : [...rows.values()].filter((row) => row.endpoint === params[0]).map((row) => row.id);
        let affectedRows = 0;
        for (const id of ids) if (rows.delete(String(id))) affectedRows++;
        return [{ affectedRows }, []];
      }
      if (sql.startsWith("delete from `pushSubscriptions`")) {
        endpoints.delete(String(params[0])); return [{ affectedRows: 1 }, []];
      }
      if (sql.startsWith("update `pushReminders` set `endpoint`")) {
        for (const row of rows.values()) if (row.endpoint === params[1]) row.endpoint = String(params[0]);
        return [{ affectedRows: 1 }, []];
      }
      if (sql.startsWith("update `pushReminders` set `sentAt`")) {
        const claim = sql.includes("is null");
        const row = rows.get(String(params[1]));
        const eligible = row && (claim
          ? row.sentAt === null && row.endpoint === params[2]
          : row.sentAt === params.at(-1) && row.sentAt !== null && row.sentAt < 0);
        if (eligible) row.sentAt = params[0] === null ? null : Number(params[0]);
        return [{ affectedRows: eligible ? 1 : 0 }, []];
      }
      throw new Error(`Unexpected synthetic SQL: ${sql}`);
    },
  };
  const database = drizzle(client as unknown as Connection, { schema, mode: "default" });
  return { backend: drizzlePushBackend(database), rows, calls };
}

describe("rotation preserves delivery claims in real backend SQL", () => {
  it("rolls back the provisional destination when the old endpoint is unknown", async () => {
    const { backend, calls } = rotationFixture(null, null, false, false, false);
    expect(await backend.rotateSubscription("old", { endpoint: "new", p256dh: "synthetic", auth: "synthetic" })).toBe("unknown");
    expect(calls[1]!.sql).toContain("insert into `pushSubscriptions`");
    expect(calls[1]!.sql.split("on duplicate key update")[1]).toBe(" `endpoint` = ?");
    expect(calls.at(-1)!.sql).toBe("rollback");
    expect(calls.some((call) => call.sql === "commit")).toBe(false);
  });

  it("migrates the old claimed ID/stamp and discards a pending destination duplicate", async () => {
    const { backend, rows, calls } = rotationFixture(-60050, null);
    expect(await backend.rotateSubscription("old", { endpoint: "new", p256dh: "synthetic", auth: "synthetic" })).toBe("rotated");
    expect([...rows.values()]).toEqual([{ id: "old-id", endpoint: "new", category: "consejos", fireAt: 100, sentAt: -60050 }]);
    const reminderReads = calls.filter((call) => call.sql.startsWith("select") && call.sql.includes("`pushReminders`"));
    expect(reminderReads).toHaveLength(2);
    expect(reminderReads.every((call) => call.sql.includes("for update") && !call.sql.includes("is null"))).toBe(true);
  });

  it("a delayed failure releases the preserved claim for retry at the new endpoint", async () => {
    const { backend, rows } = rotationFixture(-60050, null);
    await backend.rotateSubscription("old", { endpoint: "new", p256dh: "synthetic", auth: "synthetic" });
    await backend.release("old-id", -60050);
    expect([...rows.values()]).toEqual([{ id: "old-id", endpoint: "new", category: "consejos", fireAt: 100, sentAt: -51 }]);
  });

  it("refuses an old-endpoint claim after rotation but accepts the same ID at the new endpoint", async () => {
    const { backend, rows, calls } = rotationFixture(null, null, false);
    await backend.rotateSubscription("old", { endpoint: "new", p256dh: "synthetic", auth: "synthetic" });
    const old: DueReminder = { id: "old-id", endpoint: "old", fireAt: 100, category: "consejos", totalDue: 1, sentAt: null };
    expect(await backend.claim(old, 100)).toBeNull();
    expect(rows.get("old-id")?.sentAt).toBeNull();
    expect(await backend.claim({ ...old, endpoint: "new" }, 101)).toEqual({
      lease: -(101 + LEASE_MS), categories: ["consejos"], paused: false,
    });
    expect(rows.get("old-id")).toMatchObject({ endpoint: "new", sentAt: -(101 + LEASE_MS) });
    const claims = calls.filter((call) => call.sql.startsWith("update") && call.sql.includes("is null"));
    expect(claims.every((call) => call.sql.includes("`pushReminders`.`endpoint` = ?"))).toBe(true);
  });
  it.each([[50, -60060, 50], [-60050, 60, 60], [-60050, -60, -60050]])(
    "keeps the finished event or latest lease when rotating %i onto %i", async (old, next, expected) => {
      const { backend, rows } = rotationFixture(old!, next!);
      await backend.rotateSubscription("old", { endpoint: "new", p256dh: "synthetic", auth: "synthetic" });
      expect([...rows.values()].map((r) => r.sentAt)).toEqual([expected]);
    },
  );

  it.each([null, -500])("restores the previous stamp %s only under the matching lease", async (previous) => {
    const { backend, rows } = rotationFixture(-120001, null, false);
    await backend.release("old-id", -60001, previous);
    expect(rows.get("old-id")?.sentAt).toBe(-120001);
    await backend.release("old-id", -120001, previous);
    expect(rows.get("old-id")?.sentAt).toBe(previous);
  });

  it("binds the exact negative lease on release and completion", async () => {
    const { backend, rows, calls } = rotationFixture(-120001, null, false);
    await backend.release("old-id", -60001);
    await backend.markSent("old-id", -60001, 100);
    expect(rows.get("old-id")?.sentAt).toBe(-120001);
    expect(calls.every((call) => call.sql.includes("`pushReminders`.`sentAt` = ?") &&
      call.params.at(-1) === -60001)).toBe(true);
    await backend.markSent("old-id", -120001, 101);
    expect(rows.get("old-id")?.sentAt).toBe(101);
  });

  it("a claimed destination suppresses an equal pending source without changing its stamp", async () => {
    const { backend, rows } = rotationFixture(null, -60060);
    await backend.rotateSubscription("old", { endpoint: "new", p256dh: "synthetic", auth: "synthetic" });
    expect([...rows.values()]).toEqual([{ id: "new-id", endpoint: "new", category: "consejos", fireAt: 100, sentAt: -60060 }]);
  });
});
