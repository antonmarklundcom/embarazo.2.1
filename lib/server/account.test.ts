import { describe, expect, it, vi } from "vitest";

import {
  finishMaintenanceDeletions,
  TABLE_DISPOSITION,
  deleteAccountData,
  type AccountDeleteExecutor,
} from "./account";
import { ERASED_AI_USER } from "./aiBaby";
import { schema } from "./schema";
import { drizzle } from "drizzle-orm/mysql2";
import type { Connection } from "mysql2/promise";

const provider = vi.hoisted(() => vi.fn(async () => true));
vi.mock("./photoStorage", () => ({ deleteObject: provider }));

// BUILD-PLAN A5: "deletion leaves zero rows for that user, verified by a test".
//
// Two tests carry that requirement, and they check different things:
//
//   * The coverage test asserts every table in the schema has a documented
//     disposition. It is what stops a table added in E1 or B5 from quietly
//     surviving a user's "borrá todo" — the failure lands on whoever adds the
//     table, which is the only moment anyone can fix it cheaply.
//   * The execution test runs the real deletion plan over an in-memory
//     database and counts what is left. No MySQL needed.

// ---------------------------------------------------------------------------
// In-memory database
// ---------------------------------------------------------------------------

interface Row {
  [key: string]: unknown;
}

function memoryDb() {
  /** K4: object keys the plan asked the store to delete. */
  const deletedObjects: string[] = [];
  const tables: Record<string, Row[]> = {
    users: [],
    accounts: [],
    sessions: [],
    verificationTokens: [],
    syncRecords: [],
    pregnancies: [],
    pregnancyMembers: [],
    invites: [],
    pushSubscriptions: [],
    aiGenerations: [],
    pushReminders: [],
    companionSnapshots: [],
    companionTasks: [],
    companionCheers: [],
    photoBlobs: [],
    photoBackupConsent: [],
    accountActivity: [],
    contentStats: [],
    communityQuestions: [],
    adminAudit: [],
  };

  function removeWhere(table: string, predicate: (row: Row) => boolean) {
    const before = tables[table]!.length;
    tables[table] = tables[table]!.filter((row) => !predicate(row));
    return before - tables[table]!.length;
  }

  /** F02: the order the plan touched things in, for the revoke-first test. */
  const calls: string[] = [];

  const executor: AccountDeleteExecutor = {
    async markDeleting(userId) {
      calls.push("markDeleting");
      const user = tables.users!.find((u) => u.id === userId);
      if (user) {
        user.deletedAt ??= new Date(0);
        user.sessionVersion = ((user.sessionVersion as number | undefined) ?? 0) + 1;
      }
    },
    async ownedPregnancyIds(userId) {
      return tables.pregnancies!
        .filter((p) => p.ownerUserId === userId)
        .map((p) => p.id as string);
    },
    async emailOf(userId) {
      const user = tables.users!.find((u) => u.id === userId);
      return (user?.email as string | undefined) ?? null;
    },
    async deleteSyncRecords(userId) {
      calls.push("deleteSyncRecords");
      return removeWhere("syncRecords", (r) => r.userId === userId);
    },
    async deleteAccounts(userId) {
      return removeWhere("accounts", (r) => r.userId === userId);
    },
    async deleteSessions(userId) {
      return removeWhere("sessions", (r) => r.userId === userId);
    },
    async deleteVerificationTokens(email) {
      if (!email) return 0;
      return removeWhere(
        "verificationTokens",
        (r) => r.identifier === email || r.identifier === `verify:${email}`,
      );
    },
    async pushEndpointsOf(userId) {
      return tables.pushSubscriptions!
        .filter((r) => r.userId === userId)
        .map((r) => r.endpoint as string);
    },
    async deletePushReminders(endpoints) {
      return removeWhere("pushReminders", (r) =>
        endpoints.includes(r.endpoint as string),
      );
    },
    async deletePushSubscriptions(userId) {
      return removeWhere("pushSubscriptions", (r) => r.userId === userId);
    },
    async anonymiseAiGenerations(userId) {
      let changed = 0;
      for (const row of tables.aiGenerations!) {
        if (row.userId === userId) {
          row.userId = ERASED_AI_USER;
          changed += 1;
        }
      }
      return changed;
    },
    async deleteMemberships(userId, pregnancyIds) {
      return removeWhere(
        "pregnancyMembers",
        (r) =>
          r.userId === userId ||
          pregnancyIds.includes(r.pregnancyId as string),
      );
    },
    async deleteInvites(userId, pregnancyIds) {
      return removeWhere(
        "invites",
        (r) =>
          r.createdByUserId === userId ||
          r.acceptedByUserId === userId ||
          pregnancyIds.includes(r.pregnancyId as string),
      );
    },
    async deleteCompanionSnapshots(pregnancyIds) {
      return removeWhere("companionSnapshots", (r) =>
        pregnancyIds.includes(r.pregnancyId as string),
      );
    },
    async deletePhotoBlobs(userId) {
      // The real executor deletes the OBJECT before the row; the in-memory one
      // records that it happened so the test can assert both went.
      for (const row of tables.photoBlobs!.filter((r) => r.userId === userId)) {
        deletedObjects.push(row.objectKey as string);
      }
      return removeWhere("photoBlobs", (r) => r.userId === userId);
    },
    async deletePhotoBackupConsent(userId) {
      return removeWhere("photoBackupConsent", (r) => r.userId === userId);
    },
    async deleteAccountActivity(userId) {
      return removeWhere("accountActivity", (r) => r.userId === userId);
    },
    async deleteCommunityQuestions(userId) {
      return removeWhere("communityQuestions", (r) => r.askedByUserId === userId);
    },
    async deleteCompanionTasks(pregnancyIds) {
      return removeWhere("companionTasks", (r) =>
        pregnancyIds.includes(r.pregnancyId as string),
      );
    },
    async deleteCompanionCheers(userId, pregnancyIds) {
      return removeWhere(
        "companionCheers",
        (r) =>
          r.fromUserId === userId ||
          pregnancyIds.includes(r.pregnancyId as string),
      );
    },
    async deletePregnancies(pregnancyIds) {
      return removeWhere("pregnancies", (r) =>
        pregnancyIds.includes(r.id as string),
      );
    },
    async deleteUser(userId) {
      return removeWhere("users", (r) => r.id === userId);
    },
  };

  return { tables, executor, deletedObjects, calls };
}

