import "server-only";

import { createHash, randomBytes } from "node:crypto";

import { DuplicatePregnancyError, type SharingBackend, type StoredInvite } from "./sharingBackend";
import {
  INVITE_TTL_DAYS,
  canSeeSharedTasks,
  generateInviteCode,
  snapshotShouldBeDropped,
  type CompanionSnapshot,
  type MemberRole,
  type SharedTask,
} from "@/lib/sharing/fields";
import {
  applyLevels,
  canSeeSharingLevels,
  emptyExtras,
  type SharedExtras,
  type SharingPreferences,
} from "@/lib/sharing/levels";

// BUILD-PLAN E1 — family sharing, server half.
//
// The rule that shapes everything here: a non-owner can read
// `companionSnapshots` and nothing else. There is no code path in this file
// from a membership to `syncRecords`, and that is not an oversight to be fixed
// later — it is the feature (see the table's comment in schema.ts).
//
// V2: every function below takes a `SharingBackend` (`lib/server/sharingBackend.ts`)
// rather than a `Database`. The A3 cut, for the A3 reason — what this file
// contains is the set of decisions about who may see whose pregnancy, and until
// the storage moved behind an interface those decisions were the only part of
// the app that could not be asserted without MySQL. `sharing.test.ts` now runs
// these functions, unchanged, over a Map.
//
// Nothing here knows what a table is. A function in this file that built a
// query would be a rule that the tests cannot reach.

/** A pregnancy row for the owner, created on demand. */
export async function ensurePregnancyForOwner(
  backend: SharingBackend,
  ownerUserId: string,
  now: number,
): Promise<string> {
  const existing = await backend.findPregnancyByOwner(ownerUserId);
  if (existing) {
    // F20: the pregnancy row and its owner row are two writes. If the second
    // ever failed (a dropped connection, a killed process), every later call
    // returned the pregnancy without the owner row — and /familia hid the guest
    // list, "Quitar acceso" and the sharing levels while invites kept working.
    // Every path now makes sure the owner row is there.
    await ensureOwnerMembership(backend, existing, ownerUserId);
    return existing;
  }

  const id = crypto.randomUUID();
  try {
    await backend.insertPregnancy({ id, ownerUserId, updatedAt: now });
  } catch (error) {
    // Only the duplicate-owner failure is the race; anything else (a dropped
    // connection, a bug) is a real failure the caller must see, even if a row
    // happens to exist by now.
    if (!(error instanceof DuplicatePregnancyError)) throw error;
    // K14 — `pregnancies_owner_idx` is UNIQUE now (see lib/server/schema.ts),
    // so the loser of the read-then-insert race lands here instead of creating
    // a second pregnancy for the same owner. The winner's row is committed by
    // definition, so re-reading is the whole recovery: this call returns the
    // same id the winner returned, which is what the caller wanted either way.
    const raced = await backend.findPregnancyByOwner(ownerUserId);
    if (raced) {
      await ensureOwnerMembership(backend, raced, ownerUserId);
      return raced;
    }
    // A duplicate was reported but nothing is readable: do not guess.
    throw error;
  }

  // The owner is a member of their own pregnancy. Without this row, "who can
  // see this" has to special-case the owner in every query that asks.
  await ensureOwnerMembership(backend, id, ownerUserId);
  return id;
}

/**
 * The owner's own row, idempotently. Derived from `pregnancies.ownerUserId`
 * (the caller's session), never from anything a client sent. An upsert, so the
 * winner and the loser of a creation race can both run it.
 */
async function ensureOwnerMembership(
  backend: SharingBackend,
  pregnancyId: string,
  ownerUserId: string,
): Promise<void> {
  const current = await backend.liveMembership(ownerUserId, pregnancyId);
  if (current?.role === "owner") return;
  await backend.upsertMembership({
    id: crypto.randomUUID(),
    pregnancyId,
    userId: ownerUserId,
    role: "owner",
  });
}

// ---------------------------------------------------------------------------
// Membership
// ---------------------------------------------------------------------------

export interface Membership {
  pregnancyId: string;
  role: MemberRole;
  /** K8 — the control this member said they would come to, if any. */
  accompanyingAt?: number | null;
}

/**
 * The caller's live membership of a pregnancy, or null.
 *
 * "Live" is enforced inside the backend's query rather than filtered here, so a
 * revoked membership cannot be read at all. That is what makes "revoking access
 * is immediate" true rather than eventually true — there is no cache and no
 * session copy of the role to go stale.
 */
