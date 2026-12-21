import "server-only";

import { and, eq, isNotNull, isNull, lt, lte, ne, or, sql, type SQL } from "drizzle-orm";

import type { Database } from "./db";
import { deleteAccountData, drizzleAccountExecutor } from "./account";
import { isMissingTableError } from "./photos";
import { accountActivity, accounts, users } from "./schema";

// Plan item 4.5, owner decision 6 (20 December 2026): an account nobody has
// used for 24 months is deleted, after ONE e-mail 30 days before. Shipped
// SWITCHED OFF behind the `inactive_account_retention` flag; a lawyer still
// has to confirm the period.
//
// "Inactive" is measured from `accountActivity.lastActiveAt`, stamped by an
// authenticated sync request or app open. Neither existing signal is enough on
// its own: the sign-in callback rewrites `healthDataConsentAt`, but sessions
// are long-lived JWTs, so a woman who syncs every day may not have signed in
// for two years; and `syncRecords.serverUpdatedAt` moves only when she writes,
// not when she reads. Measuring from either would delete active accounts.
//
// Safety rules, each with a test in accountActivity.test.ts:
//   * Flag off: nothing but the flag read; nothing e-mailed, nothing deleted.
//   * Never deleted without a recorded warning (`warnedAt` is written only
//     after the provider accepted the message), at least 30 days old, and no
//     activity since the warning was decided (`lastActiveAt = warnedActiveAt`,
//     rechecked under the user-row lock).
//   * No e-mail address, an unverified one (no `emailVerified` and no OAuth
//     link), an admin, or a failed send: never warned, so never deleted.
//   * Two overlapping runs: the warning is claimed with a conditional UPDATE
//     (one e-mail); the deletion rechecks under `FOR UPDATE` (one deletion).
//   * A warning older than 90 days that was not followed through (the flag was
//     off in between) is renewed, never acted on.
//   * Deletion goes through `deleteAccountData`, the existing path, inside a
//     transaction exactly like `finishMaintenanceDeletions`.
//
// The rules are written twice, on purpose and side by side: as plain functions
// (used by the test store and as the reference) and as SQL (used by the real
// store). test/mysql/retention.test.ts checks the SQL against the same table.

const DAY_MS = 86_400_000;
export const RETENTION_DAYS = 730; // 24 months
export const WARNING_LEAD_DAYS = 30;
export const WARN_AFTER_DAYS = RETENTION_DAYS - WARNING_LEAD_DAYS; // 23 months
export const STALE_WARNING_DAYS = 90;
/**
 * The e-mail says "si no entrás antes del <warning + 30 days>"; deletion waits
 * one more day, so she can still come back on the date itself.
 */
export const DELETE_GRACE_DAYS = 1;
export const WARN_CLAIM_RETRY_MS = DAY_MS;
const TOUCH_THROTTLE_MS = 60 * 60_000;
const TOUCH_TIMEOUT_MS = 1_500;
const WARN_BATCH = 10;
const DELETE_BATCH = 5;
/** A send may take 10 s (email.ts); never start one without this much left. */
const SEND_BUDGET_MS = 12_000;

// ---------------------------------------------------------------------------
// The rules, as plain functions
// ---------------------------------------------------------------------------

export interface ActivityRow {
  userId: string;
  lastActiveAt: number;
  warnClaimAt: number | null;
  warnedAt: number | null;
  warnedActiveAt: number | null;
}

export interface RetentionUser {
  id: string;
  email: string;
  emailVerified: boolean;
  /** Signed in through an OAuth provider (a row in `accounts`). */
  oauthLinked: boolean;
  /** Has a password (created by e-mail + password signup). */
  hasPassword: boolean;
  role: "user" | "admin";
  deleting: boolean;
}

const ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * The address in `users.email` is one we have reason to think reaches her:
 * confirmed by link, or the account was made by an OAuth provider (no
 * password). An OAuth link added later to a password account does NOT vouch
 * for the typed address: Auth.js links a provider to whoever is signed in,
 * whatever address the provider returns, so a mistyped, unconfirmed signup
 * address would otherwise get the warning and the deletion.
 */
export function hasWorkingAddress(user: RetentionUser): boolean {
  return !user.deleting && user.role !== "admin" && ADDRESS.test(user.email) &&
    (user.emailVerified || (user.oauthLinked && !user.hasPassword));
}