const VICTIM = "user-a";
const BYSTANDER = "user-b";

function seed(db: ReturnType<typeof memoryDb>) {
  const { tables } = db;
  tables.users!.push(
    { id: VICTIM, email: "a@example.com" },
    { id: BYSTANDER, email: "b@example.com" },
  );
  tables.accounts!.push(
    { userId: VICTIM, provider: "google" },
    { userId: BYSTANDER, provider: "google" },
  );
  tables.sessions!.push({ userId: VICTIM }, { userId: BYSTANDER });
  tables.verificationTokens!.push(
    { identifier: "a@example.com" },
    // F19: the confirmation namespace. It used to survive the erasure.
    { identifier: "verify:a@example.com" },
    { identifier: "b@example.com" },
    { identifier: "verify:b@example.com" },
  );

  for (let i = 0; i < 37; i += 1) {
    tables.syncRecords!.push({ userId: VICTIM, store: "journalEntries" });
  }
  tables.syncRecords!.push({ userId: BYSTANDER, store: "journalEntries" });

  // The victim owns a pregnancy the bystander is a partner on, and is a
  // partner on a pregnancy the bystander owns.
  tables.pregnancies!.push(
    { id: "preg-a", ownerUserId: VICTIM },
    { id: "preg-b", ownerUserId: BYSTANDER },
  );
  tables.pregnancyMembers!.push(
    { pregnancyId: "preg-a", userId: VICTIM, role: "owner" },
    { pregnancyId: "preg-a", userId: BYSTANDER, role: "partner" },
    { pregnancyId: "preg-b", userId: BYSTANDER, role: "owner" },
    { pregnancyId: "preg-b", userId: VICTIM, role: "partner" },
  );
  tables.invites!.push(
    { code: "1", pregnancyId: "preg-a", createdByUserId: VICTIM },
    { code: "2", pregnancyId: "preg-b", createdByUserId: BYSTANDER, acceptedByUserId: VICTIM },
    { code: "3", pregnancyId: "preg-b", createdByUserId: BYSTANDER },
  );

  tables.pushSubscriptions!.push(
    { userId: VICTIM, endpoint: "x" },
    { userId: BYSTANDER, endpoint: "y" },
  );
  tables.pushReminders!.push(
    { endpoint: "x", category: "recordatorios", fireAt: 1 },
    { endpoint: "y", category: "recordatorios", fireAt: 2 },
  );
  tables.companionSnapshots!.push(
    { pregnancyId: "preg-a", week: 24 },
    { pregnancyId: "preg-b", week: 12 },
  );
  // K2. The victim assigned a task on her own pregnancy and cheered on the
  // bystander's; the bystander did the mirror image. Deleting the victim must
  // take both of hers and neither of his.
  tables.companionTasks!.push(
    { id: "t1", pregnancyId: "preg-a", itemKey: "bolso-carne" },
    { id: "t2", pregnancyId: "preg-b", itemKey: "bolso-cedula" },
  );
  tables.companionCheers!.push(
    { id: "c1", pregnancyId: "preg-a", fromUserId: BYSTANDER, cheerId: "fuerza" },
    { id: "c2", pregnancyId: "preg-b", fromUserId: VICTIM, cheerId: "te-quiero" },
    { id: "c3", pregnancyId: "preg-b", fromUserId: BYSTANDER, cheerId: "gracias" },
  );

  // K4. Two of the victim's photos and one of the bystander's.
  tables.photoBlobs!.push(
    {
      userId: VICTIM,
      store: "photoEntries",
      recordId: "p1",
      objectKey: `fotos/${VICTIM}/photoEntries/p1`,
    },
    {
      userId: VICTIM,
      store: "carnePhotos",
      recordId: "p2",
      objectKey: `fotos/${VICTIM}/carnePhotos/p2`,
    },
    {
      userId: BYSTANDER,
      store: "photoEntries",
      recordId: "p3",
      objectKey: `fotos/${BYSTANDER}/photoEntries/p3`,
    },
  );

  // 0.6. Her photo-backup switch and the bystander's.
  tables.photoBackupConsent!.push(
    { userId: VICTIM, enabled: true, generation: 2 },
    { userId: BYSTANDER, enabled: false, generation: 1 },
  );

  // 4.5. When each last used the account.
  tables.accountActivity!.push(
    { userId: VICTIM, lastActiveAt: 1, warnedAt: 2, warnedActiveAt: 1 },
    { userId: BYSTANDER, lastActiveAt: 3 },
  );

  tables.aiGenerations!.push(
    { id: "g1", userId: VICTIM, status: "succeeded", costUsdMicros: 40_000 },
    { id: "g2", userId: BYSTANDER, status: "succeeded", costUsdMicros: 40_000 },
  );

  tables.contentStats!.push({ week: 12, contentId: "guia", day: "2026-08-12" });
  // K20. The victim's approved question is the interesting one: it is public
  // FAQ content by now, and it still goes.
  tables.communityQuestions!.push(
    { id: "q1", askedByUserId: VICTIM, status: "pending" },
    { id: "q2", askedByUserId: VICTIM, status: "approved", answer: "Sí." },
    { id: "q3", askedByUserId: BYSTANDER, status: "approved", answer: "Sí." },
  );
  tables.adminAudit!.push({
    actorUserId: "admin-1",
    action: "support_delete",
    targetUserId: VICTIM,
  });
}

