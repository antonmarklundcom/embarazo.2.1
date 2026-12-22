import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import {
  CHEER_PAGE_SIZE,
  acceptInvite,
  changeSharingLevels,
  findInviteByCode,
  inviteCodeDigest,
  readSharingAuthority,
  readFieldChoices,
  setFieldChoice,
  revokeInviteById,
  assignTask,
  createInvite,
  ensurePregnancyForOwner,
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
import { buildSnapshot, emptySnapshot, type MemberRole } from "@/lib/sharing/fields";
import { SHARING_DEFAULTS, emptyExtras, type SharedExtras, type SharingPreferences } from "@/lib/sharing/levels";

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

interface MemoryPregnancy {
  id: string;
  ownerUserId: string;
  revision: number;
  sharePeso: boolean;
  sharePataditas: boolean;
  shareFotos: boolean;
}

function memoryBackend(): SharingBackend & {
  pregnancies: Map<string, MemoryPregnancy>;
  members: Map<string, MemoryRow>;
  invites: Map<string, StoredInvite>;
  /** 0.7: rows the pre-0.7 code inserted after the backfill (plain code, no digest). */
  legacy: Map<string, Omit<StoredInvite, "codeDigest" | "publicId">>;
  /** 0.7: what went into the primary-key column, per digest. */
  surrogates: Map<string, string>;
  snapshots: Map<string, StoredSnapshot>;
  tasks: Map<string, StoredTask & { pregnancyId: string }>;
  cheers: (StoredCheer & { pregnancyId: string; fromUserId: string })[];
} {
  const pregnancies = new Map<string, MemoryPregnancy>();
  const members = new Map<string, MemoryRow>();
  const invites = new Map<string, StoredInvite>();
  const legacy = new Map<string, Omit<StoredInvite, "codeDigest" | "publicId">>();
  const surrogates = new Map<string, string>();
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
    legacy,
    surrogates,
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
      // 0.7: the columns' defaults — revision 0, nothing shared.
      pregnancies.set(row.id, { id: row.id, ownerUserId: row.ownerUserId, revision: 0, sharePeso: false, sharePataditas: false, shareFotos: false });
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

    // 0.7: keyed by digest, exactly as the SQL looks invitations up. `legacy`
    // holds rows the pre-0.7 code inserted (plain code, no digest).
    async insertInvite(row) {
      surrogates.set(row.codeDigest, row.code);
      invites.set(row.codeDigest, {
        codeDigest: row.codeDigest,
        publicId: row.publicId,
        pregnancyId: row.pregnancyId,
        role: row.role,
        expiresAt: row.expiresAt,
        acceptedAt: null,
        acceptedByUserId: null,
        revokedAt: null,
      });
    },

    async findInvite(codeDigest) {
      const row = invites.get(codeDigest);
      return row ? { ...row } : null;
    },

    async adoptLegacyInvite(code, codeDigest, publicId, pregnancyId) {
      const row = legacy.get(code);
      if (!row) return false;
      // Fix round 1 (finding 9): scoped like the UPDATE's WHERE.
      if (pregnancyId !== undefined && row.pregnancyId !== pregnancyId) return false;
      legacy.delete(code);
      invites.set(codeDigest, { ...row, codeDigest, publicId });
      return true;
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

    async revokeInvite(pregnancyId, key, at) {
      const row = "codeDigest" in key
        ? invites.get(key.codeDigest)
        : [...invites.values()].find((value) => value.publicId === key.publicId);
      // Scoped to the pregnancy, so one owner cannot revoke another's code.
      if (row && row.pregnancyId === pregnancyId) row.revokedAt = at;
    },

    async findSharingAuthority(pregnancyId) {
      const row = pregnancies.get(pregnancyId);
      return row ? { revision: row.revision, sharePeso: row.sharePeso, sharePataditas: row.sharePataditas, shareFotos: row.shareFotos } : null;
    },

    async writeSharingAuthority(pregnancyId, expectedRevision, levels) {
      const row = pregnancies.get(pregnancyId);
      if (!row || row.revision !== expectedRevision) return false;
      Object.assign(row, levels, { revision: row.revision + 1 });
      return true;
    },

    async projectSnapshotLevels(pregnancyId, levels) {
      const row = snapshots.get(pregnancyId);
      if (!row) return;
      Object.assign(row, levels);
      if (!levels.sharePeso) Object.assign(row, { weightGrams: null, weightAt: null });
      if (!levels.sharePataditas) Object.assign(row, { kickCount: null, kickAt: null });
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

/**
 * 0.7: levels are no longer carried by a publish. What the older tests below
 * meant by "publish with these levels" is now: change the levels from the
 * current revision (the explicit action), then publish with the new revision.
 */
async function publishWithLevels(
  backend: SharingBackend,
  pregnancyId: string,
  snapshot: Parameters<typeof publishSnapshot>[2],
  levels: SharingPreferences,
  extras?: SharedExtras,
) {
  const { revision } = await readSharingAuthority(backend, pregnancyId);
  const change = await changeSharingLevels(backend, pregnancyId, revision, levels);
  if (!change.ok) throw new Error("unexpected revision conflict");
  const outcome = await publishSnapshot(backend, pregnancyId, snapshot, change.sharing.revision, extras);
  if (!outcome.ok) throw new Error("unexpected revision conflict");
}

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
// Plan 2.9 — the nickname and the control date can be left out
// ---------------------------------------------------------------------------

describe("plan 2.9 — a field she left out is not shared, whoever publishes it", () => {
  const both = async () => {
    const setup = await setUp({ partner: PARTNER, family: FAMILY });
    await publishSnapshot(setup.backend, setup.pregnancyId, SNAPSHOT, 0);
    return setup;
  };
  const seenBy = async (backend: Backend, pregnancyId: string, user: string) =>
    (await readSnapshotFor(backend, user, pregnancyId))?.snapshot;

  it("with no choice stored, both are shared as before", async () => {
    const { backend, pregnancyId } = await both();
    expect(await readFieldChoices(backend, pregnancyId)).toEqual({ babyName: true, nextAppointmentAt: true, birth: false });
    for (const user of [PARTNER, FAMILY]) expect(await seenBy(backend, pregnancyId, user)).toEqual(SNAPSHOT);
  });

  it.each([
    ["babyName", "nextAppointmentAt"],
    ["nextAppointmentAt", "babyName"],
  ] as const)("leaving %s out clears it at once for pareja and family; %s stays", async (field, other) => {
    const { backend, pregnancyId } = await both();
    await setFieldChoice(backend, pregnancyId, field, false, NOW);
    expect(backend.snapshots.get(pregnancyId)?.[field]).toBeNull();
    for (const user of [PARTNER, FAMILY]) {
      expect(await seenBy(backend, pregnancyId, user)).toEqual({ ...SNAPSHOT, [field]: null });
      expect((await seenBy(backend, pregnancyId, user))?.[other]).toBe(SNAPSHOT[other]);
    }
  });

  it("an old installed app (no revision) and a current one both fail to bring it back", async () => {
    const { backend, pregnancyId } = await both();
    await setFieldChoice(backend, pregnancyId, "babyName", false, NOW);
    for (const revision of [undefined, 0]) {
      expect((await publishSnapshot(backend, pregnancyId, SNAPSHOT, revision)).ok).toBe(true);
      expect(backend.snapshots.get(pregnancyId)?.babyName).toBeNull();
      expect((await seenBy(backend, pregnancyId, PARTNER))?.babyName).toBeNull();
      // The rest of an old app's publish still works.
      expect((await seenBy(backend, pregnancyId, PARTNER))?.week).toBe(24);
    }
  });

  it("a value that reached the row anyway (an older server) is still not served", async () => {
    const { backend, pregnancyId } = await both();
    await setFieldChoice(backend, pregnancyId, "babyName", false, NOW);
    backend.snapshots.get(pregnancyId)!.babyName = "Poroto";
    expect((await seenBy(backend, pregnancyId, FAMILY))?.babyName).toBeNull();
  });

  it("sharing it again shows nothing until her phone publishes", async () => {
    const { backend, pregnancyId } = await both();
    await setFieldChoice(backend, pregnancyId, "babyName", false, NOW);
    expect(await setFieldChoice(backend, pregnancyId, "babyName", true, NOW)).toEqual({ babyName: true, nextAppointmentAt: true, birth: false });
    expect((await seenBy(backend, pregnancyId, PARTNER))?.babyName).toBeNull();
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, 0);
    expect((await seenBy(backend, pregnancyId, PARTNER))?.babyName).toBe("Poroto");
  });

  it("the choice outlives the last companion: a new invitation starts from it", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await setFieldChoice(backend, pregnancyId, "nextAppointmentAt", false, NOW);
    await revokeMembership(backend, pregnancyId, PARTNER);
    const invite = await createInvite(backend, pregnancyId, OWNER, "family", NOW);
    await acceptInvite(backend, invite.code, FAMILY, NOW);
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, 0);
    expect((await seenBy(backend, pregnancyId, FAMILY))?.nextAppointmentAt).toBeNull();
  });

  it("nobody's task list shows it, and assigning or ticking a task does not touch it", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await setFieldChoice(backend, pregnancyId, "babyName", false, NOW);
    await assignTask(backend, pregnancyId, "bolso-carne", NOW);
    for (const user of [OWNER, PARTNER]) {
      expect((await readTasksFor(backend, user, pregnancyId))?.map((task) => task.itemKey)).toEqual(["bolso-carne"]);
    }
    await unassignTask(backend, pregnancyId, "bolso-carne");
    expect((await readFieldChoices(backend, pregnancyId)).babyName).toBe(false);
  });

  it("when the choices cannot be read, nothing is served and nothing is stored", async () => {
    const { backend, pregnancyId } = await both();
    const broken = { ...backend, tasksOf: async () => { throw new Error("connection lost"); } } as Backend;
    await expect(readSnapshotFor(broken, PARTNER, pregnancyId)).rejects.toThrow("connection lost");
    await expect(publishSnapshot(broken, pregnancyId, { ...SNAPSHOT, week: 25 }, 0)).rejects.toThrow("connection lost");
    expect(backend.snapshots.get(pregnancyId)?.week).toBe(24);
  });
});