export function isDueForWarning(row: ActivityRow, now: number): boolean {
  return row.lastActiveAt <= now - WARN_AFTER_DAYS * DAY_MS &&
    (row.warnedAt === null || row.warnedAt < now - STALE_WARNING_DAYS * DAY_MS);
}

export function isClaimable(row: ActivityRow, now: number): boolean {
  return row.warnClaimAt === null || row.warnClaimAt < now - WARN_CLAIM_RETRY_MS;
}

export function isDueForDeletion(row: ActivityRow, now: number): boolean {
  return row.warnedAt !== null &&
    row.warnedAt <= now - (WARNING_LEAD_DAYS + DELETE_GRACE_DAYS) * DAY_MS &&
    row.warnedAt >= now - STALE_WARNING_DAYS * DAY_MS &&
    row.lastActiveAt === row.warnedActiveAt &&
    row.lastActiveAt <= now - RETENTION_DAYS * DAY_MS;
}

// ---------------------------------------------------------------------------
// The same rules, as SQL
// ---------------------------------------------------------------------------

function workingAddressSql(): SQL {
  return and(
    isNull(users.deletedAt),
    ne(users.role, "admin"),
    sql`${users.email} like '%_@_%._%'`,
    sql`${users.email} not like '% %'`,
    or(
      isNotNull(users.emailVerified),
      // Made by an OAuth provider (no password); see `hasWorkingAddress`.
      and(
        isNull(users.passwordHash),
        sql`exists (select 1 from ${accounts} where ${accounts.userId} = ${users.id})`,
      ),
    ),
  )!;
}

function dueForWarningSql(now: number): SQL {
  return and(
    lte(accountActivity.lastActiveAt, now - WARN_AFTER_DAYS * DAY_MS),
    or(isNull(accountActivity.warnedAt), lt(accountActivity.warnedAt, now - STALE_WARNING_DAYS * DAY_MS)),
  )!;
}

function claimableSql(now: number): SQL {
  return or(isNull(accountActivity.warnClaimAt), lt(accountActivity.warnClaimAt, now - WARN_CLAIM_RETRY_MS))!;
}

function dueForDeletionSql(now: number): SQL {
  return and(
    isNotNull(accountActivity.warnedAt),
    lte(accountActivity.warnedAt, now - (WARNING_LEAD_DAYS + DELETE_GRACE_DAYS) * DAY_MS),
    sql`${accountActivity.warnedAt} >= ${now - STALE_WARNING_DAYS * DAY_MS}`,
    eq(accountActivity.lastActiveAt, accountActivity.warnedActiveAt),
    lte(accountActivity.lastActiveAt, now - RETENTION_DAYS * DAY_MS),
  )!;
}

// ---------------------------------------------------------------------------
// Stamping activity
// ---------------------------------------------------------------------------

const lastStamped = new Map<string, number>();

/** Test seam. */
export function resetActivityThrottleForTests(): void {
  lastStamped.clear();
}

/**
 * "She used her account just now." Called from authenticated sync requests and
 * app opens. Never throws and never waits long. Writes only for a live user
 * row (a stamp racing a deletion under READ COMMITTED can still leave one
 * orphan row; it joins to no user, so it is never a candidate, and the
 * deletion plan's sweep or a later deletion removes it) and clears any pending warning:
 * activity cancels it. A skipped (throttled) stamp is safe: the throttle is
 * set only after a stamp reached the database, so `lastActiveAt` is then less
 * than an hour old and nobody is due for anything.
 */
