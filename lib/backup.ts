import { db } from "./db";
import { minimalTombstone, type LocalRow } from "./sync/merge";
import { isSyncedStore } from "./sync/stores";
import { isObject, needsPin, validPin, validRow } from "./backup/records";
import { preserveLegacyPhotoDeletionOwner } from "./sync/photoDeletions";
import { pauseSyncForDeviceWipe, resumeSyncAfterFailedWipe } from "./sync/client";
import { pausePhotoSyncForDeviceWipe, resumePhotoSyncAfterFailedWipe } from "./photos/client";
import {
  exportPinMaterial,
  importPinMaterial,
  isPinSet,
  type PinMaterial,
} from "./crypto";
import { dataUrlToBlob } from "./dataUrl";

// Local backup/restore (Phase 0 hardening). All health data lives only in
// IndexedDB (see lib/db.ts) — if the browser evicts storage, the phone is
// lost, or the user reinstalls, everything is gone with no export. This
// gives users a way to save a copy themselves and restore it later, without
// any of it ever touching a server.

export const BACKUP_VERSION = 4;

// Backup versions are independent of Dexie versions. Both v1 and v2
// enumerated all twelve Dexie v4 stores. V2 added only PIN metadata.
const ORIGINAL_TABLES = [
  "profile",
  "pregnancy",
  "journalEntries",
  "kickSessions",
  "contractionEntries",
  "weightEntries",
  "checklistState",
  "photoEntries",
  "cycles",
  "cycleSettings",
  "carnePhotos",
  "clinical",
] as const;

// V3 added account binding and the two Dexie v6 stores missed by v2.
// Keep the public user-store registry separate from sync bookkeeping.
export const BACKUP_TABLES = [...ORIGINAL_TABLES, "sleepEntries", "favoriteNames"] as const;
export type BackupTable = (typeof BACKUP_TABLES)[number];

// V4 also carries the unresolved subset of conflicts. The sync cursor
// is device-specific and is reset, never backed up.
export const RESTORE_TABLES = [...BACKUP_TABLES, "conflicts"] as const;
export type RestoreTable = (typeof RESTORE_TABLES)[number];
const REQUIRED: Record<number, readonly RestoreTable[]> = {
  1: ORIGINAL_TABLES, 2: ORIGINAL_TABLES, 3: BACKUP_TABLES, 4: RESTORE_TABLES,
};

/** Stores whose rows carry a photo `blob`, serialised as a data URL. */
const PHOTO_TABLES: readonly BackupTable[] = ["photoEntries", "carnePhotos"];

interface BackupFile {
  app: "mibebe";
  version: number;
  exportedAt: number;
  /**
   * PIN salt + verifier (never the PIN). Encrypted notes are in `tables`, but
   * the key material lives in localStorage; without this, a restore on a new
   * device leaves every encrypted note permanently unreadable.
   */
  pin?: PinMaterial | null;
  /** v3: the account the data was linked to, or null for local-only data. */
  account?: string | null;
  tables: Record<RestoreTable, unknown[]>;
}

/** Safe, user-facing rejection of a backup or a rolled-back restore. */
export class BackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackupError";
  }
}

const NOT_A_BACKUP = "Este archivo no es una copia de seguridad válida de Mi Bebé.";

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

/**
 * Blob → `data:` URL without FileReader, so the same code runs in the browser
 * and in the fake-IndexedDB tests. Chunked so a large photo does not blow the
 * argument limit of `String.fromCharCode`.
 */
async function blobToDataUrl(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  const type = blob.type || "application/octet-stream";
  return `data:${type};base64,${btoa(binary)}`;
}

async function serializePhotos(rows: unknown[]): Promise<unknown[]> {
  return Promise.all(
    (rows as { blob: Blob }[]).map(async (row) => ({
      ...row,
      blob: await blobToDataUrl(row.blob),
    })),
  );
}