export async function liveMembership(
  backend: SharingBackend,
  userId: string,
  pregnancyId: string,
): Promise<Membership | null> {
  const membership = await backend.liveMembership(userId, pregnancyId);
  if (!membership) return null;
  return { pregnancyId: membership.pregnancyId, role: membership.role };
}

export async function membershipsOf(
  backend: SharingBackend,
  userId: string,
): Promise<Membership[]> {
  const rows = await backend.liveMembershipsOf(userId);
  return rows.map((row) => ({
    pregnancyId: row.pregnancyId,
    role: row.role,
    // K8. A companion does not get the guest list (E1), so this is how they
    // learn their own answer — their row and nobody else's.
    accompanyingAt: row.accompanyingAt,
  }));
}

/**
 * Revoke one membership, and drop the snapshot when the last companion goes.
 *
 * Revoking made the snapshot unreadable — every read goes through an active
 * membership — but left the row sitting there: week, due date, next control and
 * baby name for a pregnancy nobody is allowed to see. E1's own argument is that
 * "nothing else" is enforced by the data not existing rather than by a filter,
 * and a retained snapshot is that argument's one loose end. So when the last
 * non-owner membership is revoked, the row goes.
 *
 * The count is taken *after* the update, in the same call, so the decision is
 * made on the state the revocation produced rather than on the state before it.
 */
export async function revokeMembership(
  backend: SharingBackend,
  pregnancyId: string,
  userId: string,
): Promise<void> {
  await backend.revokeMembership(pregnancyId, userId, new Date());

  const remaining = await backend.liveNonOwnerCount(pregnancyId);
  if (snapshotShouldBeDropped(remaining)) {
    // Fix round 1 (finding 5): at revision 0 a switch-off the pre-0.7 code
    // made after the backfill lives only in the snapshot. Keep it first.
    await foldRolloutLevels(backend, pregnancyId);
    await backend.deleteSnapshot(pregnancyId);
  }
}

/**
 * Before the snapshot row is deleted: at revision 0 the levels are the
 * pregnancy's migration copy AND the snapshot (`readSharingAuthority`), so a
 * switch-off the pre-0.7 code wrote to the snapshot during the rollout would
 * be lost with the row. Write the combined levels to the pregnancy (an
 * explicit change, revision 1) when they differ from its copy.
 */
export async function foldRolloutLevels(backend: SharingBackend, pregnancyId: string): Promise<void> {
  const row = await backend.findSharingAuthority(pregnancyId);
  if (!row || row.revision !== 0) return;
  const { levels } = await readSharingAuthority(backend, pregnancyId);
  if (levels.peso === row.sharePeso && levels.pataditas === row.sharePataditas && levels.fotos === row.shareFotos) return;
  await changeSharingLevels(backend, pregnancyId, 0, levels);
}

// ---------------------------------------------------------------------------
// Invites
// ---------------------------------------------------------------------------

export interface CreatedInvite {
  code: string;
  /** 0.7 — the public id support and the owner can name it by. */
  id: string;
  role: MemberRole;
  expiresAt: Date;
}

// 0.7 (A19) — codes are stored as digests.
//
// SHA-256 of the normalised (upper-case) code, unkeyed. No secret is needed:
// the code's 10 random characters from a 31-letter alphabet (`generateInviteCode`,
// ~49 bits, crypto.getRandomValues) are the entropy, the codes live 14 days, and
// `accept` is rate limited, so a leaked digest cannot be turned back into a
// usable code by guessing faster than the route allows. The digest exists so
// that the database, a backup of it and the support console never hold a code
// someone could redeem.

/** The normalised form the digest is taken over: upper case, as typed codes are. */
export function normaliseInviteCode(code: string): string {
  return code.trim().toUpperCase();
}

export function inviteCodeDigest(code: string): string {
  return createHash("sha256").update(normaliseInviteCode(code), "utf8").digest("hex");
}

/** A public id: random, not derived from the code. 24 hex characters. */
export function newInvitePublicId(): string {
  return randomBytes(12).toString("hex");
}

/**
 * The primary key still needs a unique value. It is `#` + the public id: no
 * valid code contains `#` (`isValidInviteCode`), so the pre-0.7 code, which
 * looks codes up in this column, can never redeem it.
 */
export function inviteSurrogateKey(publicId: string): string {
  return `#${publicId}`;
}