export async function touchAccountActivity(
  database: Database,
  userId: string,
  now: number = Date.now(),
): Promise<boolean> {
  const previous = lastStamped.get(userId);
  if (previous !== undefined && now >= previous && now - previous < TOUCH_THROTTLE_MS) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      database.execute(sql`
        insert into ${accountActivity} (${sql.identifier("userId")}, ${sql.identifier("lastActiveAt")})
        select ${users.id}, ${now} from ${users}
        where ${users.id} = ${userId} and ${users.deletedAt} is null
        on duplicate key update
          ${sql.identifier("lastActiveAt")} = greatest(${accountActivity.lastActiveAt}, ${now}),
          ${sql.identifier("warnClaimAt")} = null,
          ${sql.identifier("warnedAt")} = null,
          ${sql.identifier("warnedActiveAt")} = null`),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), TOUCH_TIMEOUT_MS); }),
    ]);
    if (lastStamped.size > 10_000) lastStamped.clear();
    lastStamped.set(userId, now);
    return true;
  } catch {
    // Missing table (code deployed before migration 0022), a slow database:
    // the request it rides on must not fail for this.
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// The store the maintenance step works against
// ---------------------------------------------------------------------------

export interface WarningCandidate {
  userId: string;
  email: string;
  lastActiveAt: number;
}

export interface RetentionStore {
  deletionCandidates(now: number, limit: number): Promise<string[]>;
  /** Recheck under the account lock and delete through the existing path; 1 or 0. */
  deleteIfStillDue(userId: string, now: number): Promise<number>;
  warningCandidates(now: number, limit: number): Promise<WarningCandidate[]>;
  /** Atomic: true for exactly one caller, and only if nothing changed. */
  claimWarning(userId: string, observedActiveAt: number, now: number): Promise<boolean>;
  /** After an accepted send; false when she came back meanwhile. */
  recordWarned(userId: string, observedActiveAt: number, claimAt: number): Promise<boolean>;
}

function affected(result: unknown): number {
  const header = Array.isArray(result) ? result[0] : result;
  const rows = (header as { affectedRows?: number } | undefined)?.affectedRows;
  return typeof rows === "number" ? rows : 0;
}

export function drizzleRetentionStore(database: Database, deadline: number): RetentionStore {
  return {
    async deletionCandidates(now, limit) {
      const rows = await database
        .select({ userId: accountActivity.userId })
        .from(accountActivity)
        .innerJoin(users, eq(users.id, accountActivity.userId))
        .where(and(workingAddressSql(), dueForDeletionSql(now)))
        .limit(limit);
      return rows.map((row) => row.userId);
    },

    async deleteIfStillDue(userId, now) {
      const progress = { deadline, failed: false };
      const removed = await database.transaction(async (tx) => {
        // Locks her user row (the write barrier every account writer takes)
        // and her activity row, then rechecks every rule: a sync that
        // committed before this sees its stamp here and cancels; one after
        // finds the account marked deleting.
        const [still] = await tx
          .select({ userId: accountActivity.userId })
          .from(users)
          .innerJoin(accountActivity, eq(accountActivity.userId, users.id))
          .where(and(eq(users.id, userId), workingAddressSql(), dueForDeletionSql(now)))
          .for("update");
        if (!still) return 0;
        if (performance.now() >= deadline) throw new Error("deadline");
        const executor = drizzleAccountExecutor(tx as unknown as Database, progress);
        // Storage calls never run under the user lock (finishMaintenanceDeletions).
        const counts = await deleteAccountData({ ...executor, deletePhotoBlobs: async () => 0 }, userId);
        return counts.users ?? 0;
      });
      if (removed) {
        // The orphan-photo sweep retries any object this misses.
        await drizzleAccountExecutor(database, progress).deletePhotoBlobs(userId).catch(() => 0);
      }
      return removed;
    },

    async warningCandidates(now, limit) {
      const rows = await database
        .select({ userId: accountActivity.userId, email: users.email, lastActiveAt: accountActivity.lastActiveAt })
        .from(accountActivity)
        .innerJoin(users, eq(users.id, accountActivity.userId))
        .where(and(workingAddressSql(), dueForWarningSql(now), claimableSql(now)))
        .limit(limit);
      return rows.map((row) => ({ ...row, lastActiveAt: Number(row.lastActiveAt) }));
    },

    async claimWarning(userId, observed, now) {
      return affected(await database
        .update(accountActivity)
        .set({ warnClaimAt: now })
        .where(and(
          eq(accountActivity.userId, userId),
          eq(accountActivity.lastActiveAt, observed),
          dueForWarningSql(now),
          claimableSql(now),
        ))) === 1;
    },

    async recordWarned(userId, observed, claimAt) {
      return affected(await database
        .update(accountActivity)
        .set({ warnedAt: claimAt, warnedActiveAt: observed, warnClaimAt: null })
        .where(and(
          eq(accountActivity.userId, userId),
          eq(accountActivity.warnClaimAt, claimAt),
          eq(accountActivity.lastActiveAt, observed),
        ))) === 1;
    },
  };
}

// ---------------------------------------------------------------------------
// The dry run (works with the flag off)
// ---------------------------------------------------------------------------

export interface RetentionDryRun {
  /** Would get the warning e-mail today (if the flag were on). */
  wouldWarn: number;
  /** Would be deleted today (if the flag were on). */
  wouldDelete: number;
  /** Inactive past 23 months but with no working address (or an admin): never touched. */
  neverWithoutAddress: number;
}

/** Counts only. `null` before migration 0022 (no table). */
export async function retentionDryRun(database: Database, now: number = Date.now()): Promise<RetentionDryRun | null> {
  const count = async (where: SQL) => {
    const [row] = await database
      .select({ n: sql<number>`count(*)` })
      .from(accountActivity)
      .innerJoin(users, eq(users.id, accountActivity.userId))
      .where(where);
    return Number(row?.n ?? 0);
  };
  try {
    return {
      wouldWarn: await count(and(workingAddressSql(), dueForWarningSql(now))!),
      wouldDelete: await count(and(workingAddressSql(), dueForDeletionSql(now))!),
      neverWithoutAddress: await count(and(
        lte(accountActivity.lastActiveAt, now - WARN_AFTER_DAYS * DAY_MS),
        isNull(users.deletedAt),
        sql`not (${workingAddressSql()})`,
      )!),
    };
  } catch (error) {
    if (isMissingTableError(error)) return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// The maintenance step
// ---------------------------------------------------------------------------

export interface RetentionDeps {
  /** The flag, read fresh. Any failure must read as false. */
  enabled: () => Promise<boolean>;
  /** Hands the warning to the provider; throws unless it was accepted. */
  sendWarning: (to: string, deletionDate: string, appUrl: string) => Promise<void>;
  /** True when a mail transport is configured. */
  canSend: () => boolean;
  /** The app's public address from operator env, or null. */
  appUrl: () => string | null;
}

/** "19 de enero de 2027", in Paraguay's calendar. */
export function deletionDateLabel(at: number): string {
  return new Date(at).toLocaleDateString("es-PY", {
    day: "numeric", month: "long", year: "numeric", timeZone: "America/Asuncion",
  });
}

/**
 * One bounded pass: delete what is due, then warn who is due. Returns how many
 * accounts were deleted plus warned. Throws (after finishing the batch) when a
 * send or a deletion failed, so the maintenance result reports the step.
 */
export async function runRetention(
  store: RetentionStore,
  now: number,
  deadline: number,
  deps: RetentionDeps,
): Promise<number> {
  let enabled = false;
  try {
    enabled = (await deps.enabled()) === true;
  } catch {
    enabled = false;
  }
  if (!enabled) return 0;

  let failed = false;
  let done = 0;

  let due: string[];
  try {
    due = await store.deletionCandidates(now, DELETE_BATCH);
  } catch (error) {
    if (isMissingTableError(error)) return 0;
    throw error;
  }
  for (const userId of due) {
    if (performance.now() + 5_000 >= deadline) throw new Error("deadline");
    try {
      done += await store.deleteIfStillDue(userId, now);
    } catch {
      failed = true;
    }
  }

  // Nothing is claimed unless the mail can actually go out.
  const appUrl = deps.appUrl();
  if (deps.canSend() && appUrl) {
    const candidates = await store.warningCandidates(now, WARN_BATCH);
    const deletionDate = deletionDateLabel(now + WARNING_LEAD_DAYS * DAY_MS);
    for (const candidate of candidates) {
      if (performance.now() + SEND_BUDGET_MS >= deadline) break;
      if (!(await store.claimWarning(candidate.userId, candidate.lastActiveAt, now))) continue;
      try {
        await deps.sendWarning(candidate.email, deletionDate, appUrl);
      } catch {
        // Not recorded as warned, so never deleted. The claim stays for a
        // day, so a broken provider is not hammered every quarter hour.
        failed = true;
        continue;
      }
      // Only now is she "warned", and only if nothing happened meanwhile: a
      // stamp clears the claim, so this matches nothing and no deletion follows.
      if (await store.recordWarned(candidate.userId, candidate.lastActiveAt, now)) done += 1;
    }
  }
  if (failed) throw new Error("retention");
  return done;
}
