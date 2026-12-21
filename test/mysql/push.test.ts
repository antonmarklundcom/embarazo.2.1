import { beforeAll, describe, expect, it } from "vitest";
import { mysqlEnabled, sql } from "./setup";
import type { Database } from "@/lib/server/db";
import { pushReminders, pushSubscriptions, schema } from "@/lib/server/schema";
import { drizzle } from "drizzle-orm/mysql2";
import type { Connection } from "mysql2/promise";
import { eq, type SQL } from "drizzle-orm";

describe.skipIf(!mysqlEnabled)("push schedules on a disposable MySQL database", () => {
  let push: typeof import("@/lib/server/push");
  let db: typeof import("@/lib/server/db");
  let backend: typeof import("@/lib/server/pushBackend");
  beforeAll(async () => {
    push = await import("@/lib/server/push");
    db = await import("@/lib/server/db");
    backend = await import("@/lib/server/pushBackend");
  });
  const real = () => backend.drizzlePushBackend(db.db());
  const endpoint = "https://fcm.googleapis.com/disposable-test-push";

  // Wave 0 item 0.13 — written, NOT RUN by the worker (needs the owner's yes).
  it("0.13: pausedAmong holds a paused owner and a companion whose only pregnancy is hers, not one with her own", async () => {
    const sharing = await import("@/lib/server/sharing");
    const backendModule = await import("@/lib/server/sharingBackend");
    const shared = backendModule.drizzleSharingBackend(db.db());
    const now = Date.now();
    const preg = await sharing.ensurePregnancyForOwner(shared, "pause-owner", now);
    for (const companion of ["pause-companion", "pause-companion-pregnant"]) {
      const invite = await sharing.createInvite(shared, preg, "pause-owner", "partner", now);
      expect((await sharing.acceptInvite(shared, invite.code, companion, now)).ok).toBe(true);
    }
    // A companion who opened Familia owns an empty pregnancy: still held.
    await sharing.ensurePregnancyForOwner(shared, "pause-companion", now);
    // One who tracks her own pregnancy keeps her own notifications.
    const own = await sharing.ensurePregnancyForOwner(shared, "pause-companion-pregnant", now);
    await sharing.publishSnapshot(shared, own, { week: 12, dueDate: null, nextAppointmentAt: null, babyName: null, updatedAt: 1 }, 0);

    // Review: one who tracks her own pregnancy on this phone (synced) but
    // never published a snapshot is not held either.
    const invite = await sharing.createInvite(shared, preg, "pause-owner", "family", now);
    expect((await sharing.acceptInvite(shared, invite.code, "pause-companion-synced", now)).ok).toBe(true);
    const connection = await sql();
    try {
      await connection.query(
        "INSERT INTO syncRecords (userId, store, recordId, updatedAt, serverUpdatedAt, payload) VALUES ('pause-companion-synced', 'pregnancy', 'p1', 1, 1, '{}')",
      );
    } finally { await connection.end(); }

    const ids = ["pause-owner", "pause-companion", "pause-companion-pregnant", "pause-companion-synced", "nobody"];
    expect([...(await backend.pausedAmong(db.db(), ids))]).toEqual([]);
    await sharing.pauseTracking(shared, preg, "66666666-6666-4666-8666-666666666666", 0, now);
    expect([...(await backend.pausedAmong(db.db(), ids))].sort()).toEqual(["pause-companion", "pause-owner"]);
  });

  it("0.13 + PR 188: claim reads the pause under the subscription lock; avisos are never held", async () => {
    const sharing = await import("@/lib/server/sharing");
    const shared = (await import("@/lib/server/sharingBackend")).drizzleSharingBackend(db.db());
    const at = 1_760_000_000_000;
    const preg = await sharing.ensurePregnancyForOwner(shared, "pause-claim-owner", at);
    const store = real();
    await push.saveSubscription(store, { endpoint, p256dh: "synthetic", auth: "synthetic", categories: ["consejos", "avisos"], userId: "pause-claim-owner" });
    await push.scheduleReminders(store, endpoint, "consejos", [at - 2]);
    await push.scheduleReminders(store, endpoint, "avisos", [at - 1]);
    const [tip, notice] = await store.dueReminders(at, 2);
    // Paused after the due read, before the claim: the claim still sees it.
    await sharing.pauseTracking(shared, preg, "77777777-7777-4777-8777-777777777777", 0, at);
    expect(await store.claim(tip!, at)).toMatchObject({ paused: true });
    expect(await store.claim(notice!, at)).toMatchObject({ paused: false });
  });

  it("fix round 1, finding 12 (documents a limit): a companion of one paused and one active pregnancy is not held", async () => {
    const sharing = await import("@/lib/server/sharing");
    const shared = (await import("@/lib/server/sharingBackend")).drizzleSharingBackend(db.db());
    const at = Date.now();
    const paused = await sharing.ensurePregnancyForOwner(shared, "mixed-owner-a", at);
    const active = await sharing.ensurePregnancyForOwner(shared, "mixed-owner-b", at);
    for (const preg of [paused, active]) {
      const owner = preg === paused ? "mixed-owner-a" : "mixed-owner-b";
      const invite = await sharing.createInvite(shared, preg, owner, "family", at);
      expect((await sharing.acceptInvite(shared, invite.code, "mixed-companion", at)).ok).toBe(true);
    }
    await sharing.pauseTracking(shared, paused, "88888888-8888-4888-8888-888888888888", 0, at);
    // Reminders carry no pregnancy id, so the server cannot hold only the paused
    // one's; her phone stops scheduling it on its next sync (accompaniedView).
    expect([...(await backend.pausedAmong(db.db(), ["mixed-companion"]))]).toEqual([]);
  });

  const now = 1_760_000_000_000;
  const input = { endpoint, p256dh: "synthetic", auth: "synthetic", categories: ["consejos"], userId: null };

  it("only refreshes existing endpoints and preserves linked owners", async () => {
    const refresh = { ...input, refreshOnly: true, categories: ["mimos"] };
    await expect(push.saveSubscription(real(), refresh)).rejects.toBeInstanceOf(backend.UnknownPushSubscription);
    expect(await real().subscriptionOf(endpoint)).toBeNull();
    await push.saveSubscription(real(), { ...input, refreshOnly: false });
    await push.saveSubscription(real(), refresh);
    expect(await real().subscriptionOf(endpoint)).toEqual({ userId: null, categories: ["mimos"] });
    await push.saveSubscription(real(), { ...input, userId: "linked" });
    await push.saveSubscription(real(), refresh);
    expect(await real().subscriptionOf(endpoint)).toEqual({ userId: "linked", categories: ["mimos"] });
    await expect(push.saveSubscription(real(), { ...refresh, userId: "other" })).rejects.toThrow();
    await push.deleteSubscription(real(), endpoint);
    await expect(push.saveSubscription(real(), refresh)).rejects.toBeInstanceOf(backend.UnknownPushSubscription);
    expect(await real().subscriptionOf(endpoint)).toBeNull();
  });

  it("serializes claims and recovers a killed run without letting stale results overwrite the retry", async () => {
    const store = real();
    await push.saveSubscription(store, input);
    await push.scheduleReminders(store, endpoint, "consejos", [now - 1, now]);
    const [row] = await store.dueReminders(now, 1);
    expect(row!.totalDue).toBe(2);
    const claims = await Promise.all([store.claim(row!, now), real().claim(row!, now)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const lease = claims.find(Boolean)!.lease;
    await store.pruneSentBefore(now);
    const expiry = now + backend.LEASE_MS;
    expect((await store.dueReminders(expiry - 1, 10)).map((r) => r.fireAt)).toEqual([now]);
    const retry = (await store.dueReminders(expiry, 10)).find((r) => r.id === row!.id)!;
    const next = await store.claim(retry, expiry);
    expect(next).not.toBeNull();
    await store.release(row!.id, lease);
    await store.markSent(row!.id, lease, now);
    await store.expireSubscription(row!, lease);
    const [held] = await db.db().select().from(pushReminders).where(eq(pushReminders.id, row!.id));
    expect(held!.sentAt).toBe(next!.lease);
    await store.markSent(row!.id, next!.lease, expiry);
    expect((await store.dueReminders(expiry + backend.LEASE_MS, 10)).map((r) => r.fireAt)).toEqual([now]);
  });

  it("rechecks opt-ins and endpoint under lock, cancels omitted leases, and prioritizes unattempted rows", async () => {
    const store = real();
    await push.saveSubscription(store, input);
    await push.scheduleReminders(store, endpoint, "consejos", [now - 1, now]);
    const [row, other] = await store.dueReminders(now, 2);
    await push.saveSubscription(store, { ...input, categories: [] });
    const claim = await store.claim(row!, now);
    expect(claim!.categories).toEqual([]);
    await store.release(row!.id, claim!.lease);
    expect((await store.dueReminders(now + 1, 1))[0]!.id).toBe(other!.id);
    const target = endpoint + "-new";
    await push.rotateSubscription(store, endpoint, { ...input, endpoint: target }, now);
    expect(await store.claim(other!, now + 1)).toBeNull();
    const [moved] = await store.dueReminders(now + 1, 1);
    expect(await store.claim(moved!, now + 1)).not.toBeNull();
    await push.scheduleReminders(store, target, "consejos", []);
    expect(await store.dueReminders(now + backend.LEASE_MS + 2, 10)).toEqual([]);
  });

  it("health counts in-flight and expired leases as unsent, and pruning preserves both", async () => {
    const { drizzlePushHealthStore } = await import("@/lib/server/pushHealth");
    const store = real();
    await push.saveSubscription(store, input);
    await push.scheduleReminders(store, endpoint, "consejos", [now - 4_000_000, now - 1, now]);
    const [old, live, legacy] = await store.dueReminders(now, 3);
    await store.claim(old!, now - backend.LEASE_MS);
    await store.claim(live!, now);
    await db.db().update(pushReminders).set({ sentAt: now }).where(eq(pushReminders.id, legacy!.id));
    const health = drizzlePushHealthStore(db.db());
    expect(await health.reminderCounts(now)).toMatchObject([{
      dueUnsent: 2, dueUnsentOverHour: 1, sentLast24h: 1, sentLast7d: 1, lastSentAt: now,
    }]);
    await store.pruneSentBefore(now + 1);
    expect(await health.reminderCounts(now)).toMatchObject([{
      dueUnsent: 2, sentLast24h: 0, sentLast7d: 0, lastSentAt: null,
    }]);
  });

  it("concurrent equal schedules commit only one event per category/time", async () => {
    await push.saveSubscription(real(), { endpoint, p256dh: "synthetic", auth: "synthetic", categories: ["consejos"], userId: null });
    await Promise.all(Array.from({ length: 6 }, () => push.scheduleReminders(real(), endpoint, "consejos", [100, 100, 200])));
    expect((await real().dueReminders(200, 100)).map((row) => row.fireAt)).toEqual([100, 200]);
  });

  it("concurrent different replacements never merge the two schedules", async () => {
    await push.saveSubscription(real(), { endpoint, p256dh: "synthetic", auth: "synthetic", categories: ["consejos"], userId: null });
    await Promise.all([push.scheduleReminders(real(), endpoint, "consejos", [100, 200]), push.scheduleReminders(real(), endpoint, "consejos", [300, 400])]);
    const times = (await real().dueReminders(500, 100)).map((row) => row.fireAt);
    expect([[100, 200], [300, 400]]).toContainEqual(times);
  });

  it("rotation racing a schedule does not multiply an equal destination event", async () => {
    const next = `${endpoint}-next`;
    for (const at of [endpoint, next]) {
      await push.saveSubscription(real(), { endpoint: at, p256dh: "synthetic", auth: "synthetic", categories: ["consejos"], userId: null });
      await push.scheduleReminders(real(), at, "consejos", [100]);
    }
    await Promise.all([push.rotateSubscription(real(), endpoint, { endpoint: next, p256dh: "synthetic", auth: "synthetic" }, 0), push.scheduleReminders(real(), next, "consejos", [100])]);
    expect(await real().dueReminders(100, 100)).toHaveLength(1);
  });
  it("concurrent first anonymous subscriptions both succeed on an initially missing endpoint", async () => {
    // The actual missing-key locking SELECTs both finish before either INSERT
    // starts. This reproduces the first-subscribe gap-lock race deterministically;
    // existing schedule tests begin with an already-created endpoint row.
    let reads = 0;
    let release!: () => void;
    const bothRead = new Promise<void>((resolve) => { release = resolve; });
    const synchronized = {
      transaction: <T,>(write: (transaction: Database) => Promise<T>) => db.db().transaction(async (transaction) => {
        let inserted = false;
        const wrapped = {
          select: (fields: { userId: typeof pushSubscriptions.userId }) => ({
            from: (table: typeof pushSubscriptions) => ({
              where: (clause: SQL | undefined) => ({
                for: async (mode: "update") => {
                  const rows = await transaction.select(fields).from(table).where(clause).for(mode);
                  // Synchronize only the vulnerable read-before-first-insert
                  // path. A unique-key insert first already owns the row; do
                  // not hold that owner's lock waiting for a blocked rival.
                  if (!inserted) {
                    reads += 1;
                    if (reads === 2) release();
                    await bothRead;
                  }
                  return rows;
                },
              }),
            }),
          }),
          insert: ((...args: Parameters<typeof transaction.insert>) => {
            inserted = true;
            return transaction.insert(...args);
          }) as typeof transaction.insert,
        };
        return write(wrapped as unknown as Database);
      }),
    } as unknown as Database;
    const fresh = `${endpoint}-first-save`;
    const firstBackend = () => backend.drizzlePushBackend(synchronized);
    const input = { endpoint: fresh, p256dh: "synthetic", auth: "synthetic", categories: ["consejos"], userId: null };
    const outcomes = await Promise.allSettled([push.saveSubscription(firstBackend(), input), push.saveSubscription(firstBackend(), input)]);
    for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
    expect(await real().subscriptionOf(fresh)).toEqual({ userId: null, categories: ["consejos"] });
  });

  it("a burst of first anonymous subscriptions leaves one endpoint with no rejected request", async () => {
    const fresh = `${endpoint}-first-stress`;
    await Promise.all(Array.from({ length: 6 }, () => push.saveSubscription(real(), {
      endpoint: fresh, p256dh: "synthetic", auth: "synthetic", categories: ["consejos"], userId: null,
    })));
    const connection = await sql();
    try {
      const [rows] = await connection.query("SELECT COUNT(*) AS n FROM pushSubscriptions WHERE endpoint = ?", [fresh]);
      expect(Number((rows as { n: number }[])[0]!.n)).toBe(1);
    } finally { await connection.end(); }
  });

  it("two anonymous rotations to one missing destination both converge without a deadlock", async () => {
    const destination = `${endpoint}-rotation-z-target`;
    const origins = [`${endpoint}-rotation-a`, `${endpoint}-rotation-b`];
    for (const origin of origins) {
      await push.saveSubscription(real(), { endpoint: origin, p256dh: "synthetic", auth: "synthetic", categories: ["consejos"], userId: null });
      await push.scheduleReminders(real(), origin, "consejos", [100]);
    }
    let reads = 0;
    let release!: () => void;
    const bothRead = new Promise<void>((resolve) => { release = resolve; });
    const driverFailures: string[] = [];
    const connections = await Promise.all([sql(), sql()]);
    const databases = connections.map((connection) => drizzle({
      async query(query: { sql: string } | string, params: unknown[] = []) {
        let result: Awaited<ReturnType<typeof connection.query>>;
        try { result = await connection.query(query as string, params); }
        catch (error) {
          if (error && typeof error === "object" && "code" in error) driverFailures.push(String(error.code));
          throw error;
        }
        const statement = typeof query === "string" ? query : query.sql;
        // Pause only the vulnerable locking read of a still-missing target.
        // An insert-first reservation returns an existing row and never waits.
        if (statement.startsWith("select") && statement.includes("from `pushSubscriptions`") && statement.includes("for update") &&
            params[0] === destination && Array.isArray(result[0]) && result[0].length === 0) {
          reads += 1;
          if (reads === 2) release();
          await bothRead;
        }
        return result;
      },
    } as unknown as Connection, { schema, mode: "default" }));
    try {
      const { withAccountWrite } = await import("@/lib/server/accountWrite");
      const outcomes = await Promise.allSettled(databases.map((database, index) =>
        // The actual anonymous route has no account owners to serialize it.
        withAccountWrite(database, [], (transaction) => push.rotateSubscription(
          backend.drizzlePushBackend(transaction, []), origins[index]!,
          { endpoint: destination, p256dh: "synthetic", auth: "synthetic" }, 0,
        )),
      ));
      for (const outcome of outcomes) if (outcome.status === "rejected") throw new Error(`Rotation driver failures: ${driverFailures.join(", ")}`, { cause: outcome.reason });
      expect(outcomes.map((outcome) => outcome.status === "fulfilled" && outcome.value)).toEqual(["rotated", "rotated"]);
      expect(await real().dueReminders(100, 100)).toHaveLength(1);
      for (const origin of origins) expect(await real().subscriptionOf(origin)).toBeNull();
      expect(await real().subscriptionOf(destination)).toEqual({ userId: null, categories: ["consejos"] });
    } finally { await Promise.all(connections.map((connection) => connection.end())); }
  });

  it("an unknown old endpoint rolls back a provisionally reserved destination", async () => {
    const oldEndpoint = `${endpoint}-z-unknown-old`;
    const destination = `${endpoint}-a-unknown-target`;
    const { withAccountWrite } = await import("@/lib/server/accountWrite");
    expect(await withAccountWrite(db.db(), [], (transaction) => push.rotateSubscription(
      backend.drizzlePushBackend(transaction, []), oldEndpoint,
      { endpoint: destination, p256dh: "synthetic", auth: "synthetic" }, 0,
    ))).toBe("unknown");
    expect(await real().subscriptionOf(destination)).toBeNull();
    expect(await real().subscriptionOf(oldEndpoint)).toBeNull();
  });

});