export async function createInvite(
  backend: SharingBackend,
  pregnancyId: string,
  createdByUserId: string,
  role: Exclude<MemberRole, "owner">,
  now: number,
): Promise<CreatedInvite> {
  const code = generateInviteCode();
  const id = newInvitePublicId();
  const expiresAt = new Date(now + INVITE_TTL_DAYS * 24 * 60 * 60 * 1000);

  await backend.insertInvite({
    code: inviteSurrogateKey(id),
    codeDigest: inviteCodeDigest(code),
    publicId: id,
    pregnancyId,
    role,
    createdByUserId,
    expiresAt,
  });

  // The plain code exists only here: in the answer to the mother who created it.
  return { code, id, role, expiresAt };
}

/**
 * Find an invitation by the code someone typed or tapped. By digest; and, for
 * a row the pre-0.7 code inserted during the rollout (no digest yet), the row
 * is adopted (digest and id filled) the first time it is met, then read by
 * digest like every other.
 */
export async function findInviteByCode(
  backend: SharingBackend,
  code: string,
  /** Fix round 1 (finding 9): an owner's revoke adopts only a row of her pregnancy. */
  pregnancyId?: string,
): Promise<StoredInvite | null> {
  const digest = inviteCodeDigest(code);
  const found = await backend.findInvite(digest);
  if (found) return found;
  await backend.adoptLegacyInvite(normaliseInviteCode(code), digest, newInvitePublicId(), pregnancyId);
  // Fix round 1 (finding 9): re-read whether or not THIS adoption changed a
  // row. A concurrent request may have adopted it between the read above and
  // the adoption; without the re-read that showed as "not found" (a false
  // failure, or a revocation that silently did nothing).
  return backend.findInvite(digest);
}

export type AcceptOutcome =
  | { ok: true; pregnancyId: string; role: MemberRole }
  | { ok: false; reason: "not-found" | "expired" | "revoked" | "used" };

/**
 * Accept an invite.
 *
 * A code is single-use: once accepted it is stamped, so a link forwarded on
 * from a WhatsApp group does not let a second person in. That matters more
 * here than the usual convenience argument — the thing behind the link is
 * somebody's pregnancy.
 */
export async function acceptInvite(
  backend: SharingBackend,
  code: string,
  userId: string,
  now: number,
): Promise<AcceptOutcome> {
  // 0.7: by digest (adopting a legacy row once); the claim below uses the
  // digest too, so the plain code is never written or compared again.
  const invite = await findInviteByCode(backend, code);
  if (!invite) return { ok: false, reason: "not-found" };
  if (invite.revokedAt) return { ok: false, reason: "revoked" };
  if (invite.acceptedAt && invite.acceptedByUserId !== userId) {
    return { ok: false, reason: "used" };
  }
  if (invite.expiresAt.getTime() < now) return { ok: false, reason: "expired" };

  const current = await backend.liveMembership(userId, invite.pregnancyId);

  // The owner tapping her own link (to see what her partner will see) must not
  // overwrite her `owner` row with the invite's role.
  if (current?.role === "owner") {
    return { ok: true, pregnancyId: invite.pregnancyId, role: "owner" };
  }

  // A re-tap of a code this same person already accepted is fine while they
  // are still a member. Once the owner has removed them, the old link in
  // their WhatsApp must not let them back in: only a NEW invite can.
  if (invite.acceptedAt && !current) return { ok: false, reason: "revoked" };

  // F06: and while they ARE still a member, a re-tap changes nothing — so it
  // writes nothing. It used to re-claim and re-upsert, and an owner removing
  // them between the read above and that upsert was silently undone (the
  // upsert clears `revokedAt`).
  if (invite.acceptedAt && current) {
    return { ok: true, pregnancyId: invite.pregnancyId, role: current.role };
  }

  // Claim the code BEFORE granting anything. The `acceptedAt` check above is a
  // read, and two people tapping one forwarded link at the same moment both
  // read it unused; with the membership written first and the stamp second,
  // both got in. The claim is a conditional write (see `markInviteAccepted`),
  // so exactly one of them holds it, and the other is told the link is used —
  // which, by the time she hears it, is true.
  const claimed = await backend.markInviteAccepted(invite.codeDigest, userId, new Date(now));
  if (!claimed) {
    // F06: the claim also refuses a revoked or expired invite, so say which.
    const after = await backend.findInvite(invite.codeDigest);
    if (after?.revokedAt) return { ok: false, reason: "revoked" };
    if (after && after.expiresAt.getTime() < now) return { ok: false, reason: "expired" };
    return { ok: false, reason: "used" };
  }

  // A new invite for someone removed earlier un-revokes their row rather than
  // failing on the unique index.
  try {
    await backend.upsertMembership({
      id: crypto.randomUUID(),
      pregnancyId: invite.pregnancyId,
      userId,
      role: invite.role,
    });
  } catch (error) {
    // The price of claiming first: a failed membership write would leave the
    // code spent on nobody, and her retry would then read as "revoked" (the
    // rule above) for a link she never got to use. Hand a fresh claim back.
    // Only a fresh one — a re-tap's claim stamps an acceptance that already
    // has a live membership behind it, and must stay.
    if (!invite.acceptedAt) {
      await backend.releaseInviteClaim(invite.codeDigest, userId).catch(() => undefined);
    }
    throw error;
  }

  return { ok: true, pregnancyId: invite.pregnancyId, role: invite.role };
}