// ---------------------------------------------------------------------------
// Plan 2.2 — the family learns the baby was born, only when she says so
// ---------------------------------------------------------------------------

describe("plan 2.2 — a birth reaches companions only with her yes", () => {
  const BORN = buildSnapshot({ week: 40, dueDate: 1, nextAppointmentAt: 2, babyName: "Poroto", babyAgeWeeks: 3, now: NOW });
  const NOTHING = emptySnapshot(NOW);
  const pregnant = async () => {
    const setup = await setUp({ partner: PARTNER, family: FAMILY });
    await publishWithLevels(setup.backend, setup.pregnancyId, SNAPSHOT, ON, EXTRAS); // revision 1, weight and kicks on
    return setup;
  };
  const told = async () => {
    const setup = await pregnant();
    await setFieldChoice(setup.backend, setup.pregnancyId, "birth", true, NOW);
    await publishSnapshot(setup.backend, setup.pregnancyId, BORN, 1, EXTRAS, undefined, "born");
    return setup;
  };
  const seen = async (backend: Backend, pregnancyId: string, user: string) => (await readSnapshotFor(backend, user, pregnancyId))!;

  it("without her yes nothing is stored: companions keep what they had", async () => {
    const { backend, pregnancyId } = await pregnant();
    expect(await publishSnapshot(backend, pregnancyId, BORN, 1, EXTRAS, undefined, "born")).toMatchObject({ ok: true, kept: true });
    for (const user of [PARTNER, FAMILY]) expect((await seen(backend, pregnancyId, user)).snapshot).toEqual(SNAPSHOT);
  });

  it("with it, both see born, the age in weeks and the nickname, and nothing about the pregnancy", async () => {
    const { backend, pregnancyId } = await told();
    for (const user of [PARTNER, FAMILY]) expect((await seen(backend, pregnancyId, user)).snapshot).toEqual(BORN);
    expect(BORN).toMatchObject({ week: null, dueDate: null, nextAppointmentAt: null, born: true, babyAgeWeeks: 3 });
    // Weight and kicks were a yes for the pregnancy; the levels are still on.
    expect((await seen(backend, pregnancyId, PARTNER)).extras).toEqual(emptyExtras());
    expect(backend.snapshots.get(pregnancyId)).toMatchObject({ sharePeso: true, weightGrams: null, kickCount: null, dueDate: null, nextAppointmentAt: null });
    expect((await seen(backend, pregnancyId, FAMILY)).extras).toBeNull();
  });

  it("an old installed app, or a phone that has not synced, cannot bring the pregnancy back", async () => {
    const { backend, pregnancyId } = await told();
    for (const revision of [undefined, 1]) {
      expect(await publishSnapshot(backend, pregnancyId, SNAPSHOT, revision, EXTRAS)).toMatchObject({ ok: true, kept: true });
      expect((await seen(backend, pregnancyId, FAMILY)).snapshot).toEqual(BORN);
    }
  });

  it("an old app's level switch-off still works then", async () => {
    const { backend, pregnancyId } = await told();
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, undefined, emptyExtras(), { ...ON, peso: false });
    expect((await readSharingAuthority(backend, pregnancyId)).levels.peso).toBe(false);
  });

  it("undone on purpose: back to the week, and a later birth asks her again", async () => {
    const { backend, pregnancyId } = await told();
    expect(await publishSnapshot(backend, pregnancyId, SNAPSHOT, 1, EXTRAS, undefined, "pregnancy")).toEqual({
      ok: true, sharing: { revision: 1, levels: ON },
    });
    expect((await seen(backend, pregnancyId, FAMILY)).snapshot).toEqual(SNAPSHOT);
    expect((await readFieldChoices(backend, pregnancyId)).birth).toBe(false);
    await publishSnapshot(backend, pregnancyId, BORN, 1, EXTRAS, undefined, "born");
    expect((await seen(backend, pregnancyId, FAMILY)).snapshot).toEqual(SNAPSHOT);
  });

  it("taken back: companions are served nothing at once, and an old app does not refill it", async () => {
    const { backend, pregnancyId } = await told();
    await setFieldChoice(backend, pregnancyId, "birth", false, NOW);
    for (const user of [PARTNER, FAMILY]) expect((await seen(backend, pregnancyId, user)).snapshot).toEqual(NOTHING);
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, undefined);
    expect((await seen(backend, pregnancyId, FAMILY)).snapshot).toEqual(NOTHING);
    // Saying yes again shows nothing until her phone publishes.
    await setFieldChoice(backend, pregnancyId, "birth", true, NOW);
    expect((await seen(backend, pregnancyId, FAMILY)).snapshot).toEqual(NOTHING);
    await publishSnapshot(backend, pregnancyId, BORN, 1, emptyExtras(), undefined, "born");
    expect((await seen(backend, pregnancyId, FAMILY)).snapshot).toEqual(BORN);
  });

  it("after the last companion left, an old app cannot show a new one a pregnancy week", async () => {
    const { backend, pregnancyId } = await told();
    await revokeMembership(backend, pregnancyId, PARTNER);
    await revokeMembership(backend, pregnancyId, FAMILY);
    expect(backend.snapshots.has(pregnancyId)).toBe(false);
    const invite = await createInvite(backend, pregnancyId, OWNER, "family", NOW);
    await acceptInvite(backend, invite.code, FAMILY, NOW);
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, undefined);
    expect((await seen(backend, pregnancyId, FAMILY)).snapshot).toBeNull();
  });

  it("a born row without a stored yes, or a value nobody writes, serves nothing", async () => {
    const { backend, pregnancyId } = await told();
    await backend.deleteTask(pregnancyId, "#share:birth");
    expect((await seen(backend, pregnancyId, FAMILY)).snapshot).toEqual(NOTHING);
    await setFieldChoice(backend, pregnancyId, "birth", true, NOW);
    for (const week of [-3, 0, 46, 999, 1261, 5000]) {
      backend.snapshots.get(pregnancyId)!.week = week;
      expect((await seen(backend, pregnancyId, PARTNER)).snapshot, String(week)).toEqual(NOTHING);
    }
  });
});

