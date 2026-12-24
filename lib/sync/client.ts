// BUILD-PLAN A3 — the device half of sync.
//
// Everything here is best-effort by design. Sync is a background
// reconciliation, never a precondition for using the app (ARCHITECTURE.md
// §4.1): if it 401s, 404s, times out or the user has no account at all, the
// app carries on against IndexedDB exactly as it did before A3. That is the
// non-negotiable, and it is why every entry point below swallows its errors
// into `syncState.lastError` rather than throwing at a caller.

import { db, syncBookkeeping, type ConflictRow, type SyncStateRow } from "@/lib/db";
import {
  expiredDeletion,
  localBodyOf,
  mergeIncoming,
  minimalTombstone,
  toPayload,
  WITHHELD_NOTE,
  type LocalRow,
  type SyncEnvelope,
} from "./merge";
import { discardSupersededConflicts, laterDeletion, pruneRecoveryData } from "./pruning";
import {
  MAX_PUSH_RECORDS,
  payloadTooLarge,
  pullSince,
  rejectionKind,
  type PullResponse,
  type PushResponse,
  type RejectReasonKind,
  type SyncRecordInput,
} from "./protocol";
import { ACCOUNT_MISMATCH_MESSAGE, decideAccountLink } from "./link";
import { onLocalChange } from "./signal";
import { SYNCED_STORES, type SyncedStore } from "./stores";
import { SyncLifecycle } from "./lifecycle";
import { assertLocalAccountOwner, LocalAccountChanged } from "./writeGuard";
import { preserveLegacyPhotoDeletionOwner } from "./photoDeletions";
import { clearAuthStatusCache, fetchAuthStatusOrNull } from "@/lib/auth/status";
import { ACCESS_REVOKED_EVENT, VERIFIED_KEY } from "@/lib/auth/access.client";

const SYNC_URL = "/api/v1/sync";
/** Wait this long after a local edit before pushing, so typing is not chatty. */
const DEBOUNCE_MS = 3_000;

export type SyncOutcome =
  | "ok"
  /**
   * 0.9 (A15): push and pull finished, but the server would not take some
   * records (or this phone did not send them: too large). They stay dirty and
   * on this phone; `SyncSummary.rejected` and `syncState.rejected` say how many
   * and why. The account copy is not complete.
   */
  | "partial"
  | "unavailable"
  | "offline"
  | "busy"
  | "error"
  /** A6: this phone's data belongs to a different account. Nothing was sent. */
  | "account-mismatch";

/** Records the account copy is missing after a finished sync (0.9). */
export interface RejectedRecords {
  count: number;
  byKind: Partial<Record<RejectReasonKind, number>>;
}

/**
 * `syncState` plus the 0.9 count. Not an indexed field, so no Dexie schema
 * version is needed; a row written before 0.9 simply has none.
 */
export type SyncStateWithRejected = SyncStateRow & { rejected?: RejectedRecords };