/** The owner's revoke, scoped to her pregnancy: by the code in her link (via its digest) or by public id. */
export async function revokeInviteCode(
  backend: SharingBackend,
  pregnancyId: string,
  code: string,
): Promise<void> {
  // Through `findInviteByCode`, so a row the pre-0.7 code inserted during the
  // rollout is adopted first and can be revoked too.
  const invite = await findInviteByCode(backend, code, pregnancyId);
  if (!invite) return;
  await backend.revokeInvite(pregnancyId, { codeDigest: invite.codeDigest }, new Date());
}

export async function revokeInviteById(
  backend: SharingBackend,
  pregnancyId: string,
  publicId: string,
): Promise<void> {
  await backend.revokeInvite(pregnancyId, { publicId }, new Date());
}

// ---------------------------------------------------------------------------
// 0.7 (A07) — the sharing levels: the server is the authority
// ---------------------------------------------------------------------------

export interface SharingAuthority {
  revision: number;
  levels: SharingPreferences;
}

const OFF: SharingPreferences = { peso: false, pataditas: false, fotos: false };

/** The pregnancy's levels and revision. A pregnancy that does not exist shares nothing. */
export async function readSharingAuthority(backend: SharingBackend, pregnancyId: string): Promise<SharingAuthority> {
  const row = await backend.findSharingAuthority(pregnancyId);
  if (!row) return { revision: 0, levels: { ...OFF } };
  const levels = { peso: row.sharePeso, pataditas: row.sharePataditas, fotos: row.shareFotos };
  // Review finding: at revision 0 the levels are only the migration's copy of
  // the snapshot. The pre-0.7 code may have switched one off on the snapshot
  // after that copy, so until the first explicit change a level counts as on
  // only where BOTH still say so. A switch-off made during the rollout is
  // never undone by the new code.
  if (row.revision === 0) {
    const snapshot = await backend.findSnapshot(pregnancyId);
    if (snapshot) {
      levels.peso &&= snapshot.sharePeso;
      levels.pataditas &&= snapshot.sharePataditas;
      levels.fotos &&= snapshot.shareFotos;
    }
  }
  return { revision: row.revision, levels };
}

export type LevelChange =
  | { ok: true; sharing: SharingAuthority }
  | { ok: false; reason: "revision-conflict"; sharing: SharingAuthority };

/**
 * Change the levels, only from the revision the phone last saw. Call inside
 * the owner's `withAccountWrite` transaction: the revision check and the write
 * are serialized there, and the write itself is conditional on the revision.
 * A level switched OFF has its stored value and timestamp cleared in the same
 * transaction (`projectSnapshotLevels`), so OFF then ON never shows an old
 * value without a fresh publish.
 */
export async function changeSharingLevels(
  backend: SharingBackend,
  pregnancyId: string,
  expectedRevision: number,
  levels: SharingPreferences,
): Promise<LevelChange> {
  const current = await readSharingAuthority(backend, pregnancyId);
  if (current.revision !== expectedRevision) return { ok: false, reason: "revision-conflict", sharing: current };
  const stored = { sharePeso: levels.peso, sharePataditas: levels.pataditas, shareFotos: levels.fotos };
  if (!(await backend.writeSharingAuthority(pregnancyId, expectedRevision, stored))) {
    return { ok: false, reason: "revision-conflict", sharing: await readSharingAuthority(backend, pregnancyId) };
  }
  await backend.projectSnapshotLevels(pregnancyId, stored);
  return { ok: true, sharing: { revision: expectedRevision + 1, levels: { ...levels } } };
}

