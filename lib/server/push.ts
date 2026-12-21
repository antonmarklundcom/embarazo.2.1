import "server-only";

import type { DueReminder, PushBackend } from "./pushBackend";
import {
  acceptsCategory,
  normaliseCategories,
  type PushCategory,
} from "@/lib/push/categories";
import { vapidFromEnv, vapidHeaders, type VapidKeys } from "@/lib/push/vapid";

// BUILD-PLAN B5 — the server half of push.
//
// What the server knows, in full: an endpoint, its category opt-ins, and a
// list of "poke this endpoint at this time, about this kind of thing". It does
// not know what any notification says, which appointment a reminder is for, or
// what week anyone is in — the service worker composes the sentence locally
// when the poke arrives (see app/sw.ts). That is what makes server-scheduled
// reminders possible without reading `syncRecords.payload` (§4.3).
//
// Push is optional infrastructure: with VAPID_* unset the routes 404 and the
// app is unchanged, exactly like DATABASE_URL and AUTH_SECRET.
//
// W5: every function that touches storage below takes a `PushBackend`
// (`lib/server/pushBackend.ts`) rather than a `Database`, the same cut V2 gave
// `sharing.ts`. `push.test.ts` runs these functions, unchanged, over a Map.

export function isPushConfigured(): boolean {
  return vapidFromEnv(process.env) !== null;
}

/** The key the browser needs to subscribe. Public by definition. */
export function publicVapidKey(): string | null {
  return vapidFromEnv(process.env)?.publicKey ?? null;
}

// ---------------------------------------------------------------------------
// Subscriptions
// ---------------------------------------------------------------------------

export interface SubscriptionInput {
  refreshOnly?: boolean;
  endpoint: string;
  p256dh: string;
  auth: string;
  categories: string[];
  /** Null for a device with no account — push does not require one. */
  userId: string | null;
}

/**
 * Create or update a subscription, keyed by endpoint.
 *
 * Keyed by endpoint rather than by user because that is what a push
 * subscription *is*: one browser on one device. The same person on two phones
 * has two, and one phone shared by two accounts has one.
 *
 * The rule that must survive an anonymous replay — an incoming `null` userId
 * must never un-own an existing subscription — lives in `backend.
 * upsertSubscription`'s contract (`pushBackend.ts`), the same place A3 puts
 * last-write-wins: it is a write-time guarantee, not something this function
 * could enforce by reading first.
 */
export async function saveSubscription(
  backend: PushBackend,
  input: SubscriptionInput,
): Promise<void> {
  const categories = normaliseCategories(input.categories);
  await backend.upsertSubscription({ ...input, categories });
}

/**
 * Remove a subscription and everything scheduled for it.
 *
 * Deleting the reminders too is the point: leaving them would keep poking an
 * endpoint whose owner has just told us to stop, and for an anonymous
 * subscription there is no account whose deletion would ever clean them up.
 */
export async function deleteSubscription(
  backend: PushBackend,
  endpoint: string,
): Promise<void> {
  await backend.deleteAllReminders(endpoint);
  await backend.deleteSubscriptionRow(endpoint);
}