export interface SyncSummary {
  outcome: SyncOutcome;
  pushed: number;
  pulled: number;
  conflicts: number;
  /** Present when `outcome` is `partial`. */
  rejected?: RejectedRecords;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let running = false;
let inFlight: Promise<SyncSummary> | null = null;
const activityListeners = new Set<() => void>();
export function subscribeSyncActivity(listener: () => void): () => void {
  activityListeners.add(listener);
  return () => { activityListeners.delete(listener); };
}
export function isSyncRunning(): boolean { return running; }
function setRunning(value: boolean): void {
  running = value;
  for (const listener of activityListeners) listener();
}
/**
 * Set when the server tells us sync is not for this visitor — no session, or
 * no account system configured at all. Sticky: there is no point re-asking every
 * three seconds. Only a sign-in signal (see `syncWhenSignedIn`: app start,
 * reconnect, focus, a route change, another tab's verified-account marker)
 * re-asks `/api/v1/auth-status` and lifts it.
 */
let unavailable = false;
/**
 * True once something told us there is a session: the server's own
 * `/api/v1/auth-status` said `signedIn`, or this phone already carries a
 * verified-account marker (a returning signed-in user, who goes straight to the
 * sync probe exactly as before). A signed-out visitor never gets here, so the
 * automatic triggers send them no `/api/v1/sync` request at all (no 401, no
 * console error, no wasted request on mobile data). Cleared on a 401/404 and
 * on ACCESS_REVOKED_EVENT.
 */
let sessionConfirmed = false;
/** One session check at a time; concurrent triggers share it. */
let gate: Promise<void> | null = null;
let lastFocusRecheck = 0;
const FOCUS_RECHECK_MS = 5_000;
let debounceTimer: ReturnType<typeof setTimeout> | undefined;
let started = false;
const lifecycle = new SyncLifecycle();

export async function pauseSyncForDeviceWipe(): Promise<void> {
  if (debounceTimer) clearTimeout(debounceTimer);
  await lifecycle.pause();
}

export function resumeSyncAfterFailedWipe(): void {
  lifecycle.resume();
}

async function readSyncState(): Promise<SyncStateRow | undefined> {
  return db().syncState.get("default");
}

async function writeSyncState(
  patch: Partial<Omit<SyncStateWithRejected, "key">>,
  expectedAccountId: string | undefined,
): Promise<void> {
  const instance = db();
  await instance.transaction("rw", instance.syncState, async () => {
    const current = await instance.syncState.get("default") as SyncStateWithRejected | undefined;
    if (current?.accountId !== expectedAccountId) throw new LocalAccountChanged();
    const next: SyncStateWithRejected = {
      ...current,
      key: "default",
      lastPulledAt: patch.lastPulledAt ?? current?.lastPulledAt ?? 0,
      lastSyncAt: patch.lastSyncAt ?? current?.lastSyncAt,
      accountId: patch.accountId ?? current?.accountId,
      linkedAt: patch.linkedAt ?? current?.linkedAt,
      epoch: patch.epoch ?? current?.epoch,
      lastError: patch.lastError,
    };
    // 0.9: only a finished sync knows the count; every other write keeps it.
    if ("rejected" in patch) {
      if (patch.rejected) next.rejected = patch.rejected;
      else delete next.rejected;
    }
    await instance.syncState.put(next);
  });
}

/** Claim/verify the owner atomically; a stale probe cannot rebind a wiped device. */
async function claimAccountLink(accountId: string, observedOwner: string | undefined) {
  const instance = db();
  return instance.transaction("rw", instance.syncState, async () => {
    const current = await instance.syncState.get("default");
    if (current?.accountId !== observedOwner && !(observedOwner === undefined && current?.accountId === accountId)) {
      throw new LocalAccountChanged();
    }
    const decision = decideAccountLink(current?.accountId, accountId);
    if (decision === "adopt") {
      preserveLegacyPhotoDeletionOwner(undefined);
      await instance.syncState.put({ ...current, key:"default", lastPulledAt:current?.lastPulledAt ?? 0, accountId });
    }
    return decision;
  });
}

// ---------------------------------------------------------------------------
// Push
// ---------------------------------------------------------------------------

type DirtyRecord = { store: SyncedStore; row: LocalRow };

async function collectDirty(accountId: string): Promise<DirtyRecord[]> {
  const instance = db();
  return instance.transaction("r", [...SYNCED_STORES, "syncState"], async () => {
    await assertLocalAccountOwner(instance, accountId);
    const out: DirtyRecord[] = [];
    for (const store of SYNCED_STORES) {
      const rows = await instance.table(store).where("dirty").equals(1).toArray() as LocalRow[];
      for (const row of rows) out.push({store,row});
    }
    return out;
  });
}

function toEnvelope(store: SyncedStore, row: LocalRow): SyncRecordInput {
  return {
    store,
    recordId: row.uid,
    // N3: the v5 upgrade backfilled `updatedAt: 0` for rows with no
    // `createdAt` (weights, kicks, contractions, checklist, cycle settings,
    // clinical). The server takes positive timestamps only, so such a row was
    // refused on every sync. 1 keeps its meaning — older than anything — and
    // `markClean` still compares against the row's own value.
    updatedAt: row.updatedAt > 0 ? row.updatedAt : 1,
    deletedAt: row.deletedAt ? row.deletedAt : null,
    payload: toPayload(store, row),
  };
}

/**
 * Clear `dirty` on a row we successfully pushed — but only if it has not been
 * touched since. Comparing `updatedAt` is what stops an edit made *during* the
 * request from being marked clean and never uploaded.
 */
async function markClean(
  store: SyncedStore,
  recordId: string,
  pushedUpdatedAt: number,
  accountId: string,
): Promise<void> {
  // N7: inside `syncBookkeeping` so the stamping hook leaves `updatedAt`
  // alone. Passing it explicitly was not enough — Dexie drops a key whose
  // value did not change, so the hook used to stamp "now" on every push.
  await syncBookkeeping([store, "syncState"], async () => {
    await assertLocalAccountOwner(db(), accountId);
    const table = db().table(store);
    const row = (await table.where("uid").equals(recordId).first()) as
      | LocalRow
      | undefined;
    if (!row || row.id === undefined) return;
    if (row.updatedAt !== pushedUpdatedAt) return;
    await table.update(row.id, { dirty: 0, ...(row.pinConversion ? { pinConversion: undefined } : {}) });
  });
}

type StaleNote = { recordId: string; updatedAt: number };

function pendingConversion(row: LocalRow) {
  // A subsequent user edit or delete has its own stamp and follows ordinary LWW.
  const stamp = row.pinConversion;
  if (!stamp || row.deletedAt || row.dirty !== 1) return;
  if (row.updatedAt === Math.max(stamp.at, stamp.previousUpdatedAt + 1)) return stamp;
}

/** A record the account copy does not have after this pass (0.9). */
type Rejection = { kind: RejectReasonKind };

async function push(
  accountId: string,
  signal: AbortSignal,
  staleNotes: StaleNote[],
  dirty: DirtyRecord[],
  rejections: Rejection[],
): Promise<number> {
  // 0.9: a payload over the byte limit would be refused by the server on every
  // sync, so it is not sent. It stays on this phone, dirty, untouched; an edit
  // that brings it under the limit sends it as usual.
  const sendable: { store: SyncedStore; row: LocalRow; envelope: SyncRecordInput }[] = [];
  for (const { store, row } of dirty) {
    const envelope = toEnvelope(store, row);
    if (payloadTooLarge(envelope.payload)) rejections.push({ kind: "too_large" });
    else sendable.push({ store, row, envelope });
  }
  if (sendable.length === 0) return 0;

  let pushed = 0;
  for (let i = 0; i < sendable.length; i += MAX_PUSH_RECORDS) {
    const batch = sendable.slice(i, i + MAX_PUSH_RECORDS);
    signal.throwIfAborted();
    const res = await fetch(SYNC_URL, {
      method: "POST",
      headers: accountHeaders(accountId),
      signal,
      body: JSON.stringify({
        records: batch.map(({ envelope }) => envelope),
      }),
    });
    if (!res.ok) throw httpError(res.status);

    const body = (await res.json()) as PushResponse;
    signal.throwIfAborted();
    if (body.accountId !== accountId) throw httpError(409);
    await observeEpoch(body.epoch, accountId);
    const sent = new Map(
      batch.map(({ store, row }) => [`${store} ${row.uid}`, row.updatedAt]),
    );

    for (const result of body.results) {
      signal.throwIfAborted();
      if (result.outcome === "rejected") {
        // A15: it stays dirty and on this phone; the outcome says so.
        rejections.push({ kind: rejectionKind(result) });
        continue;
      }
      const updatedAt = sent.get(`${result.store} ${result.recordId}`);
      if (updatedAt === undefined) continue;
      // A stale journal edit never reached the server. Keep it dirty until
      // pull can distinguish it from a clean note removed on another phone.
      if (result.outcome === "stale" && result.store === "journalEntries") {
        staleNotes.push({ recordId: result.recordId, updatedAt });
      } else {
        await markClean(result.store as SyncedStore, result.recordId, updatedAt, accountId);
      }
      pushed += 1;
    }
  }
  return pushed;
}

// ---------------------------------------------------------------------------
// I1/U6 — the support-forced resync
// ---------------------------------------------------------------------------
//
// Every sync response carries the account's `epoch`. When the value differs
// from the one this device stored, support has pressed "forzar
// resincronización" for somebody who lost their data, and the device answers by
// forgetting where it had got to: `lastPulledAt` goes back to 0, so the next
// pull walks the whole account again.
//
// Safe to do at any moment, and that is the property the feature rests on.
// A full re-pull is not a restore — every record is still merged by
// last-write-wins on its own `updatedAt`, so nothing newer on this phone can be
// overwritten by something older on the server. The worst case is bandwidth.
//
// A server that sends no epoch (an older deployment) leaves this untouched:
// `undefined` is "unchanged", never "reset".

/** True when the reset ran, i.e. the caller should pull from zero. */
async function observeEpoch(epoch: number | undefined, accountId: string): Promise<boolean> {
  if (typeof epoch !== "number") return false;

  const state = await readSyncState();
  if (state?.epoch === epoch) return false;

  // A device that has never recorded an epoch adopts the current one without
  // re-pulling: it has nothing to repair, and treating "first sight" as a
  // change would make every existing install re-download its whole account
  // once, for nothing, on the deploy that ships this.
  const firstSight = state?.epoch === undefined;
  await writeSyncState({
    epoch,
    lastPulledAt: firstSight ? (state?.lastPulledAt ?? 0) : 0,
  }, accountId);
  return !firstSight;
}

// ---------------------------------------------------------------------------
// Pull
// ---------------------------------------------------------------------------

async function applyIncoming(
  incoming: SyncEnvelope,
  accountId: string,
  recoveryTime: number,
): Promise<{ applied: boolean; conflict: boolean }> {
  const store = incoming.store;

  // One bookkeeping transaction for read, merge and write: applying a remote
  // record is not a local change and must not become one (N7 — `put` over a
  // clean row used to come out dirty, so every pulled record was echoed back
  // and then re-stamped). Reading inside the same transaction also means a
  // user edit cannot land between the merge decision and the write.
  return syncBookkeeping([store, "conflicts", "syncState"], async () => {
    await assertLocalAccountOwner(db(), accountId);
    const table = db().table(store);
    const local = (await table.where("uid").equals(incoming.recordId).first()) as
      | LocalRow
      | undefined;

    const conversion = store === "journalEntries" && local && pendingConversion(local);
    // PIN removal is not an edit. A delete that beat the original note
    // must still win, and only a genuine unsent edit merits a conflict.
    const compared = conversion && local
      ? { ...local, updatedAt: conversion.previousUpdatedAt, dirty: conversion.wasDirty ? 1 : 0 }
      : local;
    const merged = mergeIncoming(store, incoming, compared);
    if (!merged.apply || !merged.row) {
      return { applied: false, conflict: false };
    }

    if (merged.conflict) {
      const conflict: ConflictRow & { remoteDeleted?: boolean } = {
        store: merged.conflict.store,
        recordId: merged.conflict.recordId,
        detectedAt: Date.now(),
        localUpdatedAt: merged.conflict.localUpdatedAt,
        remoteUpdatedAt: merged.conflict.remoteUpdatedAt,
        localPayload: merged.conflict.localPayload,
        ...(incoming.deletedAt ? { remoteDeleted: true } : {}),
        resolved: 0,
      };
      await db().conflicts.add(conflict);
    }

    // A withheld update or a support restore supplies no replacement text.
    // Keep the new metadata AND queue the surviving text for this pull's push.
    if (conversion && !incoming.deletedAt &&
        (incoming.payload === null || incoming.payload[WITHHELD_NOTE] === true)) {
      merged.row.updatedAt = Math.max(conversion.at, incoming.updatedAt + 1);
      merged.row.dirty = 1;
      merged.row.pinConversion = { ...conversion, previousUpdatedAt: incoming.updatedAt };
    }
    // A long-offline phone may first see this delete after the daily sweep.
    const discarded = store === "journalEntries" && await discardSupersededConflicts(merged.row);
    const row = discarded || expiredDeletion(merged.row, recoveryTime)
      ? minimalTombstone(store, merged.row) : merged.row;
    await table.put(row as never);

    return { applied: true, conflict: merged.conflict !== null };
  });
}

async function pull(accountId: string, signal: AbortSignal): Promise<{ pulled: number; conflicts: number }> {
  const stored = (await readSyncState())?.lastPulledAt ?? 0;
  // Starts PULL_OVERLAP_MS behind what we have seen, not at it: a push stamped
  // earlier can commit after one stamped later, and a pull that landed in
  // between must still pick it up next time. See PULL_OVERLAP_MS in
  // ./protocol.ts for why the re-delivered rows are harmless.
  let since = pullSince(stored);
  let cursor: string | undefined;
  let pulled = 0;
  let conflicts = 0;
  // Advances only to the highest `serverUpdatedAt` actually received. Not to
  // `serverTime`: a record written by a phone that was offline carries an old
  // client `updatedAt` but a fresh server one, and a cursor set from the wall
  // clock would step over records that arrive out of client-clock order.
  //
  // Seeded from the stored mark, not from the overlapped `since`, so the saved
  // value never moves backwards and the overlap never compounds.
  let highWater = stored;
  let complete = false;
  const seenCursors = new Set<string>();

  // Bounded so a server that keeps handing back a cursor cannot spin forever.
  for (let page = 0; page < 50; page += 1) {
    const url = new URL(SYNC_URL, window.location.origin);
    url.searchParams.set("since", String(since));
    if (cursor) url.searchParams.set("cursor", cursor);

    signal.throwIfAborted();
    const res = await fetch(url.toString(), { headers: accountHeaders(accountId), signal });
    if (!res.ok) throw httpError(res.status);

    const body = (await res.json()) as PullResponse;
    signal.throwIfAborted();
    // The cookie may have changed in another tab since the identity probe.
    // Verify before epochs, cursors, conflicts or any health record changes.
    if (body.accountId !== accountId) throw httpError(409);

    // Checked on the first page, before anything is applied: if the epoch
    // moved, this page was fetched from the wrong place and the walk starts
    // again from zero.
    if (page === 0 && (await observeEpoch(body.epoch, accountId))) {
      since = 0;
      highWater = 0;
      cursor = undefined;
      continue;
    }

    // The server's wall clock advances even if the account has no new rows.
    // It bounds retention only. Never advance the pull cursor from serverTime.
    const recoveryTime = Math.min(Date.now(), body.serverTime ?? (stored || Date.now()));
    if (!cursor && body.serverTime) await pruneRecoveryData(recoveryTime, accountId).catch(() => {});
    for (const record of body.records) {
      signal.throwIfAborted();
      highWater = Math.max(highWater, record.serverUpdatedAt);
      const result = await applyIncoming({
        store: record.store,
        recordId: record.recordId,
        updatedAt: record.updatedAt,
        deletedAt: record.deletedAt ?? null,
        payload: record.payload ?? null,
      }, accountId, recoveryTime);
      if (result.applied) pulled += 1;
      if (result.conflict) conflicts += 1;
    }

    if (!body.nextCursor) { complete = true; break; }
    if (seenCursors.has(body.nextCursor)) break;
    seenCursors.add(body.nextCursor);
    cursor = body.nextCursor;
  }

  if (!complete) {
    // Applied rows are already durable. Retain their safe high-water mark so
    // the next attempt can resume with the normal overlap, but never label a
    // bounded/repeating walk as a completed account copy or export.
    await writeSyncState({ lastPulledAt: highWater }, accountId);
    throw new Error("La sincronización quedó incompleta. Volvé a intentar para descargar los registros que faltan.");
  }
  await writeSyncState({ lastPulledAt: highWater, lastSyncAt: Date.now() }, accountId);
  return { pulled, conflicts };
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

class SyncHttpError extends Error {
  constructor(readonly status: number) {
    super(`sync http ${status}`);
  }
}

function httpError(status: number): SyncHttpError {
  return new SyncHttpError(status);
}

/**
 * Ask the server which account this session belongs to, without touching data.
 *
 * `since` is set past every possible `serverUpdatedAt`, so the page is
 * guaranteed empty — this is an identity probe, not a pull. That matters: on a
 * mismatch we must neither push nor pull, because pulling account B's records
 * onto a phone holding account A's would mix two people's health data on the
 * device, which is the same failure in the other direction.
 *
 * Reusing the pull route rather than adding a `/whoami` keeps the API surface
 * (and its whitelist) exactly where A3 left it.
 */
async function fetchAccountId(signal?: AbortSignal): Promise<string> {
  const url = new URL(SYNC_URL, window.location.origin);
  url.searchParams.set("since", String(Number.MAX_SAFE_INTEGER));
  url.searchParams.set("limit", "1");
  const res = await fetch(url.toString(), { signal });
  if (!res.ok) throw httpError(res.status);
  const accountId = ((await res.json()) as PullResponse).accountId;
  signal?.throwIfAborted();
  if (typeof accountId !== "string" || !accountId) throw httpError(409);
  return accountId;
}

// ---------------------------------------------------------------------------
// F01 — the account link, for every path that sends this phone's data
// ---------------------------------------------------------------------------

/** Header carrying the account this device's data is linked to (F01). */
export const ACCOUNT_HEADER = "X-Mibebe-Account";

export type AccountLink =
  /** Signed in, and this phone's data belongs to that account (or now does). */
  | { status: "linked"; accountId: string }
  /** Signed in to a DIFFERENT account than this phone's data. Send nothing. */
  | { status: "mismatch" }
  /** No session, or no account system: nothing can cross accounts. */
  | { status: "no-session" }
  /** Could not ask. Callers treat it as "not now". */
  | { status: "offline" };

/**
 * A6's rule — `decideAccountLink` — for callers other than sync.
 *
 * Ordinary sync refused to push one account's records into another, but photo
 * backup, the companion snapshot and push schedules read the same local data
 * and posted it with whatever session cookie was current (F01). Every one of
 * them now asks this first, and sends the linked id in `ACCOUNT_HEADER` so the
 * server can refuse a request whose cookie changed after the check.
 *
 * "adopt" (never linked) links here exactly as `syncNow` would, so the first
 * sync and the first photo upload after sign-in agree on the owner.
 *
 * Signed-out visitors get no `/api/v1/sync` request at all, the same rule the
 * automatic sync follows (`syncWhenSignedIn`): unless this tab already
 * confirmed a session, the shared `/api/v1/auth-status` answer comes first.
 * "Not signed in" is `no-session` without touching the sync route; "could not
 * ask" (offline, server error) is `offline`, never a sign-out.
 */
export async function ensureAccountLink(): Promise<AccountLink> {
  if (typeof window === "undefined") return { status: "no-session" };
  const operation = lifecycle.begin();
  if (!operation) return { status: "no-session" };
  try {
    if (!sessionConfirmed) {
      const status = await fetchAuthStatusOrNull();
      operation.signal.throwIfAborted();
      if (!status) return { status: "offline" };
      if (!status.signedIn) return { status: "no-session" };
    }
    const observedOwner = (await readSyncState())?.accountId;
    let accountId: string;
    try {
      accountId = await fetchAccountId(operation.signal);
    } catch (err) {
      if (err instanceof SyncHttpError && (err.status === 401 || err.status === 404)) {
        return { status: "no-session" };
      }
      return { status: "offline" };
    }
    const decision = await claimAccountLink(accountId, observedOwner);
    if (decision === "refuse") {
      await writeSyncState({ lastError: ACCOUNT_MISMATCH_MESSAGE }, observedOwner).catch(() => {});
      return { status: "mismatch" };
    }
    return { status: "linked", accountId };
  } catch (err) {
    return err instanceof LocalAccountChanged ? { status: "mismatch" } : { status: "offline" };
  } finally {
    operation.finish();
  }
}

/** Headers for a JSON request that sends this phone's data as `accountId`. */
export function accountHeaders(accountId: string): Record<string, string> {
  return { "Content-Type": "application/json", [ACCOUNT_HEADER]: accountId };
}

/**
 * Push then pull, once.
 *
 * Push first, deliberately: local changes reach the server before the pull can
 * overwrite them, so a record edited offline wins against the older copy the
 * server still holds rather than losing to it.
 *
 * A6 puts one thing ahead of both: establishing that the data on this phone
 * belongs to the account we are about to sync it with.
 */
/** Explicit exports may join an active operation instead of treating busy as success. */
export function syncNow(options: { waitForRunning?: boolean } = {}): Promise<SyncSummary> {
  if (inFlight) return options.waitForRunning ? inFlight : Promise.resolve({ outcome: "busy", pushed: 0, pulled: 0, conflicts: 0 });
  const task = syncUntilSettled().finally(() => { if (inFlight === task) inFlight = null; });
  inFlight = task;
  return task;
}

/**
 * 0.9 (A14): an edit made while a pass runs used to wait for a later trigger.
 * Its debounced `scheduleSync` landed on `busy` (or on the session gate's
 * running task) and nothing queued another pass. Every pass now checks, once it
 * has finished, whether a dirty row appeared or changed while it ran; if so,
 * exactly one more pass runs inside the same call, so a caller that waits
 * (backup export) waits for it too. A row that was merely refused again (same
 * `updatedAt`) is not a change, so rejected records cannot loop. Should she
 * still be editing during that extra pass, the ordinary debounce takes over.
 */
async function syncUntilSettled(): Promise<SyncSummary> {
  const first = await performSync();
  if (!first.changedDuringRun) return first.summary;
  const second = await performSync();
  if (second.changedDuringRun) scheduleSync();
  return {
    ...second.summary,
    pushed: first.summary.pushed + second.summary.pushed,
    pulled: first.summary.pulled + second.summary.pulled,
    conflicts: first.summary.conflicts + second.summary.conflicts,
  };
}

function rowKey(store: string, uid: string): string {
  return `${store} ${uid}`;
}

function summarizeRejections(rejections: Rejection[]): RejectedRecords | undefined {
  if (rejections.length === 0) return undefined;
  const byKind: RejectedRecords["byKind"] = {};
  for (const { kind } of rejections) byKind[kind] = (byKind[kind] ?? 0) + 1;
  return { count: rejections.length, byKind };
}

type Pass = { summary: SyncSummary; changedDuringRun: boolean };

async function performSync(): Promise<Pass> {
  const observed = { changedDuringRun: false };
  const summary = await runPass(observed);
  return { summary, changedDuringRun: observed.changedDuringRun };
}

async function runPass(observed: { changedDuringRun: boolean }): Promise<SyncSummary> {
  const idle: SyncSummary = {
    outcome: "ok",
    pushed: 0,
    pulled: 0,
    conflicts: 0,
  };

  if (typeof window === "undefined") return { ...idle, outcome: "unavailable" };
  if (unavailable) return { ...idle, outcome: "unavailable" };
  if (running) return { ...idle, outcome: "busy" };
  if (navigator.onLine === false) return { ...idle, outcome: "offline" };

  const operation = lifecycle.begin();
  if (!operation) return { ...idle, outcome: "unavailable" };

  setRunning(true);
  let accountId: string | undefined;
  let observedOwner: string | undefined;
  try {
    await pruneRecoveryData().catch(() => {});
    observedOwner = (await readSyncState())?.accountId;
    accountId = await fetchAccountId(operation.signal);
    const decision = await claimAccountLink(accountId, observedOwner);

    if (decision === "refuse") {
      // Nothing is sent and nothing is fetched. The app keeps working against
      // the local data exactly as it did; only sync stops.
      await writeSyncState({ lastError: ACCOUNT_MISMATCH_MESSAGE }, observedOwner);
      return { ...idle, outcome: "account-mismatch" };
    }

    // Claim the account BEFORE uploading. If the push is interrupted halfway,
    // the next attempt resumes the same link instead of seeing an unclaimed
    // device and starting over.
    // claimAccountLink persisted ownership before any upload.

    // N3: a push that fails (a server error, a record it will not take) must
    // not also stop this phone from receiving everything else. Pull anyway,
    // then report the push failure.
    let pushed = 0;
    let pushError: unknown = null;
    const staleNotes: StaleNote[] = [];
    const rejections: Rejection[] = [];
    const conversions = new Map<string, number>();
    // What was dirty when this pass started, by `updatedAt` (A14, see below).
    const seen = new Map<string, number>();
    try {
      const dirty = await collectDirty(accountId);
      for (const { store, row } of dirty) seen.set(rowKey(store, row.uid), row.updatedAt);
      const ordinary = dirty.filter(({ store, row }) => {
        const conversion = store === "journalEntries" && pendingConversion(row);
        if (!conversion) return true;
        conversions.set(row.uid, conversion.at);
        return false;
      });
      pushed = await push(accountId, operation.signal, staleNotes, ordinary, rejections);
    } catch (err) {
      if (err instanceof LocalAccountChanged || operation.signal.aborted || (err instanceof SyncHttpError && (err.status === 401 || err.status === 404 || err.status === 409))) {
        throw err;
      }
      pushError = err;
    }
    const { pulled, conflicts } = await pull(accountId, operation.signal);
    for (const note of staleNotes) {
      await markClean("journalEntries", note.recordId, note.updatedAt, accountId);
    }
    // Never send the pre-pull snapshot. Recheck ownership and only send
    // unchanged conversions covered by this complete, successful pull.
    if (conversions.size) {
      const surviving = (await collectDirty(accountId)).filter(({ store, row }) => {
        const conversion = store === "journalEntries" && pendingConversion(row);
        return conversion && conversions.get(row.uid) === conversion.at;
      });
      pushed += await push(accountId, operation.signal, [], surviving, rejections);
    }
    // A failed ordinary batch must not starve conversions after a successful pull.
    if (pushError) throw pushError;

    if (decision === "adopt") {
      await writeSyncState({ accountId, linkedAt: Date.now() }, accountId);
    }
    // A15: a refused record is no longer a silent "ok". The count replaces the
    // previous one, because this pass offered every dirty row again.
    const rejected = summarizeRejections(rejections);
    await writeSyncState({ rejected }, accountId);
    // A14: a row that is dirty now but was not, or carried another
    // `updatedAt`, when this pass collected was written while it ran.
    observed.changedDuringRun = (await collectDirty(accountId)).some(
      ({ store, row }) => seen.get(rowKey(store, row.uid)) !== row.updatedAt,
    );
    return rejected
      ? { outcome: "partial", pushed, pulled, conflicts, rejected }
      : { outcome: "ok", pushed, pulled, conflicts };
  } catch (err) {
    if (operation.signal.aborted) return { ...idle, outcome: "unavailable" };
    if (err instanceof LocalAccountChanged) return { ...idle, outcome: "account-mismatch" };
    if (err instanceof SyncHttpError && err.status === 409) {
      await writeSyncState({ lastError: ACCOUNT_MISMATCH_MESSAGE }, accountId ?? observedOwner).catch(() => {});
      return { ...idle, outcome: "account-mismatch" };
    }
    if (err instanceof SyncHttpError && (err.status === 401 || err.status === 404)) {
      // No session, or no account system in this deployment. Both are normal
      // ("seguir sin cuenta"), not failures worth showing anybody.
      unavailable = true;
      sessionConfirmed = false;
      clearAuthStatusCache();
      if (observedOwner) await writeSyncState({ lastError: "No pudimos comprobar tu cuenta para sincronizar." }, observedOwner).catch(() => {});
      return { ...idle, outcome: "unavailable" };
    }
    await writeSyncState({
      lastError: err instanceof Error ? err.message : "error de sincronización",
    }, accountId ?? observedOwner).catch(() => {});
    return { ...idle, outcome: "error" };
  } finally {
    setRunning(false);
    operation.finish();
  }
}

/** An explicit retry refreshes availability without undoing a writer pause/wipe. */
export function retrySyncNow(): Promise<SyncSummary> {
  unavailable = false;
  sessionConfirmed = false;
  clearAuthStatusCache();
  return syncNow({ waitForRunning: true });
}

/** Sync after a quiet moment. Called on every local write. */
export function scheduleSync(delay: number = DEBOUNCE_MS): void {
  if (typeof window === "undefined" || unavailable) return;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = undefined;
    // Once the engine is running it asks the session gate first, so a local
    // write by a visitor whose session is not yet known cannot cause a 401.
    void (started ? syncWhenSignedIn(false) : syncNow());
  }, delay);
}