export type PublishOutcome =
  | { ok: true; sharing: SharingAuthority; paused?: true }
  | { ok: false; reason: "revision-conflict"; sharing: SharingAuthority };

// ---------------------------------------------------------------------------
// 0.13 — "Pausar el seguimiento": the server is the authority
// ---------------------------------------------------------------------------

export interface PauseState {
  paused: boolean;
  /** The server's clock when the pause was applied; null when not paused. */
  pausedAt: number | null;
  revision: number;
}

export async function readPause(backend: SharingBackend, pregnancyId: string): Promise<PauseState> {
  const row = await backend.findPause(pregnancyId);
  if (!row) return { paused: false, pausedAt: null, revision: 0 };
  return { paused: row.pausedAt !== null, pausedAt: row.pausedAt, revision: row.revision };
}

export async function isPregnancyPaused(backend: SharingBackend, pregnancyId: string): Promise<boolean> {
  return (await readPause(backend, pregnancyId)).paused;
}

export type PauseOutcome =
  | { ok: true; pause: PauseState }
  | { ok: false; reason: "pause-conflict"; pause: PauseState };

/**
 * Pause. Call inside the owner's `withAccountWrite`.
 *
 * - already paused, or `pauseId` is the last pause applied (an exact replay):
 *   a no-op that reports the current state;
 * - not paused and `revision` (what the phone saw when she tapped) is older
 *   than the current one: a resume happened after the phone's view, so this
 *   is a late pause. Refused with the state, never applied: a delayed pause
 *   never re-pauses her after she resumed (PR 186 blocker 4, critique 3);
 * - otherwise: paused now, by the server's clock. The companion snapshot is
 *   deleted in the same transaction (after folding a rollout switch-off into
 *   the levels), so nothing is left to serve, even to an older build.
 */
export async function pauseTracking(
  backend: SharingBackend,
  pregnancyId: string,
  pauseId: string,
  revision: number | null,
  now: number,
): Promise<PauseOutcome> {
  // Review: a lost conditional write (unreachable under the owner lock) is
  // re-read and decided again, never answered as a confirmed "not paused".
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await backend.findPause(pregnancyId);
    if (!row) return { ok: true, pause: { paused: false, pausedAt: null, revision: 0 } };
    if (row.pausedAt !== null || row.lastPauseId === pauseId) return { ok: true, pause: await readPause(backend, pregnancyId) };
    // `null`: the phone never saw the server's pause (new or wiped phone,
    // offline since install), so nothing it saw can be stale: applied.
    if (revision !== null && revision < row.revision) return { ok: false, reason: "pause-conflict", pause: await readPause(backend, pregnancyId) };
    if (await applyPause(backend, pregnancyId, row.revision, pauseId, now)) break;
  }
  return { ok: true, pause: await readPause(backend, pregnancyId) };
}

async function applyPause(backend: SharingBackend, pregnancyId: string, expected: number, pauseId: string, now: number): Promise<boolean> {
  if (await backend.writePause(pregnancyId, expected, { pausedAt: now, lastPauseId: pauseId })) {
    // Critique 5: at sharing revision 0 the levels are only on when the
    // snapshot also says so. Keep that before the snapshot goes (the same rule
    // as the last companion leaving, fix round 1 finding 5).
    await foldRolloutLevels(backend, pregnancyId);
    await backend.deleteSnapshot(pregnancyId);
    return true;
  }
  return false;
}

export type ResumeOutcome =
  | { ok: true; pause: PauseState }
  | { ok: false; reason: "pause-conflict"; pause: PauseState };

/**
 * Resume, only from the pause the phone saw (`revision`). A resume that names
 * an older revision (she paused again on another phone since) is refused with
 * the current state — never a silent success.
 */
export async function resumeTracking(
  backend: SharingBackend,
  pregnancyId: string,
  revision: number,
): Promise<ResumeOutcome> {
  const row = await backend.findPause(pregnancyId);
  if (!row || row.pausedAt === null) return { ok: true, pause: await readPause(backend, pregnancyId) };
  if (row.revision !== revision || !(await backend.writeResume(pregnancyId, revision))) {
    return { ok: false, reason: "pause-conflict", pause: await readPause(backend, pregnancyId) };
  }
  return { ok: true, pause: await readPause(backend, pregnancyId) };
}

// ---------------------------------------------------------------------------
// The snapshot
// ---------------------------------------------------------------------------

