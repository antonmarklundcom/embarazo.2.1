"use client";

import { encryptNote, isPinSet, isUnlocked } from "@/lib/crypto";
import { db, notDeleted, softDelete, type ConflictRow, type JournalEntry } from "@/lib/db";
import { unresolvedConflicts } from "@/lib/sync/client";

// Plan item 4.3 — "La historia del nacimiento".
//
// The story is a journal entry like a diary note, with one extra, non-indexed
// field: `kind: "historia-nacimiento"`. Nothing else is new, on purpose:
//
//   * no Dexie version change: `kind` is not indexed, and Dexie stores any
//     extra property of a row as it is;
//   * no server migration and no wire-format change: the sync payload is the
//     row's own fields (`toPayload`, lib/sync/merge.ts), which the server never
//     looks inside; a story stays far under MAX_PAYLOAD_BYTES (STORY_MAX_LENGTH);
//   * the PIN encrypts its `note` exactly like a diary note (and the note is
//     then withheld from sync, like every PIN note); backup, restore, conflict
//     copies, PIN removal and account deletion all cover `journalEntries`.
//
// An older app version that meets the row shows it as one more diary note
// (no mood, no symptoms). It never rewrites `kind`: Dexie updates and the sync
// merge keep fields they do not know. test/db/birthStory.test.ts proves it.

export const BIRTH_STORY_KIND = "historia-nacimiento";
/** Far below the 64 KB per-record sync limit, even with every character accented. */
export const STORY_MAX_LENGTH = 20_000;

export type StoryEntry = JournalEntry & { kind?: string };

export function isBirthStory(entry: object | null | undefined): boolean {
  return !!entry && (entry as { kind?: unknown }).kind === BIRTH_STORY_KIND;
}

/**
 * The kept copies (sync conflicts) for one page: the story page when
 * `birthStory`, the diary and symptom log otherwise. A kept copy carries the
 * row's whole body, `kind` included (`localBodyOf`, lib/sync/merge.ts).
 * `unresolvedConflicts` already leaves out a copy a later deletion superseded.
 */
export async function unresolvedConflictsFor(birthStory: boolean): Promise<ConflictRow[]> {
  return (await unresolvedConflicts()).filter((conflict) => isBirthStory(conflict.localPayload) === birthStory);
}

/** Her story: the most recently written one, if two devices each started one. */
export function currentStory(entries: readonly StoryEntry[]): StoryEntry | undefined {
  return notDeleted([...entries])
    .filter(isBirthStory)
    .sort((a, b) => (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt))[0];
}

export async function readStories(): Promise<StoryEntry[]> {
  return (await db().journalEntries.toArray()).filter(isBirthStory) as StoryEntry[];
}

export class PinLockedError extends Error {
  constructor() { super("pin-locked"); }
}

/** Written with a PIN on another phone: this phone holds no text, only the marker. */
export class WithheldStoryError extends Error {
  constructor() { super("withheld"); }
}

export function isWithheld(entry: StoryEntry | undefined): boolean {
  return !!entry && (entry as { noteWithheld?: boolean }).noteWithheld === true;
}

/**
 * Save (or replace) the story's text. Encrypted when a PIN is set, like the diary.
 * A story whose text was withheld (PIN on another phone) is never overwritten
 * from here: this phone cannot see it, and an edit would fork it silently.
 */
export async function saveStory(text: string, week: number, existing?: StoryEntry): Promise<void> {
  if (isWithheld(existing)) throw new WithheldStoryError();
  const plain = text.slice(0, STORY_MAX_LENGTH);
  let note = plain;
  let noteEncrypted = false;
  if (isPinSet()) {
    if (!isUnlocked()) throw new PinLockedError();
    note = await encryptNote(plain);
    noteEncrypted = true;
  }
  if (existing?.id) {
    await db().journalEntries.update(existing.id, { note, noteEncrypted });
    return;
  }
  const row: StoryEntry = { week, symptoms: [], note, noteEncrypted, createdAt: Date.now(), kind: BIRTH_STORY_KIND };
  await db().journalEntries.add(row);
}

/**
 * "Borrar mi historia" deletes every story row, including one another phone
 * started at the same time, so an older copy never reappears. Soft deletes,
 * so it reaches her other devices like a diary note's.
 */
export async function deleteStory(): Promise<void> {
  for (const entry of notDeleted(await readStories())) {
    if (entry.id) await softDelete("journalEntries", entry.id);
  }
}

/** What she chose to share: her title, and only the words she picked. */
export function shareText(title: string, excerpt: string): string {
  return [title.trim(), excerpt.trim()].filter(Boolean).join("\n\n");
}

export function whatsAppHref(text: string): string {
  return `https://wa.me/?text=${encodeURIComponent(text)}`;
}
