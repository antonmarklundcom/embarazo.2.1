import { db, syncBookkeeping, type ConflictRow, type SyncStateRow } from "../db";
import { expiredDeletion, minimalTombstone, RESTORE_WINDOW_MS, type LocalRow } from "./merge";
import { SYNCED_STORES, type SyncedStore } from "./stores";

const DAY_MS = 86_400_000;
type MaintenanceState = SyncStateRow & { lastRecoveryPruneAt?: number };

// Only equality identifies the deletion that caused the conflict. A later
// deletion on a phone with a slower clock can have a smaller updatedAt.
export function laterDeletion(conflict: ConflictRow, row: LocalRow | undefined): boolean {
  return !!row?.deletedAt && row.updatedAt !== conflict.remoteUpdatedAt;
}

/** Called inside the same bookkeeping transaction that writes the tombstone. */
export async function discardSupersededConflicts(row: LocalRow): Promise<boolean> {
  if (!row.deletedAt) return false;
  const discarded = await db().conflicts.where("recordId").equals(row.uid)
    .filter((item) => item.store === "journalEntries" && item.resolved === 0 && laterDeletion(item, row))
    .modify({ resolved: 1, localPayload: null });
  return discarded > 0;
}

/** No write for live records, in-window deletes, or already stripped tombstones. */
export function pruneRow(store: SyncedStore, row: LocalRow, now: number): LocalRow | undefined {
  if (!expiredDeletion(row, now)) return;
  const minimal = minimalTombstone(store, row);
  if (Object.keys(row).some((key) => !Object.hasOwn(minimal, key))) return minimal;
}

export function expiredConflict(row: ConflictRow, now: number): boolean {
  return row.resolved === 1 && row.localPayload !== null && row.detectedAt < now - RESTORE_WINDOW_MS;
}

// At startup the last pull cursor is the latest server-authored time on disk.
// A successful sync can supply a fresher confirmed time even on an idle account
// whose cursor hasn't advanced. Only a never-linked phone relies on local time.
// The stamp shares the transaction with the sweep so concurrent tabs serialize.
export async function pruneRecoveryData(confirmedNow?: number, expectedAccountId?: string): Promise<void> {
  await syncBookkeeping([...SYNCED_STORES, "conflicts", "syncState"], async () => {
    const instance = db();
    const state = instance.table<MaintenanceState, string>("syncState");
    const current = await state.get("default");
    // A delayed pull must not recreate state after another tab wiped the phone.
    if (expectedAccountId !== undefined && current?.accountId !== expectedAccountId) return;
    // A lone timestamp injects a trusted clock. On a live account pull the
    // server time is only an age bound and must not rewind the schedule.
    const wall = confirmedNow !== undefined && expectedAccountId === undefined ? confirmedNow : Date.now();
    // Schedule on wall time even if the cursor has stopped moving. Limit
    // the age calculation's lag to 30 days: a linked phone that never syncs
    // again strips a deletion after at most about 60 days of daily sweeps.
    // Its clock must be over 30 days fast to expire a body early.
    const last = current?.lastRecoveryPruneAt;
    if (last !== undefined && last <= wall && wall - last < DAY_MS) return;
    const now = current?.accountId
      ? Math.max(Math.min(wall, confirmedNow ?? current.lastPulledAt), wall - RESTORE_WINDOW_MS)
      : wall;

    // Local softDelete can run without sync. Clear hidden versions even if
    // the tombstone itself is still inside the support window.
    const pending = await instance.conflicts.where("resolved").equals(0).toArray();
    if (pending.length) {
      const journal = instance.table<LocalRow, number>("journalEntries");
      const rows = await journal.where("uid").anyOf(pending.map((item) => item.recordId)).toArray();
      for (const row of rows) {
        if (await discardSupersededConflicts(row)) {
          await journal.put(minimalTombstone("journalEntries", row));
        }
      }
    }

    let localRows = pending.length;
    for (const store of SYNCED_STORES) {
      await instance.table<LocalRow, number>(store).toCollection().modify((row, context) => {
        localRows += 1;
        const minimal = pruneRow(store, row, now);
        if (!minimal) return false;
        context.value = minimal;
      });
    }
    await instance.conflicts.where("resolved").equals(1)
      .filter((row) => expiredConflict(row, now)).modify({ localPayload: null });
    // An empty phone (just wiped, or never used) gets no syncState row from a
    // sweep: there is nothing to schedule, and a row written here after a
    // device wipe would leave the wiped phone holding state again.
    if (!current && localRows === 0) return;
    await state.put({ key: "default", lastPulledAt: 0, ...current, lastRecoveryPruneAt: wall });
  });
}