// ---------------------------------------------------------------------------

describe("every table has a documented disposition", () => {
  it("covers the schema exactly — a new table without a rule fails here", () => {
    expect(Object.keys(TABLE_DISPOSITION).sort()).toEqual(
      Object.keys(schema).sort(),
    );
  });

  it("keeps only tables that hold nothing of the user's", () => {
    // Two entries now, and the second is why this is an exact list rather
    // than a count: `appFlags` (I5/U1) is deployment configuration — one row
    // per feature switch, a boolean, and the opaque id of the admin who
    // flipped it. Nothing in it belongs to the account being deleted, and
    // deleting one user must not silently un-pause a feature for everyone
    // else. Anything else appearing here is a table that survives "borrá
    // todo", which is a decision somebody has to make on purpose.
    const retained = Object.entries(TABLE_DISPOSITION)
      .filter(([, rule]) => rule.startsWith("retained"))
      .map(([table]) => table)
      .sort();
    expect(retained).toEqual(["adminAudit", "appFlags"]);
  });
});

describe("K2 — tasks and cheers go with the account", () => {
  it("takes the deleted owner's shared checklist off her partner's screen", async () => {
    const db = memoryDb();
    seed(db);
    await deleteAccountData(db.executor, VICTIM);
    expect(db.tables.companionTasks!.map((r) => r.id)).toEqual(["t2"]);
  });

  it("removes cheers in both directions", async () => {
    // Received (somebody cheered her pregnancy) AND sent (she cheered
    // somebody else's). Missing the second would leave her encouragement
    // standing on a home screen belonging to an account she no longer has.
    const db = memoryDb();
    seed(db);
    await deleteAccountData(db.executor, VICTIM);
    expect(db.tables.companionCheers!.map((r) => r.id)).toEqual(["c3"]);
  });
});