/**
 * Written by the owner's device only.
 *
 * K3: the extras are run through `applyLevels` **here as well as** on the
 * device. That is not belt-and-braces for its own sake — it means a client
 * that sends a weight with `peso: false` (an old build, a bug, a hand-rolled
 * request) stores a null rather than a value nobody agreed to share. The
 * publish is a full overwrite of all seven K3 columns, so switching a level off
 * clears the data in the same write that records the flag.
 */
export async function publishSnapshot(
  backend: SharingBackend,
  pregnancyId: string,
  snapshot: CompanionSnapshot,
  /**
   * 0.7: the levels revision this phone holds, or undefined for a client that
   * predates it. A publish never carries authority over the levels: the flags
   * written are the SERVER's, and the extras are filtered by them.
   */
  revision: number | undefined,
  extras: SharedExtras = emptyExtras(),
  /**
   * Fix round 1 (finding 6): the `sharing` block a client that predates 0.7
   * still sends. Used ONLY with no revision, and only toward OFF: a level it
   * says off goes off (an explicit change, so its stored value is cleared),
   * a level it says on is never switched on by it.
   */
  legacyLevels?: SharingPreferences,
): Promise<PublishOutcome> {
  let authority = await readSharingAuthority(backend, pregnancyId);
  // Merge of fix round 1 (finding 6) with 0.13: an old phone's switch-off is
  // honoured first, even during a pause (a switch-off always works, as
  // `set-levels` does while paused); then a paused publish stores nothing.
  if (revision === undefined && legacyLevels) {
    authority = await legacyTowardOff(backend, pregnancyId, authority, legacyLevels);
  }
  // 0.13: while paused the snapshot does not update, from any client, old or
  // new. Answered as success so an old build neither retries nor un-pauses.
  if (await isPregnancyPaused(backend, pregnancyId)) return { ok: true, sharing: authority, paused: true };
  if (revision !== undefined && revision !== authority.revision) {
    return { ok: false, reason: "revision-conflict", sharing: authority };
  }
  // A client with no revision: its snapshot fields are accepted, its extras
  // ignored. What is already stored stays, still filtered by the server's
  // levels, so it can neither switch anything on nor add a value.
  const source = revision === undefined ? await storedExtras(backend, pregnancyId) : extras;
  const shared = applyLevels(authority.levels, source);

  await backend.upsertSnapshot({
    pregnancyId,
    week: snapshot.week,
    dueDate: snapshot.dueDate,
    nextAppointmentAt: snapshot.nextAppointmentAt,
    babyName: snapshot.babyName,
    updatedAt: snapshot.updatedAt,
    sharePeso: authority.levels.peso,
    sharePataditas: authority.levels.pataditas,
    shareFotos: authority.levels.fotos,
    ...shared,
  });
  return { ok: true, sharing: authority };
}

/** Fix round 1 (finding 6): a pre-0.7 publish's `sharing` block, toward OFF only. */
async function legacyTowardOff(
  backend: SharingBackend,
  pregnancyId: string,
  authority: SharingAuthority,
  legacyLevels: SharingPreferences,
): Promise<SharingAuthority> {
  const towardOff: SharingPreferences = {
    peso: authority.levels.peso && legacyLevels.peso,
    pataditas: authority.levels.pataditas && legacyLevels.pataditas,
    fotos: authority.levels.fotos && legacyLevels.fotos,
  };
  const changed = towardOff.peso !== authority.levels.peso || towardOff.pataditas !== authority.levels.pataditas
    || towardOff.fotos !== authority.levels.fotos;
  if (!changed) return authority;
  const change = await changeSharingLevels(backend, pregnancyId, authority.revision, towardOff);
  return change.ok ? change.sharing : readSharingAuthority(backend, pregnancyId);
}

async function bothOn(backend: SharingBackend, pregnancyId: string, projected: SharingPreferences): Promise<SharingPreferences> {
  const { levels } = await readSharingAuthority(backend, pregnancyId);
  return {
    peso: levels.peso && projected.peso,
    pataditas: levels.pataditas && projected.pataditas,
    fotos: levels.fotos && projected.fotos,
  };
}

async function storedExtras(backend: SharingBackend, pregnancyId: string): Promise<SharedExtras> {
  const row = await backend.findSnapshot(pregnancyId);
  if (!row) return emptyExtras();
  return { weightGrams: row.weightGrams, weightAt: row.weightAt, kickCount: row.kickCount, kickAt: row.kickAt };
}