/** A verified-account marker means this phone belongs to a signed-in user. */
function hasVerifiedHint(): boolean {
  try { return localStorage.getItem(VERIFIED_KEY) !== null; } catch { return false; }
}

/**
 * Sync only if there is a session; otherwise stand down silently.
 *
 * - Already confirmed: straight to `syncNow()` (all ownership guards inside).
 * - Not confirmed and not `fresh`, with a verified-account marker on the phone:
 *   treat as signed in and go to the probe as before; a 401 flips the state.
 * - Otherwise ask `/api/v1/auth-status` (shared with the other components). Not
 *   signed in -> hold: no sync request until a sign-in signal re-runs this with
 *   `fresh`. Could not ask (offline, server error) -> do nothing now and try
 *   again at the next trigger; that is not "signed out".
 */
function syncWhenSignedIn(fresh: boolean): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  if (gate) return gate;
  const task = (async () => {
    if (sessionConfirmed) {
      await syncNow();
      return;
    }
    if (!fresh && !unavailable && hasVerifiedHint()) {
      sessionConfirmed = true;
      await syncNow();
      return;
    }
    if (navigator.onLine === false) return;
    const status = await fetchAuthStatusOrNull({ fresh });
    if (!status) return;
    if (!status.signedIn) {
      unavailable = true;
      return;
    }
    unavailable = false;
    sessionConfirmed = true;
    await syncNow();
  })().finally(() => {
    if (gate === task) gate = null;
  });
  gate = task;
  return task;
}

