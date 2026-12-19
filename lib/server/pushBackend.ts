import "server-only";

import { and, asc, eq, gt, gte, inArray, isNull, lt, lte, notInArray, or, sql } from "drizzle-orm";

import type { Database } from "./db";
import { companionSnapshots, pregnancies, pregnancyMembers, pushReminders, pushSubscriptions, syncRecords } from "./schema";
import type { PushCategory } from "@/lib/push/categories";
import { AccountWriteDenied } from "./accountWrite";
import { isSchemaBehindError } from "./sharingBackend";

// BUILD-PLAN B5, W5 — the storage half of push.
//
// Same cut as V2's `sharingBackend.ts`: `push.ts` holds the decisions —
// what a subscription upsert may and may not overwrite, what "due" means, when
// an endpoint gets pruned — and this file holds every query against
// `pushSubscriptions` and `pushReminders`. `push.test.ts` runs the real
// `push.ts` over a Map.
//
// **`upsertSubscription`'s one rule stays load-bearing here, not merely
// documented.** An anonymous POST to `/api/v1/push` is normal — a device that
// has not signed in must still be able to subscribe (B5) — and the
// consequence, found the hard way, is that a plain overwrite on a duplicate
// endpoint let ANY anonymous replay of a known endpoint null out that row's
// `userId`, detaching it from account deletion forever. The fix is
// `coalesce`: an incoming NULL never overwrites a stored owner. It has to live
// in the write itself (`ON DUPLICATE KEY UPDATE`, not read-then-write),
// because two requests racing on the same endpoint must not both read the old
// owner and then have the anonymous one win.

export interface DueReminder {
  id: string;
  endpoint: string;
  category: PushCategory;
  sentAt: number | null;
  /** Count before LIMIT, so the route can report the entire backlog. */
  totalDue: number;
  /** When it was due — N5's give-up rule needs it. */
  fireAt: number;
}

/** 0.13: the pregnancy notifications a pause holds. Product notices (`avisos`) are not held. */
export const PAUSE_HELD_CATEGORIES: readonly PushCategory[] = ["consejos", "recordatorios", "mimos"];

// sentAt: NULL = never tried, positive = finished (including legacy stamps),
// negative = leased until -sentAt epoch ms. Release shortens that deadline
// to the next millisecond, retaining retry order without changing fireAt.
export const LEASE_MS = 60_000;

function available(now: number) {
  return or(isNull(pushReminders.sentAt),
    and(lt(pushReminders.sentAt, 0), gte(pushReminders.sentAt, -now)));
}

function holdsLease(id: string, lease: number) {
  return and(eq(pushReminders.id, id), lt(pushReminders.sentAt, 0), eq(pushReminders.sentAt, lease));
}

// A finished event beats every lease. Otherwise keep the latest deadline
// (a live lease beats expired ones), then the destination on a tie.
export function preferMarker(candidate: number | null, current: number | null): boolean {
  if (candidate === null || (current !== null && current > 0)) return false;
  return current === null || candidate > 0 || candidate < current;
}

