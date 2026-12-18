import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import {
  CHEER_PAGE_SIZE,
  acceptInvite,
  assignTask,
  createInvite,
  ensurePregnancyForOwner,
  isTrackingPausedFor,
  liveMembership,
  markCheersSeen,
  membersOf,
  membershipsOf,
  publishSnapshot,
  readCheersFor,
  readSnapshotFor,
  readTasksFor,
  revokeInviteCode,
  revokeMembership,
  sendCheer,
  setAccompanying,
  setTaskDone,
  unassignTask,
} from "./sharing";
import {
  DuplicatePregnancyError,
  isMysqlDuplicateEntry,
  type SharingBackend,
  StoredCheer,
  StoredInvite,
  StoredMembership,
  StoredSnapshot,
  StoredTask,
} from "./sharingBackend";
import {
  PAUSED_SNAPSHOT_FIELDS,
  PAUSED_WEEK_SENTINEL,
  buildSnapshot,
  pausedSnapshot,
  type MemberRole,
} from "@/lib/sharing/fields";
import { SHARING_DEFAULTS, emptyExtras } from "@/lib/sharing/levels";

// BUILD-PLAN V2 — what family sharing decides, asserted.
//
// These run the real `lib/server/sharing.ts` — the same functions the route
// calls, unmodified — with a Map underneath instead of MySQL, exactly as A3's
// `sync.test.ts` runs the real `pushRecords`/`pullRecords`. What is under test
// is the set of answers this app gives to "who may see whose pregnancy", which
// is the question E1 exists to answer and the one that had no unit test at all
// before this, because asking it meant standing up a database.
//
// The assertions are about decisions, never about queries. "A revoked member
// reads nothing" is a promise to a user; `isNull(revokedAt)` is how one backend
// keeps it. `lib/sharing/routeContract.test.ts` still watches the SQL.

// ---------------------------------------------------------------------------
// In-memory backend
// ---------------------------------------------------------------------------

interface MemoryRow extends StoredMembership {
  id: string;
  revokedAt: Date | null;
}