describe("0.6 — the photo-backup switch goes with the account", () => {
  it("deletes her consent row and keeps the bystander's", async () => {
    const db = memoryDb();
    seed(db);
    const counts = await deleteAccountData(db.executor, VICTIM);
    expect(db.tables.photoBackupConsent!.map((r) => r.userId)).toEqual([BYSTANDER]);
    expect(counts.photoBackupConsent).toBe(1);
  });
});

describe("4.5 — the activity and retention row goes with the account", () => {
  it("deletes her row and keeps the bystander's", async () => {
    const db = memoryDb();
    seed(db);
    const counts = await deleteAccountData(db.executor, VICTIM);
    expect(db.tables.accountActivity!.map((r) => r.userId)).toEqual([BYSTANDER]);
    expect(counts.accountActivity).toBe(1);
  });
});

describe("K4 — account deletion leaves zero blobs", () => {
  it("deletes the objects, not only the rows that point at them", async () => {
    // The task's own acceptance criterion. Dropping the index while leaving the
    // bytes in a bucket is the worst of both outcomes: unreachable through the
    // app, still sitting on somebody's disk.
    const db = memoryDb();
    seed(db);

    await deleteAccountData(db.executor, VICTIM);

    expect(db.tables.photoBlobs!.map((r) => r.recordId)).toEqual(["p3"]);
    expect(db.deletedObjects.sort()).toEqual(
      [
        `fotos/${VICTIM}/photoEntries/p1`,
        `fotos/${VICTIM}/carnePhotos/p2`,
      ].sort(),
    );
  });

  it("does not touch another account's photos", async () => {
    const db = memoryDb();
    seed(db);
    await deleteAccountData(db.executor, VICTIM);
    expect(db.deletedObjects.some((key) => key.includes(BYSTANDER))).toBe(false);
  });
});

describe("F02 — sessions are revoked before anything is deleted", () => {
  it("marks the account first, so no other device can keep writing", async () => {
    const db = memoryDb();
    seed(db);

    await deleteAccountData(db.executor, VICTIM);

    expect(db.calls[0]).toBe("markDeleting");
    expect(db.calls.indexOf("markDeleting")).toBeLessThan(
      db.calls.indexOf("deleteSyncRecords"),
    );
  });

  it("sweeps records a late request wrote while the first pass ran", async () => {
    const db = memoryDb();
    seed(db);
    const original = db.executor.deleteUser;
    db.executor.deleteUser = async (userId) => {
      // A sync push that had already passed its session check commits now.
      db.tables.syncRecords!.push({ userId, store: "weightEntries" });
      return original(userId);
    };

    await deleteAccountData(db.executor, VICTIM);

    expect(db.tables.syncRecords!.some((r) => r.userId === VICTIM)).toBe(false);
  });
});

describe("F19 — every token namespace goes", () => {
  it("deletes the confirmation token as well as the reset token", async () => {
    const db = memoryDb();
    seed(db);

    await deleteAccountData(db.executor, VICTIM);

    expect(db.tables.verificationTokens!.map((r) => r.identifier)).toEqual([
      "b@example.com",
      "verify:b@example.com",
    ]);
  });
});

