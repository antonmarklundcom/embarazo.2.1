import { isPhotoStore, type PhotoStore } from "@/lib/photos/keys";

// Keep the installed clients' keys. Old entries have no owner; they must never
// acquire the next signed-in account just because the device was wiped.
const DELETE_QUEUE_KEY = "mibebe.photos.deleteQueue";
const DELETE_ALL_KEY = "mibebe.photos.deleteAllPending";
const UNKNOWN_OWNER_KEY = "mibebe.photos.legacyUnidentified";

export interface QueuedPhotoDelete {
  store: PhotoStore;
  recordId: string;
  accountId?: string;
}

function owner(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function readPhotoDeleteQueue(): QueuedPhotoDelete[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(DELETE_QUEUE_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item) =>
      item && isPhotoStore(item.store) && typeof item.recordId === "string"
        ? [{ store: item.store, recordId: item.recordId, accountId: owner(item.accountId) }]
        : [],
    );
  } catch {
    return [];
  }
}

export function writePhotoDeleteQueue(queue: QueuedPhotoDelete[]): void {
  if (queue.length === 0) localStorage.removeItem(DELETE_QUEUE_KEY);
  else localStorage.setItem(DELETE_QUEUE_KEY, JSON.stringify(queue));
}

/** Null means a legacy obligation whose original account is still unknown. */
export function readPhotoDeleteAllOwners(): (string | null)[] {
  try {
    const raw = localStorage.getItem(DELETE_ALL_KEY);
    if (raw === "1") return [null];
    const parsed: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(parsed)
      ? [...new Set(parsed.filter((item): item is string | null => item === null || owner(item) !== undefined))]
      : [];
  } catch {
    return [];
  }
}

export function writePhotoDeleteAllOwners(owners: (string | null)[]): void {
  if (owners.length === 0) localStorage.removeItem(DELETE_ALL_KEY);
  else localStorage.setItem(DELETE_ALL_KEY, JSON.stringify([...new Set(owners)]));
}

/** Call BEFORE replacing the original IndexedDB account link, never at login. */
export function preserveLegacyPhotoDeletionOwner(accountId: string | undefined): void {
  if (typeof localStorage === "undefined") return;
  const queue = readPhotoDeleteQueue();
  const owners = readPhotoDeleteAllOwners();
  if (!accountId) {
    // Once the original link is absent, a later adoption cannot identify it.
    if (queue.some((item) => !item.accountId) || owners.includes(null)) {
      localStorage.setItem(UNKNOWN_OWNER_KEY, "1");
    }
    return;
  }
  if (localStorage.getItem(UNKNOWN_OWNER_KEY) === "1") return;
  if (queue.some((item) => !item.accountId)) {
    writePhotoDeleteQueue(queue.map((item) => ({ ...item, accountId: item.accountId ?? accountId })));
  }
  if (owners.includes(null)) {
    writePhotoDeleteAllOwners(owners.map((item) => item ?? accountId));
  }
}

/** Only after the server has confirmed this account and its photo objects gone. */
export function forgetDeletedAccountPhotoJobs(accountId: string): void {
  writePhotoDeleteQueue(readPhotoDeleteQueue().filter(job => job.accountId !== accountId));
  writePhotoDeleteAllOwners(readPhotoDeleteAllOwners().filter(owner => owner !== accountId));
  writePhotoDeleteAllGeneration(accountId, undefined);
  if (readPhotoUploadAgreement()?.accountId === accountId) writePhotoUploadAgreement(null);
}

// ---------------------------------------------------------------------------
// Wave 0 item 0.6 — this phone's own agreement to upload
// ---------------------------------------------------------------------------
//
// New keys, next to the old ones (none renamed). The agreement is local and
// never synced: switching backup on on phone A is not consent on phone B. It
// names the account and the backup generation the server answered when SHE
// switched it on HERE; every signed upload and confirm carries that
// generation, and the server refuses it once that generation was switched off.

const UPLOAD_AGREEMENT_KEY = "mibebe.photos.uploadAgreement";
const DELETE_ALL_GENERATION_KEY = "mibebe.photos.deleteAllGeneration";

export interface PhotoUploadAgreement {
  accountId: string;
  generation: number;
}

const isGeneration = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function readPhotoUploadAgreement(): PhotoUploadAgreement | null {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(UPLOAD_AGREEMENT_KEY) ?? "null");
    if (!parsed || typeof parsed !== "object") return null;
    const { accountId, generation } = parsed as Record<string, unknown>;
    const account = owner(accountId);
    return account && isGeneration(generation) ? { accountId: account, generation } : null;
  } catch {
    return null;
  }
}

export function writePhotoUploadAgreement(agreement: PhotoUploadAgreement | null): void {
  if (!agreement) localStorage.removeItem(UPLOAD_AGREEMENT_KEY);
  else localStorage.setItem(UPLOAD_AGREEMENT_KEY, JSON.stringify(agreement));
}

/** The account whose agreement ended because backup was switched off on another phone (for Ajustes). */
const AGREEMENT_ENDED_KEY = "mibebe.photos.uploadAgreementEnded";

export function readPhotoAgreementEndedElsewhere(): string | null {
  try {
    return owner(localStorage.getItem(AGREEMENT_ENDED_KEY)) ?? null;
  } catch {
    return null;
  }
}

export function writePhotoAgreementEndedElsewhere(accountId: string | null): void {
  if (!accountId) localStorage.removeItem(AGREEMENT_ENDED_KEY);
  else localStorage.setItem(AGREEMENT_ENDED_KEY, accountId);
}

/**
 * The account where this phone's switch-off was already superseded: it ended
 * an older generation, but another phone had switched backup on again since,
 * so the account is still on. Ajustes says so instead of claiming "off".
 */
const OFF_SUPERSEDED_KEY = "mibebe.photos.offSuperseded";

export function readPhotoOffSuperseded(): string | null {
  try {
    return owner(localStorage.getItem(OFF_SUPERSEDED_KEY)) ?? null;
  } catch {
    return null;
  }
}

export function writePhotoOffSuperseded(accountId: string | null): void {
  if (!accountId) localStorage.removeItem(OFF_SUPERSEDED_KEY);
  else localStorage.setItem(OFF_SUPERSEDED_KEY, accountId);
}

/** The generation a queued switch-off is for, per account (absent: unknown). */
export function readPhotoDeleteAllGeneration(accountId: string): number | undefined {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(DELETE_ALL_GENERATION_KEY) ?? "{}");
    const value = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>)[accountId] : undefined;
    return isGeneration(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function writePhotoDeleteAllGeneration(accountId: string, generation: number | undefined): void {
  let map: Record<string, number> = {};
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(DELETE_ALL_GENERATION_KEY) ?? "{}");
    if (parsed && typeof parsed === "object") {
      map = Object.fromEntries(Object.entries(parsed as Record<string, unknown>)
        .filter((entry): entry is [string, number] => isGeneration(entry[1])));
    }
  } catch {
    map = {};
  }
  if (generation === undefined) delete map[accountId];
  else map[accountId] = Math.max(generation, map[accountId] ?? 0);
  if (Object.keys(map).length === 0) localStorage.removeItem(DELETE_ALL_GENERATION_KEY);
  else localStorage.setItem(DELETE_ALL_GENERATION_KEY, JSON.stringify(map));
}