/** Build a full backup of every local table as a downloadable JSON blob. */
export async function exportBackup(): Promise<Blob> {
  const instance = db();
  // Capture the account, notes and kept versions in one consistent read.
  // Do Blob work afterwards: IndexedDB cannot wait for arrayBuffer().
  const file = await instance.transaction("r", instance.tables, async (): Promise<BackupFile> => {
    const tables = {} as BackupFile["tables"];
    for (const name of BACKUP_TABLES) {
      const rows = await instance.table(name).toArray();
      tables[name] = isSyncedStore(name)
        ? rows.map((row: LocalRow) => row.deletedAt ? minimalTombstone(name, row) : row)
        : rows;
    }
    tables.conflicts = await instance.conflicts.where("resolved").equals(0).toArray();
    const sync = await instance.syncState.get("default");
    // A missing or inaccessible localStorage must not strand IndexedDB data.
    // Keep even malformed material in the copy. Only import decides usability.
    let pin: PinMaterial | null = null;
    try { pin = exportPinMaterial(); } catch { /* storage unavailable */ }
    return {
      app: "mibebe", version: BACKUP_VERSION, exportedAt: Date.now(),
      pin, account: sync?.accountId ?? null, tables,
    };
  });
  for (const name of PHOTO_TABLES) {
    file.tables[name] = await serializePhotos(file.tables[name]);
  }
  return new Blob([JSON.stringify(file)], { type: "application/json" });
}

export function backupFileName(): string {
  const d = new Date().toISOString().slice(0, 10);
  return `mibebe-backup-${d}.json`;
}

// ---------------------------------------------------------------------------
// Validation — all of it before the first write
// ---------------------------------------------------------------------------

interface ValidBackup {
  version: number;
  pin: PinMaterial | null;
  account: string | null;
  tables: Record<RestoreTable, Record<string, unknown>[]>;
}

/** Check the version's complete set of stores before any device access. */
export function validateBackup(parsed: unknown): ValidBackup {
  if (!isObject(parsed) || parsed.app !== "mibebe") {
    throw new BackupError(NOT_A_BACKUP);
  }
  const version = parsed.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    throw new BackupError(NOT_A_BACKUP);
  }
  if (version > BACKUP_VERSION) {
    throw new BackupError(
      "Esta copia se hizo con una versión más nueva de Mi Bebé. Actualizá la app y probá de nuevo.",
    );
  }
  if (!isObject(parsed.tables)) throw new BackupError(NOT_A_BACKUP);

  const source = parsed.tables;
  const required = REQUIRED[version]!;
  if (Object.keys(source).some((key) => !required.some((name) => name === key))) {
    throw new BackupError(NOT_A_BACKUP);
  }
  const tables = {} as ValidBackup["tables"];
  for (const name of RESTORE_TABLES) {
    const rows = source[name];
    if (!required.includes(name)) {
      tables[name] = [];
      continue;
    }
    if (!Array.isArray(rows)) {
      throw new BackupError("La copia está incompleta. Elegí otro archivo. No cambiamos nada en este teléfono.");
    }
    if (!rows.every((row) => validRow(name, row))) {
      throw new BackupError("La copia tiene un registro dañado. Elegí otro archivo. No cambiamos nada en este teléfono.");
    }
    tables[name] = rows;
  }

  const pin = validPin(parsed.pin) ? parsed.pin : null;
  const account = version >= 3 ? parsed.account : null;
  if (account !== null && (typeof account !== "string" || !account.trim())) {
    throw new BackupError("La copia está incompleta. Faltan los datos de la cuenta.");
  }
  return { version, pin, account, tables };
}

