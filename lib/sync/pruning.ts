import { db, syncBookkeeping, type ConflictRow, type SyncStateRow } from "../db";
import { expiredDeletion, minimalTombstone, RESTORE_WINDOW_MS, type LocalRow } from "./merge";
import { SYNCED_STORES, type SyncedStore } from "./stores";

const DAY_MS = 86_400_000;
type MaintenanceState = SyncStateRow & { lastRecoveryPruneAt?: number };

/** No write for live records, in-window deletes, or already stripped tombstones. */
export function pruneRow(store: SyncedStore, row: LocalRow, now: number): LocalRow | undefined {
  if (!expiredDeletion(row, now)) return;
  const minimal = minimalTombstone(store, row);
  if (Object.keys(row).some((key) => !Object.hasOwn(minimal, key))) return minimal;
}

export function expiredConflict(row: ConflictRow, now: number): boolean {
  return row.resolved === 1 && row.localPayload !== null && row.detectedAt < now - RESTORE_WINDOW_MS;
}

// The stamp shares the transaction with the sweep. Two tabs starting together
// cannot both run it, and an aborted transaction leaves the next attempt due.
export async function pruneRecoveryData(now = Date.now()): Promise<void> {
  await syncBookkeeping([...SYNCED_STORES, "conflicts", "syncState"], async () => {
    const instance = db();
    const state = instance.table<MaintenanceState, string>("syncState");
    const current = await state.get("default");
    if (current?.lastRecoveryPruneAt !== undefined && now - current.lastRecoveryPruneAt < DAY_MS) return;

    for (const store of SYNCED_STORES) {
      await instance.table<LocalRow, number>(store).toCollection().modify((row, context) => {
        const minimal = pruneRow(store, row, now);
        if (!minimal) return false;
        context.value = minimal;
      });
    }
    await instance.conflicts.where("resolved").equals(1)
      .filter((row) => expiredConflict(row, now)).modify({ localPayload: null });
    await state.put({ key: "default", lastPulledAt: 0, ...current, lastRecoveryPruneAt: now });
  });
}