// ---------------------------------------------------------------------------
// 0.7 (A07) — the server is the authority for the levels
// ---------------------------------------------------------------------------

const ON = { peso: true, pataditas: true, fotos: false };
const PESO_OFF = { peso: false, pataditas: true, fotos: false };

describe("0.7 — sharing levels have one authority and a revision", () => {
  it("phone A switches peso off; phone B with the old levels publishes: peso stays off, no weight", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await publishWithLevels(backend, pregnancyId, SNAPSHOT, ON, EXTRAS); // revision 1, both on
    const offOnA = await changeSharingLevels(backend, pregnancyId, 1, PESO_OFF);
    expect(offOnA).toEqual({ ok: true, sharing: { revision: 2, levels: PESO_OFF } });

    // Phone B still holds revision 1 and the weight.
    const fromB = await publishSnapshot(backend, pregnancyId, SNAPSHOT, 1, EXTRAS);
    expect(fromB).toEqual({ ok: false, reason: "revision-conflict", sharing: { revision: 2, levels: PESO_OFF } });
    const seen = await readSnapshotFor(backend, PARTNER, pregnancyId);
    expect(seen?.extras).toMatchObject({ weightGrams: null, weightAt: null, kickCount: 11 });
  });

  it("switching a level off clears its stored value and timestamp in the same change", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await publishWithLevels(backend, pregnancyId, SNAPSHOT, ON, EXTRAS);
    await changeSharingLevels(backend, pregnancyId, 1, PESO_OFF);
    expect(backend.snapshots.get(pregnancyId)).toMatchObject({ sharePeso: false, weightGrams: null, weightAt: null });
    // OFF then ON never shows the old value without a fresh publish.
    await changeSharingLevels(backend, pregnancyId, 2, ON);
    expect((await readSnapshotFor(backend, PARTNER, pregnancyId))?.extras?.weightGrams).toBeNull();
  });

  it("a stale level change is refused with the current state", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await changeSharingLevels(backend, pregnancyId, 0, ON);
    expect(await changeSharingLevels(backend, pregnancyId, 0, PESO_OFF)).toEqual({
      ok: false, reason: "revision-conflict", sharing: { revision: 1, levels: ON },
    });
  });

  it("a publish never turns a level on, even with the current revision", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    expect(await publishSnapshot(backend, pregnancyId, SNAPSHOT, 0, EXTRAS)).toMatchObject({ ok: true });
    const seen = await readSnapshotFor(backend, PARTNER, pregnancyId);
    expect(seen?.extras).toEqual(emptyExtras());
    expect(backend.snapshots.get(pregnancyId)).toMatchObject({ sharePeso: false, weightGrams: null });
  });

  it("opposite: with the current revision, switching on and publishing shows the data as before; family never sees it", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER, family: FAMILY });
    await publishWithLevels(backend, pregnancyId, SNAPSHOT, ON, EXTRAS);
    expect((await readSnapshotFor(backend, PARTNER, pregnancyId))?.extras).toEqual(EXTRAS);
    expect((await readSnapshotFor(backend, FAMILY, pregnancyId))?.extras).toBeNull();
  });

  it("an old client's publish (no revision): snapshot accepted, nothing switched on, no extras from it", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    const later = { ...SNAPSHOT, week: 25 };
    expect(await publishSnapshot(backend, pregnancyId, later, undefined, EXTRAS)).toMatchObject({ ok: true });
    const seen = await readSnapshotFor(backend, PARTNER, pregnancyId);
    expect(seen?.snapshot?.week).toBe(25);
    expect(seen?.extras).toEqual(emptyExtras());
    expect(await readSharingAuthority(backend, pregnancyId)).toEqual({ revision: 0, levels: { peso: false, pataditas: false, fotos: false } });
  });

  it("an old client's publish keeps what a current client stored, still filtered by the server's levels", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await publishWithLevels(backend, pregnancyId, SNAPSHOT, ON, EXTRAS);
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, undefined, { ...EXTRAS, weightGrams: 99_000 });
    expect((await readSnapshotFor(backend, PARTNER, pregnancyId))?.extras?.weightGrams).toBe(68_400);
  });

  it("the read obeys the authority even when the snapshot row says on (a row an older build wrote)", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    backend.snapshots.set(pregnancyId, { pregnancyId, ...SNAPSHOT, sharePeso: true, sharePataditas: true, shareFotos: false, ...EXTRAS });
    expect((await readSnapshotFor(backend, PARTNER, pregnancyId))?.extras).toEqual(emptyExtras());
  });

  it("review finding: a switch-off the pre-0.7 code wrote after the migration's copy is not undone", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    // The migration copied peso ON into the authority (revision 0) ...
    Object.assign(backend.pregnancies.get(pregnancyId)!, { sharePeso: true, sharePataditas: true });
    // ... then the old code switched peso off on the snapshot.
    backend.snapshots.set(pregnancyId, { pregnancyId, ...SNAPSHOT, sharePeso: false, sharePataditas: true, shareFotos: false, ...EXTRAS, weightGrams: null, weightAt: null });
    expect((await readSharingAuthority(backend, pregnancyId)).levels).toEqual({ peso: false, pataditas: true, fotos: false });
    // The new client's next publish (revision 0) cannot switch it back on.
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, 0, EXTRAS);
    expect(backend.snapshots.get(pregnancyId)).toMatchObject({ sharePeso: false, weightGrams: null });
  });

  it("the revision survives the last companion leaving; a re-invitation starts from the levels as she left them", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await publishWithLevels(backend, pregnancyId, SNAPSHOT, ON, EXTRAS);
    await revokeMembership(backend, pregnancyId, PARTNER);
    expect(backend.snapshots.size).toBe(0);
    expect(await readSharingAuthority(backend, pregnancyId)).toEqual({ revision: 1, levels: ON });
    // A phone still holding revision 0 cannot write through the now-empty snapshot.
    expect(await publishSnapshot(backend, pregnancyId, SNAPSHOT, 0, EXTRAS)).toMatchObject({ ok: false });
  });
});