export interface PushBackend {
  /**
   * Create or update a subscription, keyed by endpoint. On an existing row,
   * `userId` is coalesced — an incoming `null` never overwrites a stored,
   * non-null owner — and every other field is a plain overwrite.
   */
  upsertSubscription(input: {
    refreshOnly?: boolean;
    endpoint: string;
    p256dh: string;
    auth: string;
    categories: PushCategory[];
    userId: string | null;
  }): Promise<void>;
  /** Every reminder scheduled for this endpoint, sent or not. */
  deleteAllReminders(endpoint: string): Promise<void>;
  deleteSubscriptionRow(endpoint: string): Promise<void>;
  /** This endpoint's not-yet-sent reminders for one category. */
  deletePendingReminders(endpoint: string, category: PushCategory): Promise<void>;
  /** Serialize replacement with other schedules/rotation on the subscription row. */
  replacePendingReminders(endpoint: string, category: PushCategory, fireAt: number[]): Promise<void>;
  insertReminders(
    rows: { id: string; endpoint: string; category: PushCategory; fireAt: number }[],
  ): Promise<void>;
  dueReminders(now: number, limit: number): Promise<DueReminder[]>;
  /**
   * `paused` (0.13): the reminder is a pregnancy notification and the
   * subscription's account is held by a pause (`pausedAmong`), read in the
   * claim's own transaction after the subscription row lock, alongside the
   * opt-ins — never from the due snapshot.
   */
  claim(row: DueReminder, at: number): Promise<{ lease: number; categories: PushCategory[]; paused: boolean } | null>;
  markSent(id: string, lease: number, sentAt: number): Promise<void>;
  /** Omit restore for a failed attempt. Pass the prior stamp for a deferral. */
  release(id: string, lease: number, restore?: number | null): Promise<void>;
  expireSubscription(row: DueReminder, lease: number): Promise<void>;
  pruneSentBefore(before: number): Promise<void>;
  /** Every endpoint this account currently has subscribed. */
  subscriptionEndpointsOf(userId: string): Promise<string[]>;
  /**
   * The stored owner and opt-ins of one endpoint, or null when it is not
   * subscribed. Used by `rotateSubscription` to carry them to the new endpoint.
   */
  subscriptionOf(
    endpoint: string,
  ): Promise<{ userId: string | null; categories: PushCategory[] } | null>;
  /**
   * Re-point reminders and claimed/sent markers from `from` to `to`, keeping
   * their id, category, time and sentAt. Claimed/sent beats pending on overlap.
   *
   * An equal pending (category, fireAt) is kept only once. The app may have
   * re-posted the destination schedule before rotation; its pending duplicate
   * must not survive a claim on either endpoint. Already-started network sends
   * on both endpoints cannot be cancelled by a database operation.
   */
  moveUnsentReminders(from: string, to: string): Promise<void>;
  /** Atomic rotation, including opt-ins, pending reminders and old-row deletion. */
  rotateSubscription(oldEndpoint: string, next: { endpoint: string; p256dh: string; auth: string }): Promise<"rotated" | "unknown">;
}

// Force rollback of any provisional destination when the old endpoint vanished.
class UnknownRotationEndpoint extends Error {}

export class UnknownPushSubscription extends Error {}

