import { beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { mysqlEnabled } from "./setup";
import {
  adminAudit, communityQuestions, invites, pregnancyMembers, pushSubscriptions, syncRecords, users,
} from "@/lib/server/schema";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({}));
vi.mock("@/lib/server/account", () => ({}));
vi.mock("@/lib/server/admin", async (original) => ({
  ...await original<typeof import("@/lib/server/admin")>(),
  requireAdmin: async () => ({ id: "audit-actor" }),
}));

const cases = [
  ["revokeInvite", "invite_revoked", "revoked", true],
  ["extendInvite", "invite_extended", "extended", true],
  ["answerQuestion", "question_approved", "decision", "approved"],
  ["declineQuestion", "question_rejected", "decision", "rejected"],
  ["supportRevokeMembership", "member_revoked", "removed", true],
  ["supportRemoveDevice", "device_removed", "devices", 0],
  ["supportRevokeSessions", "sessions_revoked", "version", 1],
  ["supportForceResync", "resync_forced", "epoch", 1],
  ["supportRestoreRecord", "record_restored", "deleted", null],
] as const;

describe.skipIf(!mysqlEnabled)("admin change and audit on disposable MySQL", () => {
  let actions: typeof import("@/app/admin/actions");
  let db: typeof import("@/lib/server/db");
  beforeAll(async () => {
    db = await import("@/lib/server/db");
    actions = await import("@/app/admin/actions");
  });

  async function fixture() {
    const database = db.db();
    const userId = "audit-target";
    const form = new FormData();
    for (const [key, value] of Object.entries({
      // 0.7 (A19): support names an invitation by its public id.
      inviteId: "0123456789abcdef01234567", userId, id: "membership", questionId: "question",
      answer: "Una respuesta de prueba con suficiente texto para la validación.",
      subscriptionId: "device", store: "weightEntries", recordId: "record",
    })) form.set(key, value);
    await database.insert(users).values({ id: userId, email: "target@example.test" });
    await database.insert(invites).values({
      code: "#0123456789abcdef01234567", publicId: "0123456789abcdef01234567", codeDigest: "0".repeat(64),
      pregnancyId: "pregnancy", role: "partner", createdByUserId: userId,
      expiresAt: new Date("2020-01-01T00:00:00Z"),
    });
    await database.insert(communityQuestions).values({ id: "question", askedByUserId: userId, question: "Fixture" });
    await database.insert(pregnancyMembers).values({ id: "membership", pregnancyId: "pregnancy", userId, role: "partner" });
    await database.insert(pushSubscriptions).values({
      id: "device", userId, endpoint: "https://push.example.test/device",
      categories: [], p256dh: "synthetic", auth: "synthetic",
    });
    await database.insert(syncRecords).values({
      userId, store: "weightEntries", recordId: "record", deletedAt: 10, updatedAt: 10, serverUpdatedAt: 10,
    });
    return form;
  }

  async function state() {
    const database = db.db();
    const [invite] = await database.select().from(invites);
    const [question] = await database.select().from(communityQuestions);
    const [member] = await database.select().from(pregnancyMembers);
    const devices = await database.select({ id: pushSubscriptions.id }).from(pushSubscriptions);
    const [user] = await database.select({ version: users.sessionVersion, epoch: users.syncEpoch }).from(users);
    const [record] = await database.select({
      deleted: syncRecords.deletedAt, updated: syncRecords.updatedAt, server: syncRecords.serverUpdatedAt,
    }).from(syncRecords);
    return {
      revoked: invite!.revokedAt !== null, extended: invite!.expiresAt.getTime() > Date.now(),
      decision: question!.status, question, removed: member!.revokedAt !== null,
      devices: devices.length, ...user!, ...record!,
    };
  }

  const audits = () => db.db().select().from(adminAudit).where(eq(adminAudit.actorUserId, "audit-actor"));

  describe.each(cases)("%s", (name, action, field, expected) => {
    it("commits exactly one audit with the change", async () => {
      const form = await fixture();
      expect((await actions[name]({}, form)).ok).toBeTruthy();
      expect((await state())[field]).toBe(expected);
      expect(await audits()).toEqual([expect.objectContaining({ action })]);
    });

    it("rolls back the change when MySQL refuses the audit insert", async () => {
      const form = await fixture();
      const before = await state();
      const duplicate = crypto.randomUUID();
      await db.db().insert(adminAudit).values({ id: duplicate, actorUserId: "other", action: "user_viewed" });
      const uuid = vi.spyOn(crypto, "randomUUID").mockReturnValue(duplicate);
      try {
        expect((await actions[name]({}, form)).error).toBeTruthy();
        expect(uuid).toHaveBeenCalled();
      } finally {
        uuid.mockRestore();
      }
      expect(await state()).toEqual(before);
      expect(await audits()).toEqual([]);
    });

    it("does not audit a missing target", async () => {
      const form = await fixture();
      const before = await state();
      for (const key of ["questionId", "id", "userId"]) form.set(key, "missing");
      // A well-formed public id that names no invitation (0.7).
      form.set("inviteId", "ffffffffffffffffffffffff");
      expect((await actions[name]({}, form)).error).toBeTruthy();
      expect(await state()).toEqual(before);
      expect(await audits()).toEqual([]);
    });
  });
});