export interface RotationInput {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/**
 * The push service replaced this browser's subscription (`pushsubscriptionchange`
 * in `app/sw.ts`): carry everything the old row stood for to the new endpoint.
 *
 * What moves: the owner (`userId`, null stays null), the category opt-ins, and
 * the old endpoint's not-yet-sent reminders — re-pointed, so their ids, times
 * and categories are unchanged and the server still learns nothing new. A
 * reminder the new endpoint already has unsent (same category and time — the
 * app re-posted its schedule before this call arrived) is dropped rather than
 * moved, so the queue never holds the same poke twice. What
 * also moves claimed/sent markers with their IDs and timestamps, suppressing
 * matching pending events and preserving failed-send retry at the new endpoint. If `oldEndpoint` is not stored this does nothing and says so —
 * the caller must not be able to mint a subscription out of thin air, and the
 * app's own start-up refresh (`refreshWeeklyTips`) is the fallback for a
 * device the server never knew.
 *
 * Order matters for failure: the new row exists and owns the reminders before
 * the old one is deleted, so a crash half-way leaves a duplicate subscription
 * (harmless: a dead endpoint answers 404/410 and is pruned at dispatch), never
 * a silent loss of the schedule.
 *
 * `now` is unused today; it is in the signature so a future audit trail or
 * lastSeen stamp does not change every caller.
 */
export async function rotateSubscription(
  backend: PushBackend,
  oldEndpoint: string,
  newSub: RotationInput,
  now: number,
): Promise<"rotated" | "unknown"> {
  void now;
  return backend.rotateSubscription(oldEndpoint, newSub);
}

// ---------------------------------------------------------------------------
// Reminders
// ---------------------------------------------------------------------------

/**
 * Replace this endpoint's pending reminders for a category.
 *
 * Replace, not append: the device re-sends its whole schedule whenever the
 * underlying data changes, so a control that moved does not leave yesterday's
 * poke behind. Already-sent rows are left alone as a record that we sent them.
 */
export async function scheduleReminders(
  backend: PushBackend,
  endpoint: string,
  category: PushCategory,
  fireAtList: number[],
): Promise<void> {
  await backend.replacePendingReminders(endpoint, category, fireAtList);
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

/** N5: how long a reminder that keeps failing is retried before it is dropped. */
export const GIVE_UP_AFTER_MS = 24 * 60 * 60 * 1000;

// Allow a final 10 s fetch plus pruning and maintenance within the route.
export const CLAIM_BUDGET_MS = 20_000;
export const DISPATCH_CONCURRENCY = 4;

export interface DispatchResult {
  /** Due at the snapshot, including rows beyond the batch limit. */
  due: number;
  /** Snapshot backlog not attempted before the batch or time limit. */
  left: number;
  sent: number;
  /** Endpoints the push service reported as gone; they were deleted. */
  expired: number;
  failed: number;
  /** 0.13: pregnancy notifications not sent because her tracking is paused. */
  held?: number;
}

/**
 * Dispatch a bounded batch of due reminders.
 *
 * Called by a scheduled request to `/api/v1/push/dispatch`. Each poke carries
 * no body — the service worker decides what to say.
 */
export async function dispatchDueReminders(
  backend: PushBackend,
  now: number,
  send: PushSender = fetchSender,
  limit = 200,
): Promise<DispatchResult> {
  const keys = vapidFromEnv(process.env);
  if (!keys) return { due: 0, sent: 0, expired: 0, failed: 0, left: 0 };

  const start = performance.now();
  let due: DueReminder[];
  try {
    due = await backend.dueReminders(now, limit);
  } catch {
    // No rows were observed. Count the failed read once and let the route
    // continue with pruning and maintenance.
    return { due: 0, sent: 0, expired: 0, failed: 1, left: 0 };
  }
  const total = due[0]?.totalDue ?? 0;
  let cursor = 0;
  let deferred = 0;
  let sent = 0;
  let expired = 0;
  let failed = 0;
  let held = 0;

  async function worker(signingKeys: VapidKeys) {
    while (cursor < due.length) {
      const elapsed = Math.floor(performance.now() - start);
      if (elapsed >= CLAIM_BUDGET_MS) return;
      const row = due[cursor++]!;
      let lease: number | undefined;
      let restore: number | null | undefined;
      try {
        const claim = await backend.claim(row, now + elapsed);
        if (!claim) continue; // cancelled, moved, or taken by another worker
        lease = claim.lease;
        // A lock wait may outlast the budget. Preserve the queue position
        // because this worker never attempted delivery.
        if (performance.now() - start >= CLAIM_BUDGET_MS) {
          deferred += 1;
          restore = row.sentAt;
          await backend.release(row.id, lease, restore);
          return;
        }

        // The locked subscription supplies opt-ins, never the due snapshot.
        // Exactly 24 h is still eligible. Even 1 ms later is too late.
        if (now - row.fireAt > GIVE_UP_AFTER_MS || !acceptsCategory(claim.categories ?? [], row.category)) {
          await backend.markSent(row.id, lease, now);
          continue;
        }
        // 0.13: while her pregnancy is paused, no pregnancy notification goes
        // to her phones or to companions who only accompany paused
        // pregnancies, whatever any phone scheduled. Read at claim time with
        // the opt-ins; finished like an opt-out, so it is never sent later.
        if (claim.paused) {
          await backend.markSent(row.id, lease, now);
          held += 1;
          continue;
        }

        const outcome = await send(row.endpoint, signingKeys, now);
        if (outcome === "gone") {
          await backend.expireSubscription(row, lease);
          expired += 1;
        } else if (outcome === "sent") {
          await backend.markSent(row.id, lease, now);
          sent += 1;
        } else {
          await backend.release(row.id, lease);
          failed += 1;
        }
      } catch {
        failed += 1;
        if (lease !== undefined) {
          try {
            await backend.release(row.id, lease, restore);
          } catch {
            // If storage is still unavailable the lease expires on its own.
          }
        }
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(DISPATCH_CONCURRENCY, due.length) }, () => worker(keys)));
  return { due: total, sent, expired, failed, left: total - cursor + deferred, ...(held > 0 ? { held } : {}) };
}

export { PAUSE_HELD_CATEGORIES } from "./pushBackend";

export type SendOutcome = "sent" | "gone" | "failed";
export type PushSender = (
  endpoint: string,
  keys: VapidKeys,
  now: number,
) => Promise<SendOutcome>;

/** The real sender. Swapped for a fake in tests. */
export const fetchSender: PushSender = async (endpoint, keys, now) => {
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: vapidHeaders(endpoint, keys, {}, now),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 404 || res.status === 410) return "gone";
    return res.ok ? "sent" : "failed";
  } catch {
    return "failed";
  }
};