/**
 * Read the snapshot, if the caller is still a member.
 *
 * The membership check is inside this function rather than at the call site,
 * so there is no way to read a snapshot without it.
 */
export async function readSnapshotFor(
  backend: SharingBackend,
  userId: string,
  pregnancyId: string,
): Promise<{
  role: MemberRole;
  snapshot: CompanionSnapshot | null;
  extras: SharedExtras | null;
  /** 0.13: the owner paused tracking. The snapshot and extras are null. */
  paused?: true;
} | null> {
  const membership = await liveMembership(backend, userId, pregnancyId);
  if (!membership) return null;
  // 0.13 (decision 10): a neutral answer and nothing else, whatever is stored.
  if (await isPregnancyPaused(backend, pregnancyId)) {
    return { role: membership.role, snapshot: null, extras: null, paused: true };
  }

  const row = await backend.findSnapshot(pregnancyId);
  if (!row) return { role: membership.role, snapshot: null, extras: null };

  return {
    role: membership.role,
    snapshot: {
      week: row.week,
      dueDate: row.dueDate,
      nextAppointmentAt: row.nextAppointmentAt,
      babyName: row.babyName,
      updatedAt: row.updatedAt,
    },
    // K3. Two independent gates, and the order matters for what each one
    // means: the ROLE gate is the rule ("the pareja only, ever"), the FLAG gate
    // is the owner's choice. Reading the stored flags rather than trusting the
    // stored values is what makes switching a level off take effect even if the
    // owner's device never publishes again.
    // 0.7: a level is on only when BOTH the server's authority (on the
    // pregnancy) and the snapshot's projection say so. A row an older build
    // wrote during the rollout cannot switch anything on, and a stale
    // projection cannot either.
    extras: canSeeSharingLevels(membership.role)
      ? applyLevels(
          await bothOn(backend, pregnancyId, {
            peso: row.sharePeso,
            pataditas: row.sharePataditas,
            fotos: row.shareFotos,
          }),
          {
            weightGrams: row.weightGrams,
            weightAt: row.weightAt,
            kickCount: row.kickCount,
            kickAt: row.kickAt,
          },
        )
      : null,
  };
}

/**
 * K8 — "yo la acompaño" for one specific control.
 *
 * The caller must hold a live NON-owner membership: this is a companion saying
 * they will be there. `appointmentAt` is stored as given and compared later
 * against the control itself (`isAccompanying`), so a control that moves
 * invalidates the marker instead of silently reassigning it.
 *
 * The write itself is scoped to a live membership inside the backend as well,
 * so a membership revoked between this check and the update cannot be written
 * through.
 */
export async function setAccompanying(
  backend: SharingBackend,
  userId: string,
  pregnancyId: string,
  appointmentAt: number | null,
): Promise<boolean> {
  const membership = await liveMembership(backend, userId, pregnancyId);
  if (!membership || membership.role === "owner") return false;
  // 0.13: nothing a companion does reaches her during a pause.
  if (await isPregnancyPaused(backend, pregnancyId)) return false;

  await backend.setAccompanyingIfLive(userId, pregnancyId, appointmentAt);
  return true;
}

/** Who currently has access, for the owner's "quién ve mi embarazo" screen. */
export async function membersOf(
  backend: SharingBackend,
  pregnancyId: string,
): Promise<
  {
    userId: string;
    role: MemberRole;
    createdAt: Date;
    accompanyingAt: number | null;
  }[]
> {
  const rows = await backend.liveMembersOf(pregnancyId);
  return rows.map((row) => ({
    userId: row.userId,
    role: row.role,
    createdAt: row.createdAt,
    // K8. The owner sees WHO is coming by role — "te acompaña tu pareja" —
    // and never a name: E1 never shared names between members and K8 does
    // not start.
    accompanyingAt: row.accompanyingAt,
  }));
}

// ---------------------------------------------------------------------------
// Shared checklist items (K2)
// ---------------------------------------------------------------------------

/**
 * Every function below takes the caller's user id and resolves the membership
 * itself, exactly as `readSnapshotFor` does. There is deliberately no
 * "…ForPregnancy" variant that trusts a pregnancy id from a request body: the
 * membership check is the authorisation, and a helper that skips it is a helper
 * somebody will call.
 */