// ---------------------------------------------------------------------------
// 0.7 (A19) — invitation codes are stored as digests
// ---------------------------------------------------------------------------

describe("0.7 — codes are stored as digests, looked up by digest", () => {
  it("never stores the code: the key column holds a non-redeemable surrogate", async () => {
    const backend = memoryBackend();
    const pregnancyId = await ensurePregnancyForOwner(backend, OWNER, NOW);
    const invite = await createInvite(backend, pregnancyId, OWNER, "partner", NOW);
    const digest = inviteCodeDigest(invite.code);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(backend.surrogates.get(digest)).toBe(`#${invite.id}`);
    expect(JSON.stringify([...backend.invites.values()])).not.toContain(invite.code);
    expect(invite.id).toMatch(/^[0-9a-f]{24}$/);
  });

  it("matches the migration's SQL digest: SHA2(UPPER(code), 256)", () => {
    // Known value: sha256 of the ASCII bytes "ABCDEFGHJK" in lower-case hex,
    // which is what SHA2(UPPER('abcdefghjk'), 256) returns in MySQL.
    const known = "f57cbf1e3e471b25db4b8ad0844df41b2dae9c7d1944944d128e49294d412f66";
    expect(inviteCodeDigest("ABCDEFGHJK")).toBe(known);
    expect(inviteCodeDigest(" abcdefghjk ")).toBe(known);
  });

  it("a code created before the migration (backfilled) still redeems once", async () => {
    const backend = memoryBackend();
    const pregnancyId = await ensurePregnancyForOwner(backend, OWNER, NOW);
    // What the migration's UPDATE produces for a row that existed before it.
    const code = "OLDCODE234";
    backend.invites.set(inviteCodeDigest(code), {
      codeDigest: inviteCodeDigest(code), publicId: "a".repeat(24), pregnancyId, role: "partner",
      expiresAt: new Date(NOW + 86_400_000), acceptedAt: null, acceptedByUserId: null, revokedAt: null,
    });
    expect(await acceptInvite(backend, code, PARTNER, NOW)).toEqual({ ok: true, pregnancyId, role: "partner" });
    expect(await acceptInvite(backend, code, STRANGER, NOW)).toEqual({ ok: false, reason: "used" });
  });

  it("a row the pre-0.7 code inserted during the rollout is adopted once, then read by digest", async () => {
    const backend = memoryBackend();
    const pregnancyId = await ensurePregnancyForOwner(backend, OWNER, NOW);
    backend.legacy.set("ROLLOUT234", {
      pregnancyId, role: "family", expiresAt: new Date(NOW + 86_400_000), acceptedAt: null, acceptedByUserId: null, revokedAt: null,
    });
    const found = await findInviteByCode(backend, "rollout234");
    expect(found).toMatchObject({ pregnancyId, codeDigest: inviteCodeDigest("ROLLOUT234") });
    expect(backend.legacy.size).toBe(0);
    expect(await acceptInvite(backend, "ROLLOUT234", FAMILY, NOW)).toEqual({ ok: true, pregnancyId, role: "family" });
  });

  it("opposite: a wrong, used, expired and revoked code are refused as before", async () => {
    const { backend, pregnancyId } = await setUp();
    expect(await acceptInvite(backend, "NOSUCHCODE", PARTNER, NOW)).toEqual({ ok: false, reason: "not-found" });
    const used = await createInvite(backend, pregnancyId, OWNER, "partner", NOW);
    await acceptInvite(backend, used.code, PARTNER, NOW);
    expect(await acceptInvite(backend, used.code, STRANGER, NOW)).toEqual({ ok: false, reason: "used" });
    const expired = await createInvite(backend, pregnancyId, OWNER, "partner", NOW);
    expect(await acceptInvite(backend, expired.code, STRANGER, NOW + 15 * 86_400_000)).toEqual({ ok: false, reason: "expired" });
    const revoked = await createInvite(backend, pregnancyId, OWNER, "family", NOW);
    await revokeInviteById(backend, pregnancyId, revoked.id);
    expect(await acceptInvite(backend, revoked.code, STRANGER, NOW)).toEqual({ ok: false, reason: "revoked" });
  });

  it("a used invitation stays idempotent for the same person with a live membership", async () => {
    const { backend, pregnancyId } = await setUp();
    const invite = await createInvite(backend, pregnancyId, OWNER, "partner", NOW);
    await acceptInvite(backend, invite.code, PARTNER, NOW);
    expect(await acceptInvite(backend, invite.code, PARTNER, NOW + 1)).toEqual({ ok: true, pregnancyId, role: "partner" });
  });

  it("the owner's revoke by code also reaches a row the pre-0.7 code inserted during the rollout", async () => {
    const backend = memoryBackend();
    const pregnancyId = await ensurePregnancyForOwner(backend, OWNER, NOW);
    backend.legacy.set("ROLLOUT567", {
      pregnancyId, role: "partner", expiresAt: new Date(NOW + 86_400_000), acceptedAt: null, acceptedByUserId: null, revokedAt: null,
    });
    await revokeInviteCode(backend, pregnancyId, "rollout567");
    expect(await acceptInvite(backend, "ROLLOUT567", PARTNER, NOW)).toEqual({ ok: false, reason: "revoked" });
  });

  it("the owner's revoke by id is scoped to her pregnancy", async () => {
    const backend = memoryBackend();
    const mine = await ensurePregnancyForOwner(backend, OWNER, NOW);
    const theirs = await ensurePregnancyForOwner(backend, STRANGER, NOW);
    const invite = await createInvite(backend, mine, OWNER, "partner", NOW);
    await revokeInviteById(backend, theirs, invite.id);
    expect(await acceptInvite(backend, invite.code, PARTNER, NOW)).toEqual({ ok: true, pregnancyId: mine, role: "partner" });
  });
});