/**
 * A sign-in may just have happened in this tab (a soft navigation keeps this
 * module alive). Called on route changes; free once a session is confirmed.
 */
export function recheckSyncSession(): void {
  if (typeof window === "undefined" || !started || sessionConfirmed) return;
  void syncWhenSignedIn(true);
}

/**
 * Wire up the triggers: app open, reconnect, and debounced after a mutation
 * (ARCHITECTURE.md §5). Returns a teardown so React can call it in an effect
 * without leaking listeners in development's double-mount.
 */
export function startSync(): () => void {
  if (typeof window === "undefined") return () => {};
  if (started) return () => {};
  started = true;
  // Local retention also applies to offline and signed-out phones.
  void pruneRecoveryData().catch(() => {});

  const onOnline = () => void syncWhenSignedIn(true);
  // Focus is only a sign-in signal: with a confirmed session it does nothing.
  const onFocus = () => {
    if (sessionConfirmed || Date.now() - lastFocusRecheck < FOCUS_RECHECK_MS) return;
    lastFocusRecheck = Date.now();
    void syncWhenSignedIn(true);
  };
  // Another tab signed in: its account gate wrote the verified-account marker.
  const onStorage = (event: StorageEvent) => {
    if (event.key === VERIFIED_KEY && event.newValue !== null && !sessionConfirmed) {
      void syncWhenSignedIn(true);
    }
  };
  // Sign-out / revoked access: forget the session and any cached answer. The
  // next trigger asks again; nothing is sent from here.
  const onRevoked = () => {
    sessionConfirmed = false;
    clearAuthStatusCache();
  };
  window.addEventListener("online", onOnline);
  window.addEventListener("focus", onFocus);
  window.addEventListener("storage", onStorage);
  window.addEventListener(ACCESS_REVOKED_EVENT, onRevoked);
  const stopListening = onLocalChange(() => scheduleSync());

  void syncWhenSignedIn(false);

  return () => {
    started = false;
    window.removeEventListener("online", onOnline);
    window.removeEventListener("focus", onFocus);
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(ACCESS_REVOKED_EVENT, onRevoked);
    stopListening();
    if (debounceTimer) clearTimeout(debounceTimer);
  };
}