describe("F16 — erasure removes the person, not the money", () => {
  it("keeps the generation's cost with no owner, so the month's spend does not drop", async () => {
    const db = memoryDb();
    seed(db);
    const spend = () =>
      db.tables.aiGenerations!.reduce((sum, r) => sum + Number(r.costUsdMicros ?? 0), 0);
    const before = spend();

    const counts = await deleteAccountData(db.executor, VICTIM);

    expect(spend()).toBe(before);
    expect(counts.aiGenerations).toBe(1);
    expect(db.tables.aiGenerations!.map((r) => r.userId).sort()).toEqual(
      [BYSTANDER, ERASED_AI_USER].sort(),
    );
  });

  it("is a decision on record, not a retained table", () => {
    expect(TABLE_DISPOSITION.aiGenerations).toMatch(/^anonymised/);
  });
});

describe("deleteAccountData", () => {
  it("leaves zero rows for the deleted user", async () => {
    const db = memoryDb();
    seed(db);

    await deleteAccountData(db.executor, VICTIM);

    // The audit trail keeps the id on purpose (see TABLE_DISPOSITION), so it
    // is excluded from the sweep rather than the assertion being weakened.
    const rest = Object.fromEntries(
      Object.entries(db.tables).filter(([name]) => name !== "adminAudit"),
    );
    expect(JSON.stringify(rest)).not.toContain(VICTIM);
    expect(JSON.stringify(rest)).not.toContain("a@example.com");
    expect(JSON.stringify(db.tables.adminAudit)).toContain(VICTIM);
  });

  it("reports what it deleted, per table", async () => {
    const db = memoryDb();
    seed(db);

    const counts = await deleteAccountData(db.executor, VICTIM);

    expect(counts.syncRecords).toBe(37);
    expect(counts.users).toBe(1);
    expect(counts.pregnancies).toBe(1);
    expect(counts.pushSubscriptions).toBe(1);
    expect(counts.verificationTokens).toBe(2);
    expect(counts.pushReminders).toBe(1);
  });

  it("cancels the scheduled pushes to a deleted account's devices", async () => {
    // Reminders are keyed by endpoint, not by user id, so deleting the
    // subscriptions is not enough — miss these and the server keeps poking a
    // deleted account's phone on a schedule nobody can cancel.
    const db = memoryDb();
    seed(db);
    await deleteAccountData(db.executor, VICTIM);
    expect(db.tables.pushReminders!.map((r) => r.endpoint)).toEqual(["y"]);
  });

  it("does not touch another user's data", async () => {
    const db = memoryDb();
    seed(db);

    await deleteAccountData(db.executor, VICTIM);

    expect(db.tables.users).toHaveLength(1);
    expect(db.tables.users![0]!.id).toBe(BYSTANDER);
    expect(db.tables.syncRecords).toHaveLength(1);
    expect(db.tables.pregnancies).toHaveLength(1);
    expect(db.tables.aiGenerations!.filter((r) => r.userId === BYSTANDER)).toHaveLength(1);
    // The bystander's own invite to their own pregnancy survives.
    expect(db.tables.invites!.map((i) => i.code)).toEqual(["3"]);
  });

  it("stops serving the deleted owner's week to their family", async () => {
    // The companion snapshot is the ONLY thing a non-owner could read (E1);
    // leaving it behind would keep answering for a deleted account.
    const db = memoryDb();
    seed(db);
    await deleteAccountData(db.executor, VICTIM);
    expect(db.tables.companionSnapshots!.map((r) => r.pregnancyId)).toEqual([
      "preg-b",
    ]);
  });

  it("removes a partner's access to the deleted owner's pregnancy", async () => {
    // Otherwise the bystander keeps a live membership pointing at a pregnancy
    // that no longer exists — a dangling read grant on health data.
    const db = memoryDb();
    seed(db);

    await deleteAccountData(db.executor, VICTIM);

    expect(
      db.tables.pregnancyMembers!.some((m) => m.pregnancyId === "preg-a"),
    ).toBe(false);
    // …but their own pregnancy's membership is untouched.
    expect(
      db.tables.pregnancyMembers!.some(
        (m) => m.pregnancyId === "preg-b" && m.userId === BYSTANDER,
      ),
    ).toBe(true);
  });

  it("leaves the anonymous content counters alone", async () => {
    const db = memoryDb();
    seed(db);
    await deleteAccountData(db.executor, VICTIM);
    // Nothing in contentStats belongs to anybody (§4.5), so there is nothing
    // to delete and deleting it would corrupt an aggregate.
    expect(db.tables.contentStats).toHaveLength(1);
  });

  it("takes her questions down, including the ones already published", async () => {
    const db = memoryDb();
    seed(db);
    await deleteAccountData(db.executor, VICTIM);
    // An approved question is on a public page other women are reading, and it
    // still goes: /ajustes promises "no nos queda nada tuyo en el servidor",
    // and her words are hers. An answer worth keeping is rewritten into
    // lib/seed/faq.json, where content lives and no account can remove it.
    expect(db.tables.communityQuestions!.map((r) => r.id)).toEqual(["q3"]);
  });

  it("is idempotent — deleting twice is not an error", async () => {
    const db = memoryDb();
    seed(db);
    await deleteAccountData(db.executor, VICTIM);
    const second = await deleteAccountData(db.executor, VICTIM);
    expect(Object.values(second).every((n) => n === 0)).toBe(true);
  });
});