function memoryBackend(): SharingBackend & {
  pregnancies: Map<string, { id: string; ownerUserId: string }>;
  members: Map<string, MemoryRow>;
  invites: Map<string, StoredInvite>;
  snapshots: Map<string, StoredSnapshot>;
  tasks: Map<string, StoredTask & { pregnancyId: string }>;
  cheers: (StoredCheer & { pregnancyId: string; fromUserId: string })[];
} {
  const pregnancies = new Map<string, { id: string; ownerUserId: string }>();
  const members = new Map<string, MemoryRow>();
  const invites = new Map<string, StoredInvite>();
  const snapshots = new Map<string, StoredSnapshot>();
  const tasks = new Map<string, StoredTask & { pregnancyId: string }>();
  const cheers: (StoredCheer & {
    pregnancyId: string;
    fromUserId: string;
  })[] = [];

  const memberKey = (pregnancyId: string, userId: string) =>
    `${pregnancyId}|${userId}`;
  const taskKey = (pregnancyId: string, itemKey: string) =>
    `${pregnancyId}|${itemKey}`;
  const live = (row: MemoryRow) => row.revokedAt === null;

  return {
    pregnancies,
    members,
    invites,
    snapshots,
    tasks,
    cheers,

    async findPregnancyByOwner(ownerUserId) {
      for (const row of pregnancies.values()) {
        if (row.ownerUserId === ownerUserId) return row.id;
      }
      return null;
    },

    async insertPregnancy(row) {
      // Mirrors `pregnancies_owner_idx`: the unique index is what settles the
      // read-then-insert race, so the duplicate has to throw here too or the
      // recovery path in `ensurePregnancyForOwner` is never exercised.
      for (const existing of pregnancies.values()) {
        if (existing.ownerUserId === row.ownerUserId) {
          throw new DuplicatePregnancyError(row.ownerUserId);
        }
      }
      pregnancies.set(row.id, { id: row.id, ownerUserId: row.ownerUserId });
    },

    async findPregnancyOwner(pregnancyId) {
      return pregnancies.get(pregnancyId)?.ownerUserId ?? null;
    },

    async insertMembership(row) {
      members.set(memberKey(row.pregnancyId, row.userId), {
        ...row,
        accompanyingAt: null,
        createdAt: new Date(),
        revokedAt: null,
      });
    },

    async upsertMembership(row) {
      const key = memberKey(row.pregnancyId, row.userId);
      const existing = members.get(key);
      if (existing) {
        // Mirrors ON DUPLICATE KEY UPDATE: re-accepting un-revokes in place.
        existing.role = row.role;
        existing.revokedAt = null;
        return;
      }
      members.set(key, {
        ...row,
        accompanyingAt: null,
        createdAt: new Date(),
        revokedAt: null,
      });
    },

    async liveMembership(userId, pregnancyId) {
      const row = members.get(memberKey(pregnancyId, userId));
      return row && live(row) ? { ...row } : null;
    },

    async liveMembershipsOf(userId) {
      return [...members.values()]
        .filter((row) => row.userId === userId && live(row))
        .map((row) => ({ ...row }));
    },

    async liveMembersOf(pregnancyId) {
      return [...members.values()]
        .filter((row) => row.pregnancyId === pregnancyId && live(row))
        .map((row) => ({ ...row }));
    },

    async liveNonOwnerCount(pregnancyId) {
      return [...members.values()].filter(
        (row) =>
          row.pregnancyId === pregnancyId && live(row) && row.role !== "owner",
      ).length;
    },

    async revokeMembership(pregnancyId, userId, at) {
      const row = members.get(memberKey(pregnancyId, userId));
      if (row) row.revokedAt = at;
    },

    async setAccompanyingIfLive(userId, pregnancyId, appointmentAt) {
      const row = members.get(memberKey(pregnancyId, userId));
      // Scoped to a live membership, like the UPDATE's WHERE clause.
      if (row && live(row)) row.accompanyingAt = appointmentAt;
    },

    async insertInvite(row) {
      invites.set(row.code, {
        ...row,
        acceptedAt: null,
        acceptedByUserId: null,
        revokedAt: null,
      });
    },

    async findInvite(code) {
      const row = invites.get(code);
      return row ? { ...row } : null;
    },

    async markInviteAccepted(code, userId, at) {
      // Mirrors the conditional UPDATE: only an unused code, or one this same
      // user already holds, can be claimed.
      const row = invites.get(code);
      if (!row) return false;
      if (row.acceptedAt !== null && row.acceptedByUserId !== userId) {
        return false;
      }
      // F06: the same conditional UPDATE also requires unrevoked, unexpired.
      if (row.revokedAt !== null || row.expiresAt.getTime() <= at.getTime()) {
        return false;
      }
      row.acceptedAt = at;
      row.acceptedByUserId = userId;
      return true;
    },

    async releaseInviteClaim(code, userId) {
      const row = invites.get(code);
      if (row && row.acceptedByUserId === userId) {
        row.acceptedAt = null;
        row.acceptedByUserId = null;
      }
    },

    async revokeInvite(pregnancyId, code, at) {
      const row = invites.get(code);
      // Scoped to the pregnancy, so one owner cannot revoke another's code.
      if (row && row.pregnancyId === pregnancyId) row.revokedAt = at;
    },

    async upsertSnapshot(row) {
      snapshots.set(row.pregnancyId, { ...row });
    },

    async findSnapshot(pregnancyId) {
      const row = snapshots.get(pregnancyId);
      return row ? { ...row } : null;
    },

    async deleteSnapshot(pregnancyId) {
      snapshots.delete(pregnancyId);
    },

    async upsertTask(row) {
      const key = taskKey(row.pregnancyId, row.itemKey);
      const existing = tasks.get(key);
      if (existing) {
        // `doneAt` survives a re-assignment, as the ON DUPLICATE KEY set does.
        existing.updatedAt = row.updatedAt;
        return;
      }
      tasks.set(key, {
        pregnancyId: row.pregnancyId,
        itemKey: row.itemKey,
        doneAt: null,
        updatedAt: row.updatedAt,
      });
    },

    async deleteTask(pregnancyId, itemKey) {
      tasks.delete(taskKey(pregnancyId, itemKey));
    },

    async setTaskDone(pregnancyId, itemKey, doneAt, updatedAt) {
      const row = tasks.get(taskKey(pregnancyId, itemKey));
      // An unassigned key matches no row and changes nothing — no insert.
      if (row) {
        row.doneAt = doneAt;
        row.updatedAt = updatedAt;
      }
    },

    async tasksOf(pregnancyId) {
      return [...tasks.values()]
        .filter((row) => row.pregnancyId === pregnancyId)
        .map(({ itemKey, doneAt, updatedAt }) => ({
          itemKey,
          doneAt,
          updatedAt,
        }));
    },

    async insertCheer(row) {
      cheers.push({ ...row, seenAt: null });
    },

    async cheersOf(pregnancyId, limit) {
      return cheers
        .filter((row) => row.pregnancyId === pregnancyId)
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, limit)
        .map(({ cheerId, createdAt, seenAt }) => ({
          cheerId,
          createdAt,
          seenAt,
        }));
    },

    async markCheersSeen(pregnancyId, seenAt) {
      for (const row of cheers) {
        if (row.pregnancyId === pregnancyId && row.seenAt === null) {
          row.seenAt = seenAt;
        }
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const OWNER = "user-owner";
const PARTNER = "user-partner";
const FAMILY = "user-family";
const STRANGER = "user-stranger";
const NOW = 1_760_000_000_000;

type Backend = ReturnType<typeof memoryBackend>;

/** A pregnancy owned by OWNER, with whichever companions the test needs. */
async function setUp(
  companions: Partial<Record<MemberRole, string>> = {},
): Promise<{ backend: Backend; pregnancyId: string }> {
  const backend = memoryBackend();
  const pregnancyId = await ensurePregnancyForOwner(backend, OWNER, NOW);

  for (const [role, userId] of Object.entries(companions)) {
    if (!userId) continue;
    const invite = await createInvite(
      backend,
      pregnancyId,
      OWNER,
      role as Exclude<MemberRole, "owner">,
      NOW,
    );
    await acceptInvite(backend, invite.code, userId, NOW);
  }

  return { backend, pregnancyId };
}

const SNAPSHOT = buildSnapshot({
  week: 24,
  dueDate: NOW + 100 * 24 * 60 * 60 * 1000,
  nextAppointmentAt: NOW + 3 * 24 * 60 * 60 * 1000,
  babyName: "Poroto",
  now: NOW,
});

const EXTRAS = {
  weightGrams: 68_400,
  weightAt: NOW,
  kickCount: 11,
  kickAt: NOW,
};

// ---------------------------------------------------------------------------
// The pregnancy, and who is in it
// ---------------------------------------------------------------------------

describe("a pregnancy belongs to exactly one owner", () => {
  it("creates it once and returns the same id afterwards", async () => {
    const backend = memoryBackend();
    const first = await ensurePregnancyForOwner(backend, OWNER, NOW);
    const second = await ensurePregnancyForOwner(backend, OWNER, NOW + 1000);

    expect(second).toBe(first);
    expect(backend.pregnancies.size).toBe(1);
  });

  it("makes the owner a member of her own pregnancy", async () => {
    const { backend, pregnancyId } = await setUp();
    const membership = await liveMembership(backend, OWNER, pregnancyId);

    // Without this row, "who can see this" has to special-case the owner in
    // every query that asks.
    expect(membership).toEqual({ pregnancyId, role: "owner" });
  });

  it("survives losing the read-then-insert race instead of creating a second", async () => {
    // K14: two requests from the same account arriving together both read
    // nothing and both insert. The unique index turns the loser's insert into
    // an error, and the recovery is to re-read what the winner committed.
    const backend = memoryBackend();
    const winner = await ensurePregnancyForOwner(backend, OWNER, NOW);

    const loser = await ensurePregnancyForOwner(backend, OWNER, NOW);

    expect(loser).toBe(winner);
    expect(backend.pregnancies.size).toBe(1);
  });

  it("re-throws a failure that is not the race", async () => {
    const backend = memoryBackend();
    backend.insertPregnancy = async () => {
      throw new Error("connection lost");
    };

    await expect(ensurePregnancyForOwner(backend, OWNER, NOW)).rejects.toThrow(
      "connection lost",
    );
  });

  it("does not treat a non-duplicate error as the race, even if a row exists", async () => {
    // Only DuplicatePregnancyError selects the recovery path. A generic
    // failure must surface rather than be papered over by a re-read.
    const backend = memoryBackend();
    await ensurePregnancyForOwner(backend, OWNER, NOW);
    backend.findPregnancyByOwner = (() => {
      let calls = 0;
      return async () => (calls++ === 0 ? null : "some-pregnancy");
    })();
    backend.insertPregnancy = async () => {
      throw new Error("ER_DUP_ENTRY but not our class");
    };

    await expect(ensurePregnancyForOwner(backend, OWNER, NOW)).rejects.toThrow(
      "ER_DUP_ENTRY but not our class",
    );
  });

  it("gives two owners two separate pregnancies", async () => {
    const backend = memoryBackend();
    const hers = await ensurePregnancyForOwner(backend, OWNER, NOW);
    const theirs = await ensurePregnancyForOwner(backend, "user-other", NOW);

    expect(theirs).not.toBe(hers);
  });
});

// ---------------------------------------------------------------------------
// Invites
// ---------------------------------------------------------------------------

describe("an invite is single-use", () => {
  it("lets the first person in", async () => {
    const { backend, pregnancyId } = await setUp();
    const invite = await createInvite(
      backend,
      pregnancyId,
      OWNER,
      "partner",
      NOW,
    );

    const outcome = await acceptInvite(backend, invite.code, PARTNER, NOW);

    expect(outcome).toEqual({ ok: true, pregnancyId, role: "partner" });
  });

  it("refuses a second person, because the thing behind the link is a pregnancy", async () => {
    const { backend, pregnancyId } = await setUp();
    const invite = await createInvite(
      backend,
      pregnancyId,
      OWNER,
      "partner",
      NOW,
    );
    await acceptInvite(backend, invite.code, PARTNER, NOW);

    // A link forwarded on from a WhatsApp group.
    const second = await acceptInvite(backend, invite.code, STRANGER, NOW + 60);

    expect(second).toEqual({ ok: false, reason: "used" });
    expect(await liveMembership(backend, STRANGER, pregnancyId)).toBeNull();
  });

  it("lets exactly one of two people in when they tap the same link at once", async () => {
    // Both acceptances read the code as unused before either writes. Granting
    // the membership first and stamping the code second let both in; claiming
    // the code first, conditionally, lets one.
    const { backend, pregnancyId } = await setUp();
    const invite = await createInvite(backend, pregnancyId, OWNER, "partner", NOW);

    const [first, second] = await Promise.all([
      acceptInvite(backend, invite.code, PARTNER, NOW + 10),
      acceptInvite(backend, invite.code, STRANGER, NOW + 10),
    ]);

    expect(first).toEqual({ ok: true, pregnancyId, role: "partner" });
    expect(second).toEqual({ ok: false, reason: "used" });
    expect(await liveMembership(backend, STRANGER, pregnancyId)).toBeNull();
    expect(backend.invites.get(invite.code)?.acceptedByUserId).toBe(PARTNER);
  });

  it("hands the code back if the membership write fails after the claim", async () => {
    // Otherwise the code is spent on nobody, and her retry reads as "revoked".
    const { backend, pregnancyId } = await setUp();
    const invite = await createInvite(backend, pregnancyId, OWNER, "partner", NOW);
    const upsert = backend.upsertMembership.bind(backend);
    let failNext = true;
    backend.upsertMembership = async (row) => {
      if (failNext) {
        failNext = false;
        throw new Error("ER_LOCK_DEADLOCK");
      }
      return upsert(row);
    };

    await expect(
      acceptInvite(backend, invite.code, PARTNER, NOW + 10),
    ).rejects.toThrow();
    expect(backend.invites.get(invite.code)?.acceptedAt).toBeNull();

    const retry = await acceptInvite(backend, invite.code, PARTNER, NOW + 20);
    expect(retry).toEqual({ ok: true, pregnancyId, role: "partner" });
  });

  it("lets the SAME person accept twice, which is a re-tap and not a breach", async () => {
    const { backend, pregnancyId } = await setUp();
    const invite = await createInvite(
      backend,
      pregnancyId,
      OWNER,
      "partner",
      NOW,
    );
    await acceptInvite(backend, invite.code, PARTNER, NOW);

    const again = await acceptInvite(backend, invite.code, PARTNER, NOW + 60);

    expect(again).toEqual({ ok: true, pregnancyId, role: "partner" });
  });

  it("does not let a removed member back in with their old link", async () => {
    const { backend, pregnancyId } = await setUp();
    const invite = await createInvite(
      backend,
      pregnancyId,
      OWNER,
      "partner",
      NOW,
    );
    await acceptInvite(backend, invite.code, PARTNER, NOW);
    await revokeMembership(backend, pregnancyId, PARTNER);

    const again = await acceptInvite(backend, invite.code, PARTNER, NOW + 60);

    expect(again).toEqual({ ok: false, reason: "revoked" });
    expect(await liveMembership(backend, PARTNER, pregnancyId)).toBeNull();
  });

  it("un-revokes a removed member on a NEW invite, rather than failing on the index", async () => {
    const { backend, pregnancyId } = await setUp();
    const first = await createInvite(backend, pregnancyId, OWNER, "partner", NOW);
    await acceptInvite(backend, first.code, PARTNER, NOW);
    await revokeMembership(backend, pregnancyId, PARTNER);

    const second = await createInvite(backend, pregnancyId, OWNER, "partner", NOW + 30);
    await acceptInvite(backend, second.code, PARTNER, NOW + 60);

    expect(await liveMembership(backend, PARTNER, pregnancyId)).toEqual({
      pregnancyId,
      role: "partner",
    });
  });

  it("keeps the owner an owner when she taps her own link", async () => {
    const { backend, pregnancyId } = await setUp();
    const invite = await createInvite(backend, pregnancyId, OWNER, "partner", NOW);

    const outcome = await acceptInvite(backend, invite.code, OWNER, NOW + 60);

    expect(outcome).toEqual({ ok: true, pregnancyId, role: "owner" });
    expect(await liveMembership(backend, OWNER, pregnancyId)).toEqual({
      pregnancyId,
      role: "owner",
    });
    // The code is still unused, so her partner can still accept it.
    const partner = await acceptInvite(backend, invite.code, PARTNER, NOW + 90);
    expect(partner).toEqual({ ok: true, pregnancyId, role: "partner" });
  });

  it("expires, because a link in a WhatsApp thread should not work forever", async () => {
    const { backend, pregnancyId } = await setUp();
    const invite = await createInvite(
      backend,
      pregnancyId,
      OWNER,
      "family",
      NOW,
    );

    const late = invite.expiresAt.getTime() + 1;
    expect(await acceptInvite(backend, invite.code, FAMILY, late)).toEqual({
      ok: false,
      reason: "expired",
    });
  });

  it("is still good one millisecond before it expires", async () => {
    const { backend, pregnancyId } = await setUp();
    const invite = await createInvite(
      backend,
      pregnancyId,
      OWNER,
      "family",
      NOW,
    );

    const outcome = await acceptInvite(
      backend,
      invite.code,
      FAMILY,
      invite.expiresAt.getTime() - 1,
    );
    expect(outcome.ok).toBe(true);
  });

  it("reports a code nobody issued as not-found, not as an error", async () => {
    const { backend } = await setUp();
    expect(await acceptInvite(backend, "ZZZZZZZZZZ", STRANGER, NOW)).toEqual({
      ok: false,
      reason: "not-found",
    });
  });

  it("stops working once the owner revokes it", async () => {
    const { backend, pregnancyId } = await setUp();
    const invite = await createInvite(
      backend,
      pregnancyId,
      OWNER,
      "family",
      NOW,
    );

    await revokeInviteCode(backend, pregnancyId, invite.code);

    expect(await acceptInvite(backend, invite.code, FAMILY, NOW)).toEqual({
      ok: false,
      reason: "revoked",
    });
  });

  it("checks revocation before expiry, so a revoked code never reads as merely stale", async () => {
    const { backend, pregnancyId } = await setUp();
    const invite = await createInvite(
      backend,
      pregnancyId,
      OWNER,
      "family",
      NOW,
    );
    await revokeInviteCode(backend, pregnancyId, invite.code);

    const late = invite.expiresAt.getTime() + 1;
    expect(await acceptInvite(backend, invite.code, FAMILY, late)).toEqual({
      ok: false,
      reason: "revoked",
    });
  });

  it("does not let one owner revoke another owner's code", async () => {
    const { backend, pregnancyId } = await setUp();
    const other = await ensurePregnancyForOwner(backend, "user-other", NOW);
    const invite = await createInvite(
      backend,
      pregnancyId,
      OWNER,
      "family",
      NOW,
    );

    await revokeInviteCode(backend, other, invite.code);

    expect((await acceptInvite(backend, invite.code, FAMILY, NOW)).ok).toBe(
      true,
    );
  });

  it("carries the role the owner chose onto the membership", async () => {
    const { backend, pregnancyId } = await setUp();
    const invite = await createInvite(
      backend,
      pregnancyId,
      OWNER,
      "family",
      NOW,
    );
    await acceptInvite(backend, invite.code, FAMILY, NOW);

    expect(await liveMembership(backend, FAMILY, pregnancyId)).toEqual({
      pregnancyId,
      role: "family",
    });
  });
});

// ---------------------------------------------------------------------------
// Revocation
// ---------------------------------------------------------------------------

describe("revoking access is immediate, not eventual", () => {
  it("cuts the snapshot off on the very next read", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS);
    expect(await readSnapshotFor(backend, PARTNER, pregnancyId)).not.toBeNull();

    await revokeMembership(backend, pregnancyId, PARTNER);

    // Null, not an empty snapshot: there is no membership to answer through.
    expect(await readSnapshotFor(backend, PARTNER, pregnancyId)).toBeNull();
  });

  it("drops the snapshot row when the last companion goes", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS);

    await revokeMembership(backend, pregnancyId, PARTNER);

    // E1's argument is that "a companion sees nothing else" holds because the
    // data does not exist, not because a filter hides it. A retained snapshot
    // is that argument's loose end.
    expect(backend.snapshots.size).toBe(0);
  });

  it("keeps the snapshot while somebody else can still see it", async () => {
    const { backend, pregnancyId } = await setUp({
      partner: PARTNER,
      family: FAMILY,
    });
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS);

    await revokeMembership(backend, pregnancyId, PARTNER);

    expect(backend.snapshots.size).toBe(1);
    expect(await readSnapshotFor(backend, FAMILY, pregnancyId)).not.toBeNull();
  });

  it("does not count the owner as a companion", async () => {
    // A pregnancy always has an owner. If she counted, the snapshot would
    // never be dropped and the rule would be dead code.
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS);

    await revokeMembership(backend, pregnancyId, PARTNER);

    expect(backend.snapshots.size).toBe(0);
  });

  it("takes the pregnancy off the revoked member's own list", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    expect(await membershipsOf(backend, PARTNER)).toHaveLength(1);

    await revokeMembership(backend, pregnancyId, PARTNER);

    expect(await membershipsOf(backend, PARTNER)).toEqual([]);
  });

  it("takes them off the owner's guest list", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });

    await revokeMembership(backend, pregnancyId, PARTNER);

    expect((await membersOf(backend, pregnancyId)).map((m) => m.userId)).toEqual(
      [OWNER],
    );
  });

  it("stops a revoked companion cheering, ticking or accompanying", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await revokeMembership(backend, pregnancyId, PARTNER);

    expect(
      await sendCheer(backend, PARTNER, pregnancyId, "fuerza", NOW),
    ).toBeNull();
    expect(
      await setAccompanying(backend, PARTNER, pregnancyId, NOW + 1000),
    ).toBe(false);
    expect(await readTasksFor(backend, PARTNER, pregnancyId)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The snapshot, and K3's two gates
// ---------------------------------------------------------------------------

describe("what a companion may read", () => {
  it("gives a partner the four E1 facts", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS);

    const view = await readSnapshotFor(backend, PARTNER, pregnancyId);

    expect(view?.snapshot).toEqual(SNAPSHOT);
  });

  it("gives a stranger nothing at all", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS);

    expect(await readSnapshotFor(backend, STRANGER, pregnancyId)).toBeNull();
  });

  it("answers with a null snapshot, not null, for a member whose owner never published", async () => {
    // These two are different answers and the difference matters: "you are not
    // allowed" versus "she has not opened the app yet".
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });

    expect(await readSnapshotFor(backend, PARTNER, pregnancyId)).toEqual({
      role: "partner",
      snapshot: null,
      extras: null,
    });
  });

  it("never hands a familiar a partner-level field, whatever the owner turned on", async () => {
    const { backend, pregnancyId } = await setUp({
      partner: PARTNER,
      family: FAMILY,
    });
    await publishSnapshot(
      backend,
      pregnancyId,
      SNAPSHOT,
      { peso: true, pataditas: true, fotos: true },
      EXTRAS,
    );

    const familyView = await readSnapshotFor(backend, FAMILY, pregnancyId);

    // Somebody's aunt does not get their weight because the app could not
    // think of a reason to stop her.
    expect(familyView?.extras).toBeNull();
    expect(familyView?.snapshot).toEqual(SNAPSHOT);
  });

  it("hands the pareja exactly the levels the owner turned on", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await publishSnapshot(
      backend,
      pregnancyId,
      SNAPSHOT,
      { peso: true, pataditas: false, fotos: false },
      EXTRAS,
    );

    const view = await readSnapshotFor(backend, PARTNER, pregnancyId);

    expect(view?.extras).toEqual({
      weightGrams: EXTRAS.weightGrams,
      weightAt: EXTRAS.weightAt,
      kickCount: null,
      kickAt: null,
    });
  });

  it("stores nothing for a level that is off, even when the device sends it", async () => {
    // K3's whole point: an old build, a bug or a hand-rolled request that sends
    // a weight with `peso: false` stores a null, not a value nobody agreed to
    // share. The device applying the levels first is a courtesy; this is the rule.
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });

    await publishSnapshot(
      backend,
      pregnancyId,
      SNAPSHOT,
      SHARING_DEFAULTS,
      EXTRAS,
    );

    expect(backend.snapshots.get(pregnancyId)?.weightGrams).toBeNull();
    expect(backend.snapshots.get(pregnancyId)?.kickCount).toBeNull();
  });

  it("re-applies the levels on the way OUT as well, from the stored flags", async () => {
    // The second of K3's two gates. A row whose flag says "off" must not be
    // served, even if a value somehow sits beside it — which is what makes
    // switching a level off take effect when her device never publishes again.
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await publishSnapshot(
      backend,
      pregnancyId,
      SNAPSHOT,
      { peso: true, pataditas: true, fotos: false },
      EXTRAS,
    );

    const stored = backend.snapshots.get(pregnancyId)!;
    stored.sharePeso = false;

    const view = await readSnapshotFor(backend, PARTNER, pregnancyId);
    expect(view?.extras?.weightGrams).toBeNull();
    expect(view?.extras?.kickCount).toBe(EXTRAS.kickCount);
  });

  it("clears the values in the same write that records a level going off", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await publishSnapshot(
      backend,
      pregnancyId,
      SNAPSHOT,
      { peso: true, pataditas: true, fotos: false },
      EXTRAS,
    );

    await publishSnapshot(
      backend,
      pregnancyId,
      SNAPSHOT,
      SHARING_DEFAULTS,
      EXTRAS,
    );

    const stored = backend.snapshots.get(pregnancyId)!;
    expect(stored.weightGrams).toBeNull();
    expect(stored.weightAt).toBeNull();
    expect(stored.kickCount).toBeNull();
    expect(stored.kickAt).toBeNull();
  });

  it("gives the owner her own snapshot back without extras", async () => {
    // `canSeeSharingLevels` is "the pareja only, ever" — the owner reads her
    // own values from her own device, not from here.
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await publishSnapshot(
      backend,
      pregnancyId,
      SNAPSHOT,
      { peso: true, pataditas: true, fotos: true },
      EXTRAS,
    );

    const view = await readSnapshotFor(backend, OWNER, pregnancyId);

    expect(view?.role).toBe("owner");
    expect(view?.extras).toBeNull();
  });

  it("publishes an empty extras block when the caller passes none", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });

    await publishSnapshot(backend, pregnancyId, SNAPSHOT, {
      peso: true,
      pataditas: true,
      fotos: true,
    });

    expect(backend.snapshots.get(pregnancyId)).toMatchObject(emptyExtras());
  });
});