// ---------------------------------------------------------------------------
// Conflicts (surfaced, never dropped)
// ---------------------------------------------------------------------------

export async function unresolvedConflicts(): Promise<ConflictRow[]> {
  const instance = db();
  const journal = instance.table<LocalRow, number>("journalEntries");
  return instance.transaction("r", journal, instance.conflicts, async () => {
    const pending = await instance.conflicts.where("resolved").equals(0).toArray();
    if (!pending.length) return [];
    const rows = await journal.where("uid").anyOf(pending.map((item) => item.recordId)).toArray();
    const current = new Map(rows.map((row) => [row.uid, row]));
    return pending.filter((item) => !laterDeletion(item, current.get(item.recordId)));
  });
}

/** Discard both copies atomically. Support must not revive the discarded text. */
export async function discardConflict(id: number): Promise<void> {
  await syncBookkeeping(["journalEntries", "conflicts"], async () => {
    const conflict = await db().conflicts.get(id);
    if (!conflict || conflict.resolved !== 0 || conflict.store !== "journalEntries") return;
    const journal = db().table<LocalRow, number>("journalEntries");
    const current = await journal.where("uid").equals(conflict.recordId).first();
    if (current?.deletedAt) await journal.put(minimalTombstone("journalEntries", current));
    await db().conflicts.update(id, { resolved: 1, localPayload: null });
  });
}

