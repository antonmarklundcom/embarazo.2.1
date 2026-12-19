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

  it("F20: concurrent first calls agree on one pregnancy and one owner row", async () => {
    const ids = await Promise.all(
      Array.from({ length: 6 }, () => sharing.ensurePregnancyForOwner(real(), "owner-e", Date.now())),
    );
    expect(new Set(ids).size).toBe(1);
    expect(await sharing.membershipsOf(real(), "owner-e")).toHaveLength(1);
  });
});
