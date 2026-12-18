import { db, syncBookkeeping, type ConflictRow, type JournalEntry } from "@/lib/db";
import { clearPin, decryptNote, unlock } from "@/lib/crypto";
import { minimalTombstone, type LocalRow } from "@/lib/sync/merge";

// F04 — turning the diary PIN off without destroying the diary.
//
// The key that opens an encrypted note is derived from the PIN plus a salt that
// lives only in this browser's localStorage. `clearPin()` deletes the salt, so
// once it has run, every note still encrypted is unreadable forever — setting
// the same PIN again draws a new salt and derives a different key. Removing the
// PIN used to call `clearPin()` straight after unlocking and report success.
//
// The order here is the whole fix:
//
//   1. unlock (the PIN is checked against the stored verifier);
//   2. decrypt every live encrypted note and unresolved encrypted version
//      into memory — any failure stops here with the PIN and the notes intact;
//   3. write the plaintext and strip deleted and resolved copies in one Dexie
//      transaction, refusing if a note or kept version changed since step 2;
//   4. only after that commits, remove the key material.
//
// Step 2 cannot happen inside the transaction: WebCrypto promises are not
// Dexie promises, and awaiting one would let IndexedDB commit the transaction
// early. Hence the compare-and-write in step 3.
//
// What the user must be told (Ajustes says it before the button): a decrypted
// note is an ordinary record. Encrypted bodies are withheld from sync
// (`WITHHELD_NOTE`, lib/sync/merge.ts); plaintext ones are not, so with an
// account they are backed up like the rest of the diary from now on.

export type RemovePinOutcome =
  | { ok: true; decrypted: number }
  | { ok: false; reason: "wrong-pin" | "decrypt-failed" | "changed" };

class NoteChanged extends Error {}

async function encryptedConflicts() {
  const pending = await db().conflicts.where("resolved").equals(0).toArray();
  return pending.filter(
    (row): row is ConflictRow & { id: number; localPayload: { note: string } } =>
      row.store === "journalEntries" && row.id !== undefined &&
      row.localPayload?.noteEncrypted === true &&
      typeof row.localPayload.note === "string" && row.localPayload.note.length > 0,
  );
}

export async function removePinSafely(pin: string): Promise<RemovePinOutcome> {
  // Always asked for, even when the diary is already unlocked: this turns
  // private text into ordinary records, so the person holding the phone has
  // to prove it is theirs to turn.
  if (!(await unlock(pin))) {
    return { ok: false, reason: "wrong-pin" };
  }

  // Live notes and unresolved versions become plaintext. Tombstones can hold
  // recoverable data during the support window, but removing the PIN retires
  // that key, so strip their encrypted bodies without making them readable.
  const entries = (await db().journalEntries.toArray()).filter(
    (row): row is JournalEntry & { id: number } =>
      row.noteEncrypted === true && row.id !== undefined && !row.deletedAt,
  );
  const conflicts = await encryptedConflicts();
  const plainEntries = new Map<number, string>();
  const plainConflicts = new Map<number, { recordId: string; ciphertext: string; text: string }>();
  try {
    for (const row of entries) {
      plainEntries.set(row.id, await decryptNote(row.note));
    }
    for (const row of conflicts) {
      const ciphertext = row.localPayload.note;
      plainConflicts.set(row.id, { recordId: row.recordId, ciphertext, text: await decryptNote(ciphertext) });
    }
  } catch {
    return { ok: false, reason: "decrypt-failed" };
  }

  try {
    await db().transaction("rw", db().journalEntries, db().conflicts, async () => {
      for (const row of entries) {
        const current = await db().journalEntries.get(row.id);
        if (!current || current.deletedAt || current.note !== row.note || current.noteEncrypted !== true) {
          throw new NoteChanged();
        }
        // Queue the new representation, but remember the last actual edit.
        // A fresh upload stamp alone would beat an unseen deletion on B.
        const previousUpdatedAt = current.updatedAt ?? 0;
        const at = Math.max(Date.now(), previousUpdatedAt + 1);
        await db().journalEntries.update(row.id, {
          note: plainEntries.get(row.id) ?? "",
          noteEncrypted: false,
          updatedAt: at,
          dirty: 1,
          pinConversion: { at, previousUpdatedAt, wasDirty: current.dirty === 1 },
        });
      }
      // Re-read the entire pending set under the write lock. A version may
      // have been added, replaced or discarded while WebCrypto was running.
      const currentConflicts = await encryptedConflicts();
      if (currentConflicts.length !== plainConflicts.size) throw new NoteChanged();
      for (const row of currentConflicts) {
        const kept = plainConflicts.get(row.id);
        if (!kept || kept.recordId !== row.recordId || kept.ciphertext !== row.localPayload.note) {
          throw new NoteChanged();
        }
        await db().conflicts.update(row.id, {
          localPayload: { ...row.localPayload, note: kept.text, noteEncrypted: false },
        });
      }
      await db().conflicts.where("resolved").equals(1).modify({ localPayload: null });

      // Nested bookkeeping shares this transaction's commit, but stripping a
      // tombstone must never restamp the delete or make it dirty.
      await syncBookkeeping(["journalEntries"], async () => {
        await db().table<LocalRow, number>("journalEntries")
          .filter((row) => row.noteEncrypted === true)
          .modify((row, context) => {
            // A new live encrypted note arrived while WebCrypto was running.
            if (!row.deletedAt) throw new NoteChanged();
            context.value = minimalTombstone("journalEntries", row);
          });
      });
    });
  } catch (error) {
    if (error instanceof NoteChanged) return { ok: false, reason: "changed" };
    throw error;
  }

  clearPin();
  return { ok: true, decrypted: entries.length };
}

/** How many notes on this device are encrypted right now (for the PIN card). */
export async function encryptedNoteCount(): Promise<number> {
  try {
    return (await db().journalEntries.toArray()).filter(
      (row) => row.noteEncrypted === true && !row.deletedAt,
    ).length;
  } catch {
    return 0;
  }
}