// ---------------------------------------------------------------------------
// Fix round 1 (read-only review of PR 200, 21 December)
// ---------------------------------------------------------------------------

describe("fix round 1 — finding 5: a rollout switch-off survives the last companion leaving", () => {
  it("the combined levels are folded into the pregnancy before the snapshot goes; a re-invitation keeps peso off", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    // The migration copied peso ON (revision 0); the OLD code then switched
    // peso off on the snapshot only.
    Object.assign(backend.pregnancies.get(pregnancyId)!, { sharePeso: true, sharePataditas: true });
    backend.snapshots.set(pregnancyId, { pregnancyId, ...SNAPSHOT, sharePeso: false, sharePataditas: true, shareFotos: false, ...EXTRAS, weightGrams: null, weightAt: null });
    await revokeMembership(backend, pregnancyId, PARTNER);
    expect(backend.snapshots.size).toBe(0);
    expect((await readSharingAuthority(backend, pregnancyId)).levels).toEqual({ peso: false, pataditas: true, fotos: false });
    // Re-invited: still off.
    const invite = await createInvite(backend, pregnancyId, OWNER, "partner", NOW);
    await acceptInvite(backend, invite.code, STRANGER, NOW);
    expect((await readSharingAuthority(backend, pregnancyId)).levels.peso).toBe(false);
  });

  it("opposite: after an explicit change (revision > 0) leaving changes nothing", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await publishWithLevels(backend, pregnancyId, SNAPSHOT, ON, EXTRAS);
    await revokeMembership(backend, pregnancyId, PARTNER);
    expect(await readSharingAuthority(backend, pregnancyId)).toEqual({ revision: 1, levels: ON });
  });
});

