import { beforeAll, describe, expect, it } from "vitest";

import { mysqlEnabled, sql } from "./setup";

// F06 and F20 against a real MySQL/MariaDB, with the same controlled
// interleaving the review used to reproduce them: a pause injected right after
// `acceptInvite` reads the live membership, while the owner revokes.

describe.skipIf(!mysqlEnabled)("sharing on a real database", () => {
  let sharing: typeof import("@/lib/server/sharing");
  let backendModule: typeof import("@/lib/server/sharingBackend");
  let dbModule: typeof import("@/lib/server/db");

  beforeAll(async () => {
    sharing = await import("@/lib/server/sharing");
    backendModule = await import("@/lib/server/sharingBackend");
    dbModule = await import("@/lib/server/db");
  });

  const real = () => backendModule.drizzleSharingBackend(dbModule.db());

  function pausedAfterRead() {
    let open!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const atPause = new Promise<void>((r) => (reached = r));
    const base = real();
    const backend = {
      ...base,
      async liveMembership(userId: string, pregnancyId: string) {
        const row = await base.liveMembership(userId, pregnancyId);
        reached();
        await gate;
        return row;
      },
    };
    return { backend, atPause, open };
  }

  it("F06: an invite revoked after acceptance read it grants nothing", async () => {
    const preg = await sharing.ensurePregnancyForOwner(real(), "owner-a", Date.now());
    const invite = await sharing.createInvite(real(), preg, "owner-a", "partner", Date.now());
    const { backend, atPause, open } = pausedAfterRead();

    const pending = sharing.acceptInvite(backend, invite.code, "companion-a", Date.now());
    await atPause;
    await sharing.revokeInviteCode(real(), preg, invite.code);
    open();

    expect(await pending).toEqual({ ok: false, reason: "revoked" });
    expect(await sharing.membershipsOf(real(), "companion-a")).toEqual([]);
  });

  it("F06: a re-tap during the member's removal does not undo it", async () => {
    const preg = await sharing.ensurePregnancyForOwner(real(), "owner-b", Date.now());
    const invite = await sharing.createInvite(real(), preg, "owner-b", "partner", Date.now());
    expect((await sharing.acceptInvite(real(), invite.code, "companion-b", Date.now())).ok).toBe(true);
    const { backend, atPause, open } = pausedAfterRead();

    const pending = sharing.acceptInvite(backend, invite.code, "companion-b", Date.now());
    await atPause;
    await sharing.revokeMembership(real(), preg, "companion-b");
    open();
    await pending;

    expect(await sharing.membershipsOf(real(), "companion-b")).toEqual([]);
  });

  it("F06: two people racing one link — exactly one gets in", async () => {
    const preg = await sharing.ensurePregnancyForOwner(real(), "owner-c", Date.now());
    const invite = await sharing.createInvite(real(), preg, "owner-c", "family", Date.now());
    const outcomes = await Promise.all(
      ["x", "y", "z"].map((who) => sharing.acceptInvite(real(), invite.code, `companion-${who}`, Date.now())),
    );
    expect(outcomes.filter((o) => o.ok)).toHaveLength(1);
  });

  it("F20: a failed owner-row write is repaired by the next call", async () => {
    const base = real();
    let failNext = true;
    const flaky = {
      ...base,
      async upsertMembership(row: Parameters<typeof base.upsertMembership>[0]) {
        if (failNext) {
          failNext = false;
          throw new Error("simulated connection drop");
        }
        return base.upsertMembership(row);
      },
    };
    await expect(sharing.ensurePregnancyForOwner(flaky, "owner-d", Date.now())).rejects.toThrow("simulated");

    const id = await sharing.ensurePregnancyForOwner(flaky, "owner-d", Date.now());

    expect(await sharing.membershipsOf(real(), "owner-d")).toEqual([
      expect.objectContaining({ pregnancyId: id, role: "owner" }),
    ]);
  });

  // Wave 0 item 0.7 — written, NOT RUN by the worker (needs the owner's yes).
  it("0.7: two level changes racing on one revision — exactly one wins", async () => {
    const preg = await sharing.ensurePregnancyForOwner(real(), "owner-race", Date.now());
    const outcomes = await Promise.all([
      sharing.changeSharingLevels(real(), preg, 0, { peso: true, pataditas: false, fotos: false }),
      sharing.changeSharingLevels(real(), preg, 0, { peso: false, pataditas: true, fotos: false }),
    ]);
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
    expect((await sharing.readSharingAuthority(real(), preg)).revision).toBe(1);
  });

  it("0.7: a code is stored as its digest; the key column holds the surrogate; it redeems once", async () => {
    const preg = await sharing.ensurePregnancyForOwner(real(), "owner-digest", Date.now());
    const invite = await sharing.createInvite(real(), preg, "owner-digest", "partner", Date.now());
    const connection = await sql();
    try {
      const [rows] = await connection.query("SELECT code, codeDigest, publicId, SHA2(UPPER(?), 256) AS expected FROM invites WHERE publicId = ?", [invite.code, invite.id]);
      const row = (rows as { code: string; codeDigest: string; publicId: string; expected: string }[])[0]!;
      expect(row.code).toBe(`#${invite.id}`);
      expect(row.codeDigest).toBe(row.expected);
    } finally { await connection.end(); }
    expect((await sharing.acceptInvite(real(), invite.code, "companion-digest", Date.now())).ok).toBe(true);
    expect((await sharing.acceptInvite(real(), invite.code, "companion-other", Date.now())).ok).toBe(false);
  });

  it("0.7: a row the pre-0.7 code inserts after the migration (plain code, no digest) is adopted once", async () => {
    const preg = await sharing.ensurePregnancyForOwner(real(), "owner-legacy", Date.now());
    const connection = await sql();
    try {
      await connection.query(
        "INSERT INTO invites (code, pregnancyId, role, createdByUserId, expiresAt) VALUES ('LEGACY2345', ?, 'family', 'owner-legacy', DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 1 DAY))",
        [preg],
      );
    } finally { await connection.end(); }
    expect(await sharing.acceptInvite(real(), "legacy2345", "companion-legacy", Date.now())).toEqual({ ok: true, pregnancyId: preg, role: "family" });
    const check = await sql();
    try {
      const [rows] = await check.query("SELECT COUNT(*) AS n FROM invites WHERE codeDigest IS NULL");
      expect(Number((rows as { n: number }[])[0]!.n)).toBe(0);
    } finally { await check.end(); }
  });

  it("0.7: switching a level off clears the stored value in the same change", async () => {
    const preg = await sharing.ensurePregnancyForOwner(real(), "owner-off", Date.now());
    await sharing.changeSharingLevels(real(), preg, 0, { peso: true, pataditas: false, fotos: false });
    await sharing.publishSnapshot(real(), preg, { week: 20, dueDate: null, nextAppointmentAt: null, babyName: null, updatedAt: 1 }, 1,
      { weightGrams: 60_000, weightAt: 1, kickCount: null, kickAt: null });
    await sharing.changeSharingLevels(real(), preg, 1, { peso: false, pataditas: false, fotos: false });
    const row = await real().findSnapshot(preg);
    expect(row).toMatchObject({ sharePeso: false, weightGrams: null, weightAt: null });
  });

  // Wave 0 item 0.13 — written, NOT RUN by the worker (needs the owner's yes).
  it("0.13: two phones pausing on one revision — one write, both see paused", async () => {
    const preg = await sharing.ensurePregnancyForOwner(real(), "owner-pause-race", Date.now());
    const outcomes = await Promise.all([
      sharing.pauseTracking(real(), preg, "11111111-1111-4111-8111-111111111111", 0, Date.now()),
      sharing.pauseTracking(real(), preg, "22222222-2222-4222-8222-222222222222", 0, Date.now()),
    ]);
    expect(outcomes.every((outcome) => outcome.pause.paused)).toBe(true);
    expect((await sharing.readPause(real(), preg))).toMatchObject({ paused: true, revision: 1 });
  });

  it("0.13: a pause deletes the snapshot; a resume keeps lastPauseId; a late pause is refused", async () => {
    const preg = await sharing.ensurePregnancyForOwner(real(), "owner-pause", Date.now());
    await sharing.publishSnapshot(real(), preg, { week: 20, dueDate: null, nextAppointmentAt: null, babyName: null, updatedAt: 1 }, 0);
    const first = "33333333-3333-4333-8333-333333333333";
    expect((await sharing.pauseTracking(real(), preg, first, 0, Date.now())).ok).toBe(true);
    expect(await real().findSnapshot(preg)).toBeNull();
    expect((await sharing.resumeTracking(real(), preg, 1)).ok).toBe(true);
    const connection = await sql();
    try {
      const [rows] = await connection.query("SELECT pausedAt, pauseRevision, lastPauseId FROM pregnancies WHERE id = ?", [preg]);
      expect((rows as { pausedAt: unknown; pauseRevision: number; lastPauseId: string }[])[0]).toMatchObject({ pausedAt: null, pauseRevision: 2, lastPauseId: first });
    } finally { await connection.end(); }
    expect((await sharing.pauseTracking(real(), preg, first, 0, Date.now())).pause.paused).toBe(false);
    expect(await sharing.pauseTracking(real(), preg, "44444444-4444-4444-8444-444444444444", 0, Date.now())).toMatchObject({ ok: false, reason: "pause-conflict" });
  });

  it("0.13: two resumes racing on one revision write once and end not paused", async () => {
    const preg = await sharing.ensurePregnancyForOwner(real(), "owner-pause-stale", Date.now());
    await sharing.pauseTracking(real(), preg, "55555555-5555-4555-8555-555555555555", 0, Date.now());
    const outcomes = await Promise.all([sharing.resumeTracking(real(), preg, 1), sharing.resumeTracking(real(), preg, 1)]);
    expect(outcomes.every((outcome) => !outcome.pause.paused)).toBe(true);
    expect(await sharing.readPause(real(), preg)).toMatchObject({ paused: false, revision: 2 });
  });

  // Fix round 1 (review of PR 200) — written, NOT RUN by the worker.
  it("fix round 1, finding 5: the last companion leaving keeps a rollout switch-off", async () => {
    const preg = await sharing.ensurePregnancyForOwner(real(), "owner-fold", Date.now());
    const invite = await sharing.createInvite(real(), preg, "owner-fold", "partner", Date.now());
    await sharing.acceptInvite(real(), invite.code, "companion-fold", Date.now());
    const connection = await sql();
    try {
      // The backfill's copy says peso ON; the old code then switched it off on the snapshot.
      await connection.query("UPDATE pregnancies SET sharePeso = 1 WHERE id = ?", [preg]);
      await connection.query(
        "INSERT INTO companionSnapshots (pregnancyId, week, updatedAt, sharePeso, sharePataditas, shareFotos) VALUES (?, 20, 1, 0, 0, 0)",
        [preg],
      );
    } finally { await connection.end(); }
    await sharing.revokeMembership(real(), preg, "companion-fold");
    expect(await real().findSnapshot(preg)).toBeNull();
    expect((await sharing.readSharingAuthority(real(), preg)).levels.peso).toBe(false);
  });

  it("fix round 1, finding 6: a legacy publish moves a level toward OFF only", async () => {
    const preg = await sharing.ensurePregnancyForOwner(real(), "owner-legacy-off", Date.now());
    await sharing.changeSharingLevels(real(), preg, 0, { peso: true, pataditas: false, fotos: false });
    await sharing.publishSnapshot(real(), preg, { week: 20, dueDate: null, nextAppointmentAt: null, babyName: null, updatedAt: 1 }, undefined,
      undefined, { peso: false, pataditas: true, fotos: true });
    expect(await sharing.readSharingAuthority(real(), preg)).toEqual({ revision: 2, levels: { peso: false, pataditas: false, fotos: false } });
  });

  it("fix round 1, finding 9: concurrent adoption of one rollout code — both find it; another owner's revoke adopts nothing", async () => {
    const preg = await sharing.ensurePregnancyForOwner(real(), "owner-adopt", Date.now());
    const other = await sharing.ensurePregnancyForOwner(real(), "owner-adopt-other", Date.now());
    const connection = await sql();
    try {
      await connection.query(
        "INSERT INTO invites (code, pregnancyId, role, createdByUserId, expiresAt) VALUES ('ADOPT23456', ?, 'partner', 'owner-adopt', DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 1 DAY))",
        [preg],
      );
    } finally { await connection.end(); }
    await sharing.revokeInviteCode(real(), other, "ADOPT23456");
    const check = await sql();
    try {
      const [rows] = await check.query("SELECT codeDigest FROM invites WHERE code = 'ADOPT23456'");
      expect((rows as { codeDigest: string | null }[])[0]!.codeDigest).toBeNull();
    } finally { await check.end(); }
    const found = await Promise.all([sharing.findInviteByCode(real(), "ADOPT23456"), sharing.findInviteByCode(real(), "adopt23456")]);
    expect(found.every((invite) => invite?.pregnancyId === preg)).toBe(true);
  });

  it("F20: concurrent first calls agree on one pregnancy and one owner row", async () => {
    const ids = await Promise.all(
      Array.from({ length: 6 }, () => sharing.ensurePregnancyForOwner(real(), "owner-e", Date.now())),
    );
    expect(new Set(ids).size).toBe(1);
    expect(await sharing.membershipsOf(real(), "owner-e")).toHaveLength(1);
  });
});