/** Older devices saved a withheld marker or null. Only explicit dismissal is safe there. */
export function canRestoreConflict(conflict: ConflictRow): conflict is ConflictRow & {
  localPayload: { note: string };
} {
  return conflict.store === "journalEntries" && conflict.resolved === 0 &&
    typeof conflict.localPayload?.note === "string" && conflict.localPayload.note.length > 0;
}

/**
 * Restore the losing version as the current one.
 *
 * Written as a normal local edit — a fresh `updatedAt`, `dirty = 1` — so the
 * restore itself wins the next comparison and propagates to the other device.
 */
export async function restoreConflict(id: number): Promise<void> {
  const instance = db();
  const journal = instance.table<LocalRow, number>("journalEntries");
  const restored = await instance.transaction("rw", journal, instance.conflicts, async () => {
    const conflict = await instance.conflicts.get(id);
    if (!conflict || conflict.resolved !== 0 || conflict.store !== "journalEntries") return false;
    const current = await journal.where("uid").equals(conflict.recordId).first();
    // The banner may have been open in another tab when the deletion arrived.
    // Equality is the deletion that caused the conflict and remains recoverable.
    if (laterDeletion(conflict, current)) {
      await discardConflict(id);
      return false;
    }
    if (!canRestoreConflict(conflict)) return false;
    // A remote clock may be ahead, and the winner may have changed again
    // since the banner appeared. An exact tie would lose on the server.
    const updatedAt = Math.max(Date.now(), conflict.remoteUpdatedAt + 1, (current?.updatedAt ?? 0) + 1);
    // Replace the entire body so fields belonging only to the winner (e.g.
    // noteEncrypted) cannot leak into the restored version. Without an id
    // Dexie allocates a new primary key while preserving the cross-device uid.
    await journal.put({
      ...localBodyOf(conflict.localPayload),
      id: current?.id,
      uid: conflict.recordId,
      updatedAt,
      deletedAt: null,
      dirty: 1,
    });
    await instance.conflicts.update(id, { resolved: 1 });
    return true;
  });
  if (restored) scheduleSync(0);
}

/** Test seam: forget that the server said "not for you". */
export function resetSyncAvailability(): void {
  unavailable = false;
  sessionConfirmed = false;
  gate = null;
  lastFocusRecheck = 0;
  clearAuthStatusCache();
  lifecycle.resume();
}