describe("fix round 1 — finding 6: an old phone's publish may switch a level OFF, never ON", () => {
  it("a legacy publish (no revision) carrying peso OFF switches peso off and clears the stored weight", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await publishWithLevels(backend, pregnancyId, SNAPSHOT, ON, EXTRAS);
    const outcome = await publishSnapshot(backend, pregnancyId, SNAPSHOT, undefined, EXTRAS, PESO_OFF);
    expect(outcome).toMatchObject({ ok: true, sharing: { revision: 2, levels: PESO_OFF } });
    expect(await readSharingAuthority(backend, pregnancyId)).toEqual({ revision: 2, levels: PESO_OFF });
    expect(backend.snapshots.get(pregnancyId)).toMatchObject({ sharePeso: false, weightGrams: null, weightAt: null });
  });

  it("opposite: a legacy publish carrying a level ON never switches it on", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await publishWithLevels(backend, pregnancyId, SNAPSHOT, PESO_OFF, EXTRAS);
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, undefined, EXTRAS, { peso: true, pataditas: true, fotos: true });
    expect(await readSharingAuthority(backend, pregnancyId)).toEqual({ revision: 1, levels: PESO_OFF });
    expect(backend.snapshots.get(pregnancyId)).toMatchObject({ sharePeso: false, weightGrams: null });
  });

  it("a legacy publish that agrees with the server writes no new revision", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await publishWithLevels(backend, pregnancyId, SNAPSHOT, ON, EXTRAS);
    await publishSnapshot(backend, pregnancyId, SNAPSHOT, undefined, EXTRAS, ON);
    expect((await readSharingAuthority(backend, pregnancyId)).revision).toBe(1);
  });
});