it("rolls back one broken account, finishes the next and skips an already completed one", async () => {
  const attempts: string[] = [];
  const removed: unknown[] = [];
  const client = {
    async query(query: { sql: string }, params: unknown[] = []) {
      const sql = query.sql;
      if (sql.startsWith("select") && sql.includes("from `users`") && sql.includes("order by")) {
        expect(sql).toContain("rand()");
        return [[["first"], ["second"], ["gone"]], []];
      }
      if (sql.includes("for update")) {
        const id = String(params[0]);
        attempts.push(id);
        if (id === "first") throw new Error("private account details");
        return [id === "gone" ? [] : [[id]], []];
      }
      if (sql.startsWith("select")) return [[], []];
      if (sql.startsWith("delete from `users`")) removed.push(params[0]);
      return [{ affectedRows: 1 }, []];
    },
  };
  const db = drizzle(client as unknown as Connection, { schema, mode: "default" });
  await expect(finishMaintenanceDeletions(db, new Date(), Infinity)).rejects.toThrow(/^deletions$/);
  expect(attempts).toEqual(["first", "second", "gone"]);
  expect(removed).toEqual(["second"]);
});

it("starts no further SQL after a slow account query exhausts the deadline", async () => {
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const late: string[] = [];
  const client = {
    async query({ sql }: { sql: string }) {
      if (now >= 25_000 && !["rollback", "commit"].includes(sql)) late.push(sql.split(" ")[0]!);
      if (sql.includes("order by")) return [[["slow"], ["later"]], []];
      if (sql.includes("for update")) return [[["slow"]], []];
      if (sql.startsWith("update `users`")) now = 26_000;
      if (sql.startsWith("select")) return [[], []];
      return [{ affectedRows: 1 }, []];
    },
  };
  try {
    const db = drizzle(client as unknown as Connection, { schema, mode: "default" });
    await expect(finishMaintenanceDeletions(db, new Date(), 25_000)).rejects.toThrow();
    expect(late).toEqual([]);
  } finally {
    clock.mockRestore();
  }
});

it("commits the winning account deletion before calling storage", async () => {
  const events: string[] = [];
  provider.mockImplementationOnce(async () => { events.push("storage"); return true; });
  const client = {
    async query({ sql }: { sql: string }) {
      if (sql.includes("order by") || sql.includes("for update")) return [[["pending"]], []];
      if (sql === "begin" || sql === "commit") events.push(sql);
      if (sql.startsWith("select") && sql.includes("from `photoBlobs`")) {
        return [[["photoEntries", "record", "fixture", 1]], []];
      }
      if (sql.startsWith("select")) return [[], []];
      return [{ affectedRows: 1 }, []];
    },
  };
  const db = drizzle(client as unknown as Connection, { schema, mode: "default" });
  expect(await finishMaintenanceDeletions(db, new Date(), Infinity)).toBe(1);
  expect(events).toEqual(["begin", "commit", "storage"]);
});