/** Assign a checklist item to the pareja. Owner only; idempotent. */
export async function assignTask(
  backend: SharingBackend,
  pregnancyId: string,
  itemKey: string,
  now: number,
): Promise<void> {
  // Assigning twice is the same assignment. `updatedAt` moves so the partner's
  // next read is ordered sensibly; `doneAt` is deliberately NOT reset — see
  // `upsertTask`.
  await backend.upsertTask({
    id: crypto.randomUUID(),
    pregnancyId,
    itemKey,
    updatedAt: now,
  });
}

/** Take an item back off the pareja's list. Owner only. */
export async function unassignTask(
  backend: SharingBackend,
  pregnancyId: string,
  itemKey: string,
): Promise<void> {
  await backend.deleteTask(pregnancyId, itemKey);
}

/**
 * Tick or un-tick an assigned item.
 *
 * Only the pareja may do this, and only for an item that is already assigned:
 * the update is scoped to `(pregnancyId, itemKey)`, so a key that was never
 * assigned matches no row and silently changes nothing rather than creating an
 * assignment the owner never made.
 */
export async function setTaskDone(
  backend: SharingBackend,
  pregnancyId: string,
  itemKey: string,
  done: boolean,
  now: number,
): Promise<void> {
  await backend.setTaskDone(pregnancyId, itemKey, done ? now : null, now);
}

/**
 * The shared list, if the caller may see it.
 *
 * Returns `null` — not an empty list — when the caller is not a live member or
 * holds the `family` role. An empty array would say "there is nothing assigned"
 * to somebody who is not entitled to know either way.
 */
export async function readTasksFor(
  backend: SharingBackend,
  userId: string,
  pregnancyId: string,
): Promise<SharedTask[] | null> {
  const membership = await liveMembership(backend, userId, pregnancyId);
  if (!membership) return null;
  if (!canSeeSharedTasks(membership.role)) return null;
  // 0.13: a companion gets nothing live during a pause; she keeps her list.
  if (membership.role !== "owner" && await isPregnancyPaused(backend, pregnancyId)) return null;

  const rows = await backend.tasksOf(pregnancyId);
  return rows.map((row) => ({
    itemKey: row.itemKey,
    doneAt: row.doneAt,
    updatedAt: row.updatedAt,
  }));
}

// ---------------------------------------------------------------------------
// Ánimos (K2)
// ---------------------------------------------------------------------------

/**
 * Send one cheer, returning the owner it reached.
 *
 * The caller must hold a live NON-owner membership: this is a companion
 * cheering the pregnant user, and an owner cheering herself is not a thing the
 * product does. `cheerId` is validated against the pinned list at the API
 * boundary before it reaches here.
 *
 * PR-5b changed the return from `boolean` to the owner's user id, because
 * cheers stopped landing silently: the route needs somebody to poke, and
 * looking the owner up a second time would be a second query for a row this
 * function has to read anyway. `null` still means "not sent", and every caller
 * checks it the same way.
 */
export async function sendCheer(
  backend: SharingBackend,
  userId: string,
  pregnancyId: string,
  cheerId: string,
  now: number,
): Promise<string | null> {
  const membership = await liveMembership(backend, userId, pregnancyId);
  if (!membership || membership.role === "owner") return null;
  // 0.13: no cheer is stored or poked during a pause.
  if (await isPregnancyPaused(backend, pregnancyId)) return null;

  const ownerUserId = await backend.findPregnancyOwner(pregnancyId);
  if (!ownerUserId) return null;

  await backend.insertCheer({
    id: crypto.randomUUID(),
    pregnancyId,
    fromUserId: userId,
    cheerId,
    createdAt: now,
  });
  return ownerUserId;
}

export interface ReceivedCheer {
  cheerId: string;
  createdAt: number;
  seenAt: number | null;
}

/**
 * The cheers on the owner's own pregnancy.
 *
 * Owner only, by construction: this reads what people sent *her*, and a
 * companion has no business seeing who else in the family has been cheering.
 * Capped, because a home screen is not an inbox.
 */
export const CHEER_PAGE_SIZE = 50;

export async function readCheersFor(
  backend: SharingBackend,
  userId: string,
  pregnancyId: string,
): Promise<ReceivedCheer[] | null> {
  const membership = await liveMembership(backend, userId, pregnancyId);
  if (!membership || membership.role !== "owner") return null;

  return backend.cheersOf(pregnancyId, CHEER_PAGE_SIZE);
}

/** Mark everything on the owner's pregnancy as seen. Owner only. */
export async function markCheersSeen(
  backend: SharingBackend,
  pregnancyId: string,
  now: number,
): Promise<void> {
  await backend.markCheersSeen(pregnancyId, now);
}