describe("fix round 1 — finding 9: concurrent adoption of a rollout invitation", () => {
  /** The other request adopted the row between this one's read and its adoption. */
  function adoptedMeanwhile(backend: Backend, code: string, pregnancyId: string) {
    const digest = inviteCodeDigest(code);
    backend.invites.set(digest, {
      codeDigest: digest, publicId: "b".repeat(24), pregnancyId, role: "partner",
      expiresAt: new Date(NOW + 86_400_000), acceptedAt: null, acceptedByUserId: null, revokedAt: null,
    });
    let first = true;
    const read = backend.findInvite.bind(backend);
    backend.findInvite = async (value) => {
      if (first && value === digest) { first = false; return null; } // read before the other commit
      return read(value);
    };
  }

  it("an adoption that changed no row re-reads by digest: no false not-found", async () => {
    const backend = memoryBackend();
    const pregnancyId = await ensurePregnancyForOwner(backend, OWNER, NOW);
    adoptedMeanwhile(backend, "RACE234567", pregnancyId);
    expect(await findInviteByCode(backend, "race234567")).toMatchObject({ pregnancyId });
  });

  it("a revocation racing an adoption still revokes", async () => {
    const backend = memoryBackend();
    const pregnancyId = await ensurePregnancyForOwner(backend, OWNER, NOW);
    adoptedMeanwhile(backend, "RACE765432", pregnancyId);
    await revokeInviteCode(backend, pregnancyId, "RACE765432");
    expect(await acceptInvite(backend, "RACE765432", PARTNER, NOW)).toEqual({ ok: false, reason: "revoked" });
  });

  it("an owner's revoke only adopts a rollout row of HER pregnancy", async () => {
    const backend = memoryBackend();
    const mine = await ensurePregnancyForOwner(backend, OWNER, NOW);
    const theirs = await ensurePregnancyForOwner(backend, STRANGER, NOW);
    backend.legacy.set("THEIRS2345", {
      pregnancyId: theirs, role: "partner", expiresAt: new Date(NOW + 86_400_000), acceptedAt: null, acceptedByUserId: null, revokedAt: null,
    });
    await revokeInviteCode(backend, mine, "THEIRS2345");
    expect(backend.legacy.has("THEIRS2345")).toBe(true);
    // Opposite: its own owner's revoke adopts and revokes it.
    await revokeInviteCode(backend, theirs, "THEIRS2345");
    expect(await acceptInvite(backend, "THEIRS2345", PARTNER, NOW)).toEqual({ ok: false, reason: "revoked" });
  });
});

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
    expect(backend.invites.get(inviteCodeDigest(invite.code))?.acceptedByUserId).toBe(PARTNER);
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
    expect(backend.invites.get(inviteCodeDigest(invite.code))?.acceptedAt).toBeNull();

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
    await publishWithLevels(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS);
    expect(await readSnapshotFor(backend, PARTNER, pregnancyId)).not.toBeNull();

    await revokeMembership(backend, pregnancyId, PARTNER);

    // Null, not an empty snapshot: there is no membership to answer through.
    expect(await readSnapshotFor(backend, PARTNER, pregnancyId)).toBeNull();
  });

  it("drops the snapshot row when the last companion goes", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await publishWithLevels(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS);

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
    await publishWithLevels(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS);

    await revokeMembership(backend, pregnancyId, PARTNER);

    expect(backend.snapshots.size).toBe(1);
    expect(await readSnapshotFor(backend, FAMILY, pregnancyId)).not.toBeNull();
  });

  it("does not count the owner as a companion", async () => {
    // A pregnancy always has an owner. If she counted, the snapshot would
    // never be dropped and the rule would be dead code.
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await publishWithLevels(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS);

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
    await publishWithLevels(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS);

    const view = await readSnapshotFor(backend, PARTNER, pregnancyId);

    expect(view?.snapshot).toEqual(SNAPSHOT);
  });

  it("gives a stranger nothing at all", async () => {
    const { backend, pregnancyId } = await setUp({ partner: PARTNER });
    await publishWithLevels(backend, pregnancyId, SNAPSHOT, SHARING_DEFAULTS);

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
    await publishWithLevels(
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
    await publishWithLevels(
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

    await publishWithLevels(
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
    await publishWithLevels(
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
    await publishWithLevels(
      backend,
      pregnancyId,
      SNAPSHOT,
      { peso: true, pataditas: true, fotos: false },
      EXTRAS,
    );

    await publishWithLevels(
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
    await publishWithLevels(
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

    await publishWithLevels(backend, pregnancyId, SNAPSHOT, {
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

  it("keeps sharing.ts free of Drizzle, and keeps the digest server-side", () => {
    // 0.7: the digest helper lives here, never in a module the client bundles.
    const fields = readFileSync(join(process.cwd(), "lib", "sharing", "fields.ts"), "utf8");
    expect(fields).not.toContain("createHash");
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
