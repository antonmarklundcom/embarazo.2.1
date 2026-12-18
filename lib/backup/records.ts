import type { RestoreTable } from "../backup";
import type { PinMaterial } from "../crypto";

type Row = Record<string, unknown>;

export function isObject(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function strings(value: unknown) {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function numbers(row: Row, ...keys: string[]) {
  return keys.every((key) => Number.isFinite(row[key]));
}

function optionalNumbers(row: Row, ...keys: string[]) {
  return keys.every((key) => row[key] === undefined || Number.isFinite(row[key]));
}

function noteFields(row: Row) {
  return (row.noteEncrypted === undefined || typeof row.noteEncrypted === "boolean") &&
    (row.noteWithheld === undefined || typeof row.noteWithheld === "boolean") &&
    (typeof row.note === "string" || (row.noteWithheld === true && row.note === undefined));
}

// Dexie can assign an absent ++id. Preserve and check any supplied identity.
export function validRow(table: RestoreTable, row: unknown): row is Row {
  if (!isObject(row) ||
    (row.id !== undefined && (typeof row.id !== "number" || !Number.isSafeInteger(row.id) || row.id <= 0)) ||
    (row.uid !== undefined && !text(row.uid)) ||
    !optionalNumbers(row, "updatedAt", "uploadedAt", "remoteDeletedAt") ||
    (row.dirty !== undefined && row.dirty !== 0 && row.dirty !== 1) ||
    (row.deletedAt != null && !Number.isFinite(row.deletedAt))) return false;

  // A pulled tombstone can have only identity and sync metadata, no body.
  if (typeof row.deletedAt === "number" && row.deletedAt > 0 && text(row.uid) &&
      numbers(row, "updatedAt") && table !== "conflicts" && table !== "photoEntries" && table !== "carnePhotos") {
    return true;
  }

  switch (table) {
    case "profile":
      return numbers(row, "createdAt") &&
        ["department", "city", "mode", "role", "locale", "heroTheme"].every(
          (key) => row[key] === undefined || typeof row[key] === "string",
        ) &&
        (row.photoBackup === undefined || typeof row.photoBackup === "boolean") &&
        (row.babies === undefined || (Array.isArray(row.babies) && row.babies.every(
          (baby) => isObject(baby) && (baby.name === undefined || typeof baby.name === "string"),
        )));
    case "pregnancy":
      return numbers(row, "lmpDate", "dueDate", "createdAt") &&
        optionalNumbers(row, "gestationDays", "plannedDeliveryDate", "birthDate", "birthRecordedAt");
    case "journalEntries":
      return numbers(row, "week", "createdAt") && strings(row.symptoms) && noteFields(row);
    case "kickSessions":
      return numbers(row, "startedAt", "count") && optionalNumbers(row, "completedAt");
    case "contractionEntries":
      return numbers(row, "startedAt", "durationSec", "intervalSec") &&
        (row.inProgress === undefined || typeof row.inProgress === "boolean");
    case "weightEntries":
      return numbers(row, "date", "kg");
    case "checklistState":
      return text(row.key) && typeof row.done === "boolean";
    case "photoEntries":
      return numbers(row, "week", "createdAt") && text(row.blob);
    case "carnePhotos":
      return numbers(row, "createdAt") && text(row.blob);
    case "cycles":
      return numbers(row, "startDate", "createdAt") && optionalNumbers(row, "endDate");
    case "cycleSettings":
      return numbers(row, "avgCycleLength", "avgPeriodLength");
    case "clinical": {
      // Even an emptied clinical form can leave the singleton with only its id.
      const fields = ["bloodType", "allergies", "notes"];
      return (row.id !== undefined || row.uid !== undefined || fields.some((key) => key in row)) &&
        fields.every((key) => row[key] === undefined || typeof row[key] === "string");
    }
    case "sleepEntries":
      return numbers(row, "date", "minutes", "quality") &&
        (row.reasons === undefined || strings(row.reasons));
    case "favoriteNames":
      return text(row.name) && numbers(row, "createdAt");
    case "conflicts": {
      const payload = row.localPayload;
      return row.store === "journalEntries" && text(row.recordId) && row.resolved === 0 &&
        numbers(row, "detectedAt", "localUpdatedAt", "remoteUpdatedAt") &&
        // A local deletion has no body. Keep its conflict identity intact.
        (payload === null || (isObject(payload) && noteFields(payload) &&
          optionalNumbers(payload, "week", "createdAt") &&
          (payload.symptoms === undefined || strings(payload.symptoms))));
    }
  }
}

function bytes(value: string, size: number) {
  if (value.length !== 4 * Math.ceil(size / 3)) return false;
  try {
    const binary = atob(value);
    return binary.length === size && btoa(binary) === value;
  } catch {
    return false;
  }
}

// lib/crypto.ts writes a 16-byte salt and a 12-byte IV followed by the
// 15-byte verifier and 16-byte GCM tag. Authentication still requires the PIN.
export function validPin(value: unknown): value is PinMaterial {
  if (!isObject(value) || !text(value.salt) || !text(value.verifier)) return false;
  const [iv, data, extra] = value.verifier.split(":");
  return bytes(value.salt, 16) && !!iv && bytes(iv, 12) && !!data && bytes(data, 31) &&
    extra === undefined;
}

export function needsPin(row: unknown): boolean {
  // An empty sync placeholder has no encrypted bytes on this device.
  return isObject(row) && row.noteEncrypted === true &&
    !(row.noteWithheld === true && !row.note);
}