/** Housekeeping: forget reminders that were sent long ago. */
export async function pruneSentReminders(
  backend: PushBackend,
  before: number,
): Promise<void> {
  await backend.pruneSentBefore(before);
}

// ---------------------------------------------------------------------------
// PR-5b — the one poke the device cannot schedule
// ---------------------------------------------------------------------------

/**
 * Poke the owner's devices because a cheer just arrived.
 *
 * Every other reminder in this table is scheduled by the device that wants it,
 * which is what keeps §4.3 intact: the server is told a time and never a
 * reason. A cheer is the exception in one direction only — the *time* is
 * something only the server can know, because it is the moment somebody else
 * pressed a button on their own phone. It still learns nothing new by
 * scheduling it: it wrote the `companionCheers` row a line earlier.
 *
 * The poke carries no body, exactly like the others. The service worker
 * notices the unseen cheer for itself (`app/sw.ts`) and writes the sentence.
 * That is not ceremony — a payload would mean this table starts carrying text,
 * and the next feature would put a name in it.
 *
 * `fireAt: now` rather than an immediate send, so a cheer rides the same
 * dispatcher, retry and opt-in path as everything else. The cost is the
 * dispatch interval; the benefit is that `acceptsCategory` is enforced in
 * exactly one place for every notification the product sends.
 *
 * Appends rather than replaces: `scheduleReminders` is a wholesale replace per
 * category, and two cheers arriving a minute apart are two events. Best-effort
 * by design — a failure here must never fail the cheer itself, which is
 * already stored and already visible in her app.
 */
export async function scheduleCheerPoke(
  backend: PushBackend,
  ownerUserId: string,
  now: number,
): Promise<void> {
  try {
    const endpoints = await backend.subscriptionEndpointsOf(ownerUserId);
    if (endpoints.length === 0) return;

    await backend.insertReminders(
      endpoints.map((endpoint) => ({
        id: crypto.randomUUID(),
        endpoint,
        category: "mimos" as const,
        fireAt: now,
      })),
    );
  } catch {
    // The cheer is already saved and already in her app. A push that failed to
    // enqueue is a missed notification, not a lost message.
  }
}

// ---------------------------------------------------------------------------
// Owner acceptance — "Probar avisos"
// ---------------------------------------------------------------------------

export type TestPokeOutcome =
  | "sent"
  | "unconfigured"
  | "not-subscribed"
  | "gone"
  | "failed";

/**
 * Send one poke, now, to a device the signed-in account owns.
 *
 * The only way a real phone can prove that notifications reach it, open the
 * right screen and stop after "Desactivar avisos" without waiting for a week
 * to turn over or editing a real control date. Same rules as every other
 * poke: no body (the service worker writes the words), and only to an endpoint
 * that is already stored under this account — never an arbitrary URL, and
 * never somebody else's device. An endpoint the push service reports gone is
 * deleted, exactly as the dispatcher would.
 */
export async function sendTestPoke(
  backend: PushBackend,
  userId: string,
  endpoint: string,
  now: number,
  send: PushSender = fetchSender,
): Promise<TestPokeOutcome> {
  const keys = vapidFromEnv(process.env);
  if (!keys) return "unconfigured";

  const owned = await backend.subscriptionEndpointsOf(userId);
  if (!owned.includes(endpoint)) return "not-subscribed";

  const outcome = await send(endpoint, keys, now);
  if (outcome === "gone") {
    await deleteSubscription(backend, endpoint);
    return "gone";
  }
  return outcome;
}