// ---------------------------------------------------------------------------
// K8 — "yo la acompaño"
// ---------------------------------------------------------------------------

describe("who is coming to the control", () => {
  it("lets a companion say they will be there", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    const at = NOW + 3 * 24 * 60 * 60 * 1000;

    expect(await setAccompanying(backend, PARTNER, pregnancyId, at)).toBe(true);

    const [mine] = await membershipsOf(backend, PARTNER);
    expect(mine?.accompanyingAt).toBe(at);
  });

  it("refuses the owner — she is not accompanying herself", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });

    expect(await setAccompanying(backend, OWNER, pregnancyId, NOW)).toBe(false);
  });

  it("refuses a stranger", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });

    expect(await setAccompanying(backend, STRANGER, pregnancyId, NOW)).toBe(
      false,
    );
  });

  it("clears with null", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await setAccompanying(backend, PARTNER, pregnancyId, NOW + 1000);

    await setAccompanying(backend, PARTNER, pregnancyId, null);

    const [mine] = await membershipsOf(backend, PARTNER);
    expect(mine?.accompanyingAt).toBeNull();
  });

  it("shows the owner who is coming, by role, and never a name she was not given", async () => {
    const { backend, pregnancyId } = await setUp({
      partner: PARTNER,
      family: FAMILY,
    });
    const at = NOW + 1000;
    await setAccompanying(backend, PARTNER, pregnancyId, at);

    const members = await membersOf(backend, pregnancyId);

    expect(
      members.find((m) => m.role === "partner")?.accompanyingAt,
    ).toBe(at);
    expect(members.find((m) => m.role === "family")?.accompanyingAt).toBeNull();
    // E1 never shared names between members and K8 does not start.
    for (const member of members) {
      expect(Object.keys(member).sort()).toEqual([
        "accompanyingAt",
        "createdAt",
        "role",
        "userId",
      ]);
    }
  });

  it("does not leak one companion's answer to another", async () => {
    // A companion does not get the guest list; `membershipsOf` is their row and
    // nobody else's.
    const { backend, pregnancyId } = await setUp({
      partner: PARTNER,
      family: FAMILY,
    });
    await setAccompanying(backend, PARTNER, pregnancyId, NOW + 1000);

    const theirs = await membershipsOf(backend, FAMILY);

    expect(theirs).toEqual([
      { pregnancyId, role: "family", accompanyingAt: null },
    ]);
  });
});