/** The real thing. Constructed once per request. */
export function drizzlePushBackend(database: Database, guardedOwners?: readonly string[]): PushBackend {
  return {
    async upsertSubscription(input) {
      await database.transaction(async (tx) => {
      const values = {
        id: crypto.randomUUID(), userId: input.userId, endpoint: input.endpoint,
        p256dh: input.p256dh, auth: input.auth, categories: input.categories,
        lastSeenAt: new Date(),
      };
      // Claim the unique endpoint before any locking read. Two first anonymous
      // requests otherwise share missing-key gap locks and deadlock on INSERT.
      // An existing row is unchanged until the owner guards below pass; a
      // refusal rolls this reservation back with the surrounding transaction.
      if (!input.refreshOnly) {
        await tx.insert(pushSubscriptions).values(values)
          .onDuplicateKeyUpdate({ set: { endpoint: input.endpoint } });
      }
      const [existing] = await tx.select({ userId: pushSubscriptions.userId }).from(pushSubscriptions)
        .where(eq(pushSubscriptions.endpoint, input.endpoint)).for("update");
      // Never rely on the route's earlier owner lookup for existence. A
      // deletion may have committed while the request waited for its locks.
      if (input.refreshOnly && !existing) throw new UnknownPushSubscription();
      if (existing?.userId && guardedOwners && !guardedOwners.includes(existing.userId)) throw new AccountWriteDenied();
      // Account switching signs out/unsubscribes first. A captured endpoint
      // cannot be rebound from one non-null owner to another by a plain POST.
      if (existing?.userId && input.userId && existing.userId !== input.userId) throw new AccountWriteDenied();
      await tx
        .insert(pushSubscriptions)
        .values(values)
        .onDuplicateKeyUpdate({
          set: {
            // K14 — `coalesce`, not an overwrite. See the file comment above
            // for the bug this guards against: an anonymous POST replaying a
            // captured endpoint must not detach it from its owner.
            userId: sql`coalesce(values(\`userId\`), \`userId\`)`,
            p256dh: input.p256dh,
            auth: input.auth,
            categories: input.categories,
            lastSeenAt: new Date(),
          },
        });
      });
    },

    async deleteAllReminders(endpoint) {
      await database.delete(pushReminders).where(eq(pushReminders.endpoint, endpoint));
    },

    async deleteSubscriptionRow(endpoint) {
      await database.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint));
    },

    async deletePendingReminders(endpoint, category) {
      await database
        .delete(pushReminders)
        .where(
          and(
            eq(pushReminders.endpoint, endpoint),
            eq(pushReminders.category, category),
            or(isNull(pushReminders.sentAt), lt(pushReminders.sentAt, 0)),
          ),
        );
    },

    async insertReminders(rows) {
      if (rows.length === 0) return;
      await database.insert(pushReminders).values(rows);
    },

    async replacePendingReminders(endpoint, category, fireAt) {
      await database.transaction(async (tx) => {
        // This existing, unique endpoint row is the mutex across server
        // processes. A JS queue would only serialize one process's requests.
        const [subscription] = await tx.select({ id: pushSubscriptions.id, userId: pushSubscriptions.userId })
          .from(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint)).for("update");
        if (!subscription) return;
        if (subscription.userId && guardedOwners && !guardedOwners.includes(subscription.userId)) throw new AccountWriteDenied();
        // Lock rows before inspecting sentAt: a dispatch claiming an old row
        // must finish its claim before we decide whether to replace it.
        const existing = await tx.select({ fireAt: pushReminders.fireAt, sentAt: pushReminders.sentAt })
          .from(pushReminders).where(and(eq(pushReminders.endpoint, endpoint), eq(pushReminders.category, category))).for("update");
        // Reposting an identical event must preserve its lease and retry
        // order. Omitting it cancels even an abandoned or in-flight claim.
        const wanted = new Set(fireAt);
        const keep = new Set(existing.filter((row) =>
          row.sentAt !== null && (row.sentAt > 0 || wanted.has(row.fireAt)),
        ).map((row) => row.fireAt));
        await tx.delete(pushReminders).where(and(
          eq(pushReminders.endpoint, endpoint), eq(pushReminders.category, category),
          or(isNull(pushReminders.sentAt), and(lt(pushReminders.sentAt, 0),
            wanted.size ? notInArray(pushReminders.fireAt, [...wanted]) : undefined)),
        ));
        const rows = [...wanted].filter((at) => !keep.has(at)).map((at) => ({
          id: crypto.randomUUID(), endpoint, category, fireAt: at,
        }));
        if (rows.length > 0) await tx.insert(pushReminders).values(rows);
      });
    },

    async rotateSubscription(oldEndpoint, next) {
      try {
      return await database.transaction<"rotated" | "unknown">(async (tx) => {
        // Claim/lock endpoints in one order, including an absent destination.
        // Locking its missing-key gap before INSERT lets concurrent anonymous
        // rotations share gap locks and then deadlock trying to create it.
        const locked = new Map<string, { userId: string | null; categories: PushCategory[] }>();
        for (const endpoint of [...new Set([oldEndpoint, next.endpoint])].sort()) {
          if (endpoint !== oldEndpoint) {
            // Existing owner, keys and categories are untouched before guards.
            await tx.insert(pushSubscriptions).values({
              id: crypto.randomUUID(), userId: null, endpoint,
              p256dh: next.p256dh, auth: next.auth, categories: [], lastSeenAt: new Date(),
            }).onDuplicateKeyUpdate({ set: { endpoint } });
          }
          const [row] = await tx.select({ userId: pushSubscriptions.userId, categories: pushSubscriptions.categories })
            .from(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint)).for("update");
          if (!row && endpoint === oldEndpoint) throw new UnknownRotationEndpoint();
          if (row) locked.set(endpoint, row);
        }
        const old = locked.get(oldEndpoint)!;
        const destination = locked.get(next.endpoint);
        for (const owner of [old.userId, destination?.userId]) {
          if (owner && guardedOwners && !guardedOwners.includes(owner)) throw new AccountWriteDenied();
        }
        const backend = drizzlePushBackend(tx as unknown as Database, guardedOwners);
        await backend.upsertSubscription({ ...next, userId: old.userId, categories: old.categories });
        if (next.endpoint === oldEndpoint) return "rotated";
        await backend.moveUnsentReminders(oldEndpoint, next.endpoint);
        await backend.deleteAllReminders(oldEndpoint);
        await backend.deleteSubscriptionRow(oldEndpoint);
        return "rotated";
      });
      } catch (error) {
        // Returning unknown inside the transaction could commit a new anonymous
        // destination despite there being no old subscription to authorize it.
        if (error instanceof UnknownRotationEndpoint) return "unknown";
        throw error;
      }
    },

    async dueReminders(now, limit) {
      return database
        .select({
          id: pushReminders.id,
          endpoint: pushReminders.endpoint,
          category: pushReminders.category,
          sentAt: pushReminders.sentAt,
          totalDue: sql<number>`count(*) over ()`.mapWith(Number),
          fireAt: pushReminders.fireAt,
        })
        .from(pushReminders)
        .innerJoin(
          pushSubscriptions,
          eq(pushSubscriptions.endpoint, pushReminders.endpoint),
        )
        .where(and(lte(pushReminders.fireAt, now), available(now)))
        // Queue failures behind waiting work, even across processes and LIMITs.
        .orderBy(asc(sql`coalesce(-${pushReminders.sentAt}, ${pushReminders.fireAt})`),
          asc(pushReminders.fireAt), asc(pushReminders.id))
        .limit(limit);
    },

    // At least once, almost always exactly once. Overlapping runs cannot
    // both send during a live lease. A crash after provider acceptance but
    // before markSent can cause one duplicate after expiry. That is better
    // than silently missing a control reminder.
    async claim(row, at) {
      return database.transaction(async (tx) => {
        // Same lock order as replacement/rotation. No network I/O under lock.
        const [sub] = await tx.select({ categories: pushSubscriptions.categories, userId: pushSubscriptions.userId })
          .from(pushSubscriptions).where(eq(pushSubscriptions.endpoint, row.endpoint)).for("update");
        if (!sub) return null;
        const lease = -(at + LEASE_MS);
        const [result] = await tx.update(pushReminders).set({ sentAt: lease }).where(and(
          eq(pushReminders.id, row.id), eq(pushReminders.endpoint, row.endpoint),
          row.sentAt === null ? isNull(pushReminders.sentAt) : eq(pushReminders.sentAt, row.sentAt),
          lte(pushReminders.fireAt, at), available(at),
        ));
        if (!result.affectedRows) return null;
        // 0.13: the pause is read here, at claim time, with the opt-ins.
        const paused = sub.userId !== null && PAUSE_HELD_CATEGORIES.includes(row.category)
          && await heldByPause(tx as unknown as Database, sub.userId);
        return { lease, categories: sub.categories, paused };
      });
    },

    async markSent(id, lease, sentAt) {
      await database.update(pushReminders).set({ sentAt }).where(holdsLease(id, lease));
    },

    async release(id, lease, restore = lease + LEASE_MS - 1) {
      // Failed attempts move back in the queue. A deferral restores the
      // exact pre-claim stamp, including NULL for a first attempt.
      await database.update(pushReminders).set({ sentAt: restore })
        .where(holdsLease(id, lease));
    },

    async expireSubscription(row, lease) {
      await database.transaction(async (tx) => {
        // A late 410 must not erase a rotated endpoint or a newer claim.
        await tx.select({ id: pushSubscriptions.id }).from(pushSubscriptions)
          .where(eq(pushSubscriptions.endpoint, row.endpoint)).for("update");
        const [held] = await tx.select({ endpoint: pushReminders.endpoint }).from(pushReminders)
          .where(holdsLease(row.id, lease)).for("update");
        if (!held) return;
        if (held.endpoint !== row.endpoint) {
          await tx.update(pushReminders).set({ sentAt: lease + LEASE_MS - 1 })
            .where(holdsLease(row.id, lease));
          return;
        }
        await tx.delete(pushReminders).where(eq(pushReminders.endpoint, row.endpoint));
        await tx.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, row.endpoint));
      });
    },

    async pruneSentBefore(before) {
      await database
        .delete(pushReminders)
        .where(and(gt(pushReminders.sentAt, 0), lt(pushReminders.sentAt, before)));
    },

    async subscriptionEndpointsOf(userId) {
      const rows = await database
        .select({ endpoint: pushSubscriptions.endpoint })
        .from(pushSubscriptions)
        .where(eq(pushSubscriptions.userId, userId));
      return rows.map((row) => row.endpoint);
    },

    async subscriptionOf(endpoint) {
      const [row] = await database
        .select({
          userId: pushSubscriptions.userId,
          categories: pushSubscriptions.categories,
        })
        .from(pushSubscriptions)
        .where(eq(pushSubscriptions.endpoint, endpoint))
        .limit(1);
      return row ? { userId: row.userId, categories: row.categories } : null;
    },

    async moveUnsentReminders(from, to) {
      // The historical method name also carries claimed/sent markers. A
      // claim stamps sentAt BEFORE network I/O, so discarding that row during
      // rotation would let a duplicate destination event send a second time.
      const fields = {
        id: pushReminders.id,
        category: pushReminders.category,
        fireAt: pushReminders.fireAt,
        sentAt: pushReminders.sentAt,
      };
      const existing = await database.select(fields).from(pushReminders)
        .where(eq(pushReminders.endpoint, to)).for("update");
      const moving = await database.select(fields).from(pushReminders)
        .where(eq(pushReminders.endpoint, from)).for("update");
      const all = [...existing, ...moving];
      const chosen = new Map<string, (typeof all)[number]>();
      for (const row of all) {
        const key = `${row.category}|${row.fireAt}`;
        const previous = chosen.get(key);
        // Prefer a claimed/sent row over a pending duplicate; otherwise keep
        // the destination's canonical ID. Never manufacture a fresh event.
        if (!previous || preferMarker(row.sentAt, previous.sentAt)) chosen.set(key, row);
      }
      const duplicateIds = all.filter((row) => chosen.get(`${row.category}|${row.fireAt}`)?.id !== row.id).map((row) => row.id);
      if (duplicateIds.length > 0) await database.delete(pushReminders).where(inArray(pushReminders.id, duplicateIds));
      // Preserve the winning claim ID and sentAt. If its in-flight send later
      // fails, release(id, lease) requeues that same marker on the NEW endpoint.
      // Network sends already started on BOTH endpoints cannot be unsent.
      await database.update(pushReminders).set({ endpoint: to })
        .where(eq(pushReminders.endpoint, from));
    },
  };
}