function decodePhotos(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  return rows.map((row) => {
    try {
      const blob = dataUrlToBlob(row.blob);
      if (!blob.size) throw new Error();
      return { ...row, blob };
    } catch {
      throw new BackupError(
        "Una de las fotos del archivo está dañada o no es una imagen. No cambiamos nada en este teléfono.",
      );
    }
  });
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

type Counts = Record<RestoreTable, number>;
export interface RestoreSummary {
  file: Counts;
  phone: Counts;
  accountLink: "same" | "other" | "none";
  removesPin: boolean;
  unreadableNotes: number;
}
export type RestoreStep = "replace" | "discard-conflicts" | "unreadable-notes";
type ConfirmRestore = (summary: RestoreSummary, step: RestoreStep) => Promise<boolean>;

async function deviceState() {
  const instance = db();
  const counts = {} as Counts;
  for (const name of BACKUP_TABLES) counts[name] = await instance.table(name).count();
  counts.conflicts = await instance.conflicts.where("resolved").equals(0).count();
  const owner = (await instance.syncState.get("default"))?.accountId;
  return { counts, owner, hasPin: isPinSet() };
}

/**
 * Pause both writers before the preview and hold no write transaction while
 * the user decides. Preserve unreadable ciphertext, never install a broken PIN.
 * Without a confirmation UI only a lossless restore to a blank phone is safe.
 */
export async function importBackup(file: File, confirm?: ConfirmRestore): Promise<boolean> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await file.text());
  } catch {
    throw new BackupError(NOT_A_BACKUP);
  }
  const backup = validateBackup(parsed);
  const rows = backup.tables;
  for (const name of PHOTO_TABLES) rows[name] = decodePhotos(rows[name]);

  const instance = db();
  const counts = {} as Counts;
  for (const name of RESTORE_TABLES) counts[name] = rows[name].length;
  const unreadableNotes = backup.pin ? 0 :
    rows.journalEntries.filter(needsPin).length +
    rows.conflicts.filter((row) => needsPin(row.localPayload)).length;

  let pinChanged = false;
  let previousPin: PinMaterial | null = null;
  try {
    await Promise.all([pauseSyncForDeviceWipe(), pausePhotoSyncForDeviceWipe()]);
    const before = await instance.transaction("r", instance.tables, deviceState);
    const occupied = RESTORE_TABLES.some((name) => before.counts[name] > 0);
    if (occupied && !RESTORE_TABLES.some((name) => counts[name] > 0)) {
      throw new BackupError("Esta copia no tiene registros. No cambiamos nada en este teléfono.");
    }
    const summary: RestoreSummary = {
      file: counts,
      phone: { ...before.counts },
      accountLink: !backup.account ? "none" : backup.account === before.owner ? "same" : "other",
      removesPin: before.hasPin && !backup.pin,
      unreadableNotes,
    };
    if (confirm) {
      if (!await confirm(summary, "replace")) return false;
      if (backup.version < 4 && before.counts.conflicts > 0 &&
          !await confirm(summary, "discard-conflicts")) return false;
      if (unreadableNotes && !await confirm(summary, "unreadable-notes")) return false;
    } else if (unreadableNotes) {
      throw new BackupError("Confirmá en Ajustes que querés restaurar la copia sin los datos del PIN.");
    } else if (occupied || before.owner || before.hasPin) {
      throw new BackupError("Confirmá la restauración desde Ajustes antes de reemplazar tus datos.");
    }

    await instance.transaction("rw", [...RESTORE_TABLES, "syncState"], async () => {
      // Another tab can still change the phone during confirmation.
      // Recheck under the same write lock as the clears, including conflicts.
      const current = await deviceState();
      if (current.owner !== before.owner || current.hasPin !== before.hasPin ||
          RESTORE_TABLES.some((name) => current.counts[name] !== before.counts[name])) {
        throw new BackupError("Los datos del teléfono cambiaron. Volvé a elegir el archivo para revisarlos.");
      }
      previousPin = exportPinMaterial();
      preserveLegacyPhotoDeletionOwner(current.owner);
      for (const name of RESTORE_TABLES) await instance.table(name).clear();

      // Reset the old cursor. Preserve the account link from v3 onwards so a
      // different signed-in account cannot upload the restored records.
      await instance.syncState.clear();
      if (backup.account) {
        await instance.syncState.put({
          key: "default",
          lastPulledAt: 0,
          accountId: backup.account,
        });
      }

      for (const name of RESTORE_TABLES) {
        if (rows[name].length) await instance.table(name).bulkAdd(rows[name]);
      }
      // The helper restores partially written localStorage keys on failure.
      importPinMaterial(backup.pin);
      pinChanged = true;
    });
    return true;
  } catch (error) {
    // A failed commit after the callback must not strand the old notes.
    if (pinChanged) importPinMaterial(previousPin);
    if (error instanceof BackupError) throw error;
    // Dexie errors can include record contents. Never surface them.
    throw new BackupError("No pudimos restaurar la copia. Se conservaron los datos del teléfono.");
  } finally {
    resumeSyncAfterFailedWipe();
    resumePhotoSyncAfterFailedWipe();
  }
}