// ---------------------------------------------------------------------------
// K2 — shared checklist items
// ---------------------------------------------------------------------------

describe("the shared checklist", () => {
  const ITEM = "bolso-carnet";

  it("shows an assigned item to the pareja", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await assignTask(backend, pregnancyId, ITEM, NOW);

    expect(await readTasksFor(backend, PARTNER, pregnancyId)).toEqual([
      { itemKey: ITEM, doneAt: null, updatedAt: NOW },
    ]);
  });

  it("shows the owner her own list", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await assignTask(backend, pregnancyId, ITEM, NOW);

    expect(await readTasksFor(backend, OWNER, pregnancyId)).toHaveLength(1);
  });

  it("gives a familiar null, not an empty list", async () => {
    const { backend, pregnancyId } = await setUp({ family: FAMILY });
    await assignTask(backend, pregnancyId, ITEM, NOW);

    // "There is nothing assigned" is itself an answer, and a family member is
    // not entitled to it.
    expect(await readTasksFor(backend, FAMILY, pregnancyId)).toBeNull();
  });

  it("gives a stranger null", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });

    expect(await readTasksFor(backend, STRANGER, pregnancyId)).toBeNull();
  });

  it("treats assigning twice as the same assignment", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await assignTask(backend, pregnancyId, ITEM, NOW);

    await assignTask(backend, pregnancyId, ITEM, NOW + 5000);

    const tasks = await readTasksFor(backend, PARTNER, pregnancyId);
    expect(tasks).toHaveLength(1);
    expect(tasks?.[0]?.updatedAt).toBe(NOW + 5000);
  });

  it("does not un-do the pareja's work when the owner re-taps it", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await assignTask(backend, pregnancyId, ITEM, NOW);
    await setTaskDone(backend, pregnancyId, ITEM, true, NOW + 1000);

    await assignTask(backend, pregnancyId, ITEM, NOW + 2000);

    const tasks = await readTasksFor(backend, PARTNER, pregnancyId);
    expect(tasks?.[0]?.doneAt).toBe(NOW + 1000);
  });

  it("ticks and un-ticks", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await assignTask(backend, pregnancyId, ITEM, NOW);

    await setTaskDone(backend, pregnancyId, ITEM, true, NOW + 1000);
    expect(
      (await readTasksFor(backend, PARTNER, pregnancyId))?.[0]?.doneAt,
    ).toBe(NOW + 1000);

    await setTaskDone(backend, pregnancyId, ITEM, false, NOW + 2000);
    expect(
      (await readTasksFor(backend, PARTNER, pregnancyId))?.[0]?.doneAt,
    ).toBeNull();
  });

  it("creates nothing when an unassigned key is ticked", async () => {
    // The update is scoped to (pregnancy, item), so a key the owner never
    // assigned matches no row rather than becoming an assignment she did not make.
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });

    await setTaskDone(backend, pregnancyId, "bolso-ropa", true, NOW);

    expect(await readTasksFor(backend, PARTNER, pregnancyId)).toEqual([]);
  });

  it("takes an item back off the list", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await assignTask(backend, pregnancyId, ITEM, NOW);

    await unassignTask(backend, pregnancyId, ITEM);

    expect(await readTasksFor(backend, PARTNER, pregnancyId)).toEqual([]);
  });

  it("keeps one pregnancy's list out of another's", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    const other = await ensurePregnancyForOwner(backend, "user-other", NOW);
    await assignTask(backend, other, ITEM, NOW);

    expect(await readTasksFor(backend, PARTNER, pregnancyId)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// K2 — ánimos
// ---------------------------------------------------------------------------

describe("ánimos", () => {
  it("reaches the owner, and names her so the route can poke her", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });

    expect(await sendCheer(backend, PARTNER, pregnancyId, "fuerza", NOW)).toBe(
      OWNER,
    );
  });

  it("refuses the owner cheering herself", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });

    expect(
      await sendCheer(backend, OWNER, pregnancyId, "fuerza", NOW),
    ).toBeNull();
    expect(backend.cheers).toEqual([]);
  });

  it("refuses a stranger", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });

    expect(
      await sendCheer(backend, STRANGER, pregnancyId, "fuerza", NOW),
    ).toBeNull();
  });

  it("lets a familiar cheer — this is the one thing both companion roles do", async () => {
    const { backend, pregnancyId } = await setUp({ family: FAMILY });

    expect(await sendCheer(backend, FAMILY, pregnancyId, "fuerza", NOW)).toBe(
      OWNER,
    );
  });

  it("shows the owner her inbox, newest first", async () => {
    const { backend, pregnancyId } = await setUp({
      partner: PARTNER,
      family: FAMILY,
    });
    await sendCheer(backend, PARTNER, pregnancyId, "fuerza", NOW);
    await sendCheer(backend, FAMILY, pregnancyId, "abrazo", NOW + 1000);

    const inbox = await readCheersFor(backend, OWNER, pregnancyId);

    expect(inbox?.map((c) => c.cheerId)).toEqual(["abrazo", "fuerza"]);
  });

  it("gives a companion null — who else has been cheering is not their business", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await sendCheer(backend, PARTNER, pregnancyId, "fuerza", NOW);

    expect(await readCheersFor(backend, PARTNER, pregnancyId)).toBeNull();
  });

  it("pages at CHEER_PAGE_SIZE, because a home screen is not an inbox", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    for (let i = 0; i < CHEER_PAGE_SIZE + 10; i += 1) {
      await sendCheer(backend, PARTNER, pregnancyId, "fuerza", NOW + i);
    }

    const inbox = await readCheersFor(backend, OWNER, pregnancyId);

    expect(inbox).toHaveLength(CHEER_PAGE_SIZE);
    // The newest ones, not the first fifty she ever got.
    expect(inbox?.[0]?.createdAt).toBe(NOW + CHEER_PAGE_SIZE + 9);
  });

  it("marks everything unseen as seen, once", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await sendCheer(backend, PARTNER, pregnancyId, "fuerza", NOW);
    await sendCheer(backend, PARTNER, pregnancyId, "abrazo", NOW + 1);

    await markCheersSeen(backend, pregnancyId, NOW + 5000);

    const inbox = await readCheersFor(backend, OWNER, pregnancyId);
    expect(inbox?.every((c) => c.seenAt === NOW + 5000)).toBe(true);
  });

  it("does not re-stamp a cheer that was already seen", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await sendCheer(backend, PARTNER, pregnancyId, "fuerza", NOW);
    await markCheersSeen(backend, pregnancyId, NOW + 1000);
    await sendCheer(backend, PARTNER, pregnancyId, "abrazo", NOW + 2000);

    await markCheersSeen(backend, pregnancyId, NOW + 3000);

    const inbox = await readCheersFor(backend, OWNER, pregnancyId);
    expect(inbox?.find((c) => c.cheerId === "fuerza")?.seenAt).toBe(NOW + 1000);
    expect(inbox?.find((c) => c.cheerId === "abrazo")?.seenAt).toBe(NOW + 3000);
  });

  it("keeps one pregnancy's ánimos out of another's", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    const other = await ensurePregnancyForOwner(backend, "user-other", NOW);
    await sendCheer(backend, PARTNER, pregnancyId, "fuerza", NOW);

    expect(await readCheersFor(backend, "user-other", other)).toEqual([]);
  });

  it("does not send a cheer into a pregnancy that does not exist", async () => {
    const { backend } = await setUp({ partner: PARTNER });

    expect(
      await sendCheer(backend, PARTNER, "no-such-pregnancy", "fuerza", NOW),
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The cut itself
// ---------------------------------------------------------------------------

describe("recognising MySQL's duplicate-key error", () => {
  it("finds it on the error or anywhere along the cause chain", () => {
    expect(isMysqlDuplicateEntry({ code: "ER_DUP_ENTRY", errno: 1062 })).toBe(true);
    expect(isMysqlDuplicateEntry({ errno: 1062 })).toBe(true);
    // Drizzle's DrizzleQueryError keeps the driver error on `.cause`.
    expect(
      isMysqlDuplicateEntry(
        Object.assign(new Error("Failed query"), { cause: { code: "ER_DUP_ENTRY" } }),
      ),
    ).toBe(true);
  });

  it("does not match other failures", () => {
    expect(isMysqlDuplicateEntry(new Error("connection lost"))).toBe(false);
    expect(isMysqlDuplicateEntry({ code: "ECONNRESET", errno: -104 })).toBe(false);
    expect(isMysqlDuplicateEntry(null)).toBe(false);
    expect(isMysqlDuplicateEntry("ER_DUP_ENTRY")).toBe(false);
  });
});

describe("the rules do not reach around the backend", () => {
  it("leaves sharingBackend.ts as the only server module querying these tables", () => {
    // The same discipline as `admin.test.ts`'s privacy scan. Everything above
    // asserts what the rules decide; none of it would notice a shortcut that
    // went straight to Drizzle, because such a shortcut would simply not be
    // exercised by a Map. This would.
    const serverDir = join(process.cwd(), "lib", "server");
    const SHARING_TABLES = [
      "pregnancies",
      "pregnancyMembers",
      "invites",
      "companionSnapshots",
      "companionTasks",
      "companionCheers",
    ];
    /**
     * Everything else that may touch these tables, and why.
     *
     * The list is the point: it is short, every entry is a surface that is not
     * family sharing, and each one has its own test for what it may show. A
     * fourth entry appearing here without an argument beside it is the review
     * this test exists to force — "sharing, but read directly" is exactly the
     * shortcut that would take the rules above out of the tests without failing
     * any of them.
     */
    const ALLOWED = new Map([
      ["sharingBackend.ts", "is the backend"],
      [
        "account.ts",
        "deletes across every table in the schema by design — TABLE_DISPOSITION, " +
          "which account.test.ts holds to the whole schema",
      ],
      [
        "admin.ts",
        "the I-series admin views: metadata about a membership, never a snapshot " +
          "(adminMetrics.test.ts and admin.test.ts scan for the fields)",
      ],
      ["adminMetrics.ts", "aggregate counts only — no row, no id, no name"],
      ["support.ts", "U6's support console: who can see whose pregnancy, as metadata"],
      [
        "supportBackend.ts",
        "W5: the storage half of support.ts's own two membership queries " +
          "(I1/U6) — still metadata only, moved behind an interface the same " +
          "way sharingBackend.ts moved sharing's",
      ],
    ]);

    const offenders: string[] = [];
    for (const file of readdirSync(serverDir)) {
      if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
      if (ALLOWED.has(file)) continue;
      const source = readFileSync(join(serverDir, file), "utf8");
      const imports = source.match(/import\s*\{[^}]*\}\s*from\s*"\.\/schema"/s);
      if (!imports) continue;
      for (const table of SHARING_TABLES) {
        if (new RegExp(`\\b${table}\\b`).test(imports[0])) {
          offenders.push(`${file} imports ${table}`);
        }
      }
    }

    expect(offenders, offenders.join("\n")).toEqual([]);
  });

  it("keeps sharing.ts free of Drizzle entirely", () => {
    const source = readFileSync(
      join(process.cwd(), "lib", "server", "sharing.ts"),
      "utf8",
    );
    expect(source).not.toContain("drizzle-orm");
    expect(source).not.toContain('from "./schema"');
  });
});

// ---------------------------------------------------------------------------
// Piece 0.13 — "Pausar el seguimiento"
// ---------------------------------------------------------------------------

describe("while the owner has paused tracking", () => {
  const NEUTRAL_KEYS = [...PAUSED_SNAPSHOT_FIELDS].sort();

  it("serves partner and family only the neutral state — exact key set, every value null", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER, family: FAMILY });
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, { peso: true, pataditas: true, fotos: true }, EXTRAS);
    await publishSnapshot(backend, pregnancyId, { ...SNAPSHOT, updatedAt: NOW + 5 }, SHARING_DEFAULTS, emptyExtras(), true);

    for (const companion of [PARTNER, FAMILY]) {
      const view = await readSnapshotFor(backend, companion, pregnancyId);
      expect(Object.keys(view!.snapshot!).sort()).toEqual(NEUTRAL_KEYS);
      expect(view!.snapshot).toEqual(pausedSnapshot(NOW + 5));
      expect(view!.extras).toBeNull();
    }
  });

  it("stores no week-by-week value at all, whatever the paused publish carried", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, { peso: true, pataditas: true, fotos: true }, EXTRAS, true);

    const row = backend.snapshots.get(pregnancyId)!;
    expect(row.week).toBe(PAUSED_WEEK_SENTINEL);
    for (const key of ["dueDate", "nextAppointmentAt", "babyName", "weightGrams", "weightAt", "kickCount", "kickAt"] as const) {
      expect(row[key], key).toBeNull();
    }
    expect([row.sharePeso, row.sharePataditas, row.shareFotos]).toEqual([false, false, false]);
  });

  it("an old companion client (no new fields read) sees no week, due date or control", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS, emptyExtras(), true);

    // What a pre-pause build reads off the same answer.
    const old = (await readSnapshotFor(backend, PARTNER, pregnancyId))!.snapshot as {
      week: number | null; dueDate: number | null; nextAppointmentAt: number | null; babyName: string | null;
    };
    expect([old.week, old.dueDate, old.nextAppointmentAt, old.babyName]).toEqual([null, null, null, null]);
  });

  it("is not lifted by a publish that does not say (an older app on her other phone)", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS, emptyExtras(), true);

    await publishSnapshot(backend, pregnancyId, { ...SNAPSHOT, week: 25 }, SHARING_DEFAULTS);

    expect((await readSnapshotFor(backend, PARTNER, pregnancyId))!.snapshot).toEqual(pausedSnapshot(NOW));
    expect(await isTrackingPausedFor(backend, pregnancyId)).toBe(true);
  });

  it("resumes on an explicit unpaused publish, and the snapshot is the ordinary one again", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS, emptyExtras(), true);

    await publishSnapshot(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS, emptyExtras(), false);

    const view = await readSnapshotFor(backend, PARTNER, pregnancyId);
    expect(view!.snapshot).toEqual(SNAPSHOT);
    expect(view!.snapshot).not.toHaveProperty("paused");
    expect(await isTrackingPausedFor(backend, pregnancyId)).toBe(false);
  });

  it("leaves an unpaused publish exactly as before (no `paused` key, same values)", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS, emptyExtras(), false);
    expect((await readSnapshotFor(backend, PARTNER, pregnancyId))!.snapshot).toEqual(SNAPSHOT);
    expect(await isTrackingPausedFor(backend, pregnancyId)).toBe(false);
  });

  it("still gives a stranger nothing", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS, emptyExtras(), true);
    expect(await readSnapshotFor(backend, STRANGER, pregnancyId)).toBeNull();
  });
});