/**
 * 0.13 — is this account held by a pause, read inside `claim()`'s
 * transaction? Code deployed before migration 0020 has no pause column:
 * nobody can be paused yet, so nothing is held and dispatch never fails on
 * it. Any other error is a real failure and is rethrown (the dispatcher
 * releases the lease and counts it as failed).
 */
export async function heldByPause(connection: Database, userId: string): Promise<boolean> {
  try {
    return (await pausedAmong(connection, [userId])).has(userId);
  } catch (error) {
    if (isSchemaBehindError(error)) return false;
    throw error;
  }
}

/**
 * 0.13 — which of these accounts get no pregnancy notifications right now:
 *  (a) the owner of a paused pregnancy;
 *  (b) a live non-owner member all of whose accompanied pregnancies are
 *      paused, who does not track her own pregnancy (no snapshot with a week
 *      or due date, and no live synced `pregnancy` record).
 * Throws as the database throws.
 */
export async function pausedAmong(connection: Database, userIds: readonly string[]): Promise<Set<string>> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return new Set();
  // (a) owners of a paused pregnancy, and every user's own pregnancy with
  // whether it carries real data (a companion who opened Familia owns an
  // empty one).
  const owned = await connection
    .select({
      ownerUserId: pregnancies.ownerUserId,
      pausedAt: pregnancies.pausedAt,
      week: companionSnapshots.week,
      dueDate: companionSnapshots.dueDate,
    })
    .from(pregnancies)
    .leftJoin(companionSnapshots, eq(companionSnapshots.pregnancyId, pregnancies.id))
    .where(inArray(pregnancies.ownerUserId, ids));
  const paused = new Set<string>();
  const ownsActive = new Set<string>();
  for (const row of owned) {
    if (row.pausedAt !== null) paused.add(row.ownerUserId);
    else if (row.week !== null || row.dueDate !== null) ownsActive.add(row.ownerUserId);
  }
  // (b) live non-owner members, and whether each accompanied pregnancy is paused.
  const accompanied = await connection
    .select({ userId: pregnancyMembers.userId, pausedAt: pregnancies.pausedAt })
    .from(pregnancyMembers)
    .innerJoin(pregnancies, eq(pregnancies.id, pregnancyMembers.pregnancyId))
    .where(and(
      inArray(pregnancyMembers.userId, ids),
      isNull(pregnancyMembers.revokedAt),
      sql`${pregnancyMembers.role} <> 'owner'`,
    ));
  const anyLive = new Set<string>();
  const anyPaused = new Set<string>();
  for (const row of accompanied) {
    if (row.pausedAt === null) anyLive.add(row.userId);
    else anyPaused.add(row.userId);
  }
  const candidates = [...anyPaused].filter((userId) => !anyLive.has(userId) && !ownsActive.has(userId));
  if (candidates.length === 0) return paused;
  // A pregnant user who accepted someone's invite but never published a
  // snapshot still tracks her own pregnancy if her phone syncs one. Her own
  // reminders are never held for someone else's pause; her phone silences
  // the companion's part itself.
  const tracking = await connection
    .select({ userId: syncRecords.userId })
    .from(syncRecords)
    .where(and(
      inArray(syncRecords.userId, candidates),
      eq(syncRecords.store, "pregnancy"),
      isNull(syncRecords.deletedAt),
    ));
  const tracksOwn = new Set(tracking.map((row) => row.userId));
  for (const userId of candidates) {
    if (!tracksOwn.has(userId)) paused.add(userId);
  }
  return paused;
}