describe("piece 0.13 — who may lift a pause", () => {
  it("an ordinary publish from a stale phone (no pause flag) does not lift it", async () => {
    const { backend, pregnancyId } = await setUp({ family: FAMILY });
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS, emptyExtras(), true);
    await publishSnapshot(backend, pregnancyId, { ...SNAPSHOT, week: 26 }, SHARING_DEFAULTS, emptyExtras(), undefined);
    expect((await readSnapshotFor(backend, FAMILY, pregnancyId))!.snapshot).toEqual(pausedSnapshot(NOW));
  });

  it("an explicit resume lifts it, and the family sees the week again", async () => {
    const { backend, pregnancyId } = await setUp({ family: FAMILY });
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS, emptyExtras(), true);
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS, emptyExtras(), false);
    // The next ordinary publish keeps advancing.
    await publishSnapshot(backend, pregnancyId, { ...SNAPSHOT, week: 25 }, SHARING_DEFAULTS);
    expect((await readSnapshotFor(backend, FAMILY, pregnancyId))!.snapshot?.week).toBe(25);
  });
});

describe("piece 0.13 — a resume lifts only the pause it saw", () => {
  const P1 = NOW - 10_000;
  const P2 = NOW - 1_000;

  it("(1) B saw pause 1 and its resume; A pauses again; B's stale resume leaves it paused", async () => {
    const { backend, pregnancyId } = await setUp({ family: FAMILY });
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS, emptyExtras(), true, P1);
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS, emptyExtras(), false, P1);
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS, emptyExtras(), true, P2);

    // B reconnects before syncing pause 2 and publishes its resume of pause 1.
    await publishSnapshot(backend, pregnancyId, { ...SNAPSHOT, week: 30 }, SHARING_DEFAULTS, emptyExtras(), false, P1);
    expect((await readSnapshotFor(backend, FAMILY, pregnancyId))!.snapshot).toEqual(pausedSnapshot(NOW));
    // …and an ordinary publish from it does nothing either.
    await publishSnapshot(backend, pregnancyId, { ...SNAPSHOT, week: 30 }, SHARING_DEFAULTS);
    expect(await isTrackingPausedFor(backend, pregnancyId)).toBe(true);
  });

  it("(2)/(3) a resume of the stored pause lifts it, and the family sees the week on the next publish", async () => {
    const { backend, pregnancyId } = await setUp({ family: FAMILY });
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS, emptyExtras(), true, P2);
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS, emptyExtras(), false, P2);
    await publishSnapshot(backend, pregnancyId, { ...SNAPSHOT, week: 25 }, SHARING_DEFAULTS);
    expect((await readSnapshotFor(backend, FAMILY, pregnancyId))!.snapshot?.week).toBe(25);
  });

  it("(5) two phones pausing together keep the later pause; a resume of it lifts, one of the earlier does not", async () => {
    const { backend, pregnancyId } = await setUp({ family: FAMILY });
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS, emptyExtras(), true, P2);
    // The other phone's earlier pause arrives second: it must not replace P2.
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS, emptyExtras(), true, P1);
    expect(backend.snapshots.get(pregnancyId)!.dueDate).toBe(P2);
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS, emptyExtras(), false, P1);
    expect(await isTrackingPausedFor(backend, pregnancyId)).toBe(true);
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS, emptyExtras(), false, P2);
    expect(await isTrackingPausedFor(backend, pregnancyId)).toBe(false);
  });

  it("(4) a resume without an identity lifts only a pause stored without one", async () => {
    const { backend, pregnancyId } = await setUp({ family: FAMILY });
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS, emptyExtras(), true, P2);
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS, emptyExtras(), false);
    expect(await isTrackingPausedFor(backend, pregnancyId)).toBe(true);

    const other = await setUp({ family: FAMILY });
    await publishSnapshot(other.backend, other.pregnancyId, SNAPSHOT, SHARING_DEFAULTS, emptyExtras(), true);
    await publishSnapshot(other.backend, other.pregnancyId, SNAPSHOT, SHARING_DEFAULTS, emptyExtras(), false);
    expect(await isTrackingPausedFor(other.backend, other.pregnancyId)).toBe(false);
  });

  it("never shows the pause identity to a companion (neutral key set and values unchanged)", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS, emptyExtras(), true, P2);
    const view = await readSnapshotFor(backend, PARTNER, pregnancyId);
    expect(view!.snapshot).toEqual(pausedSnapshot(NOW));
    expect(JSON.stringify(view)).not.toContain(String(P2));
  });
});
