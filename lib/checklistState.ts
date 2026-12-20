import { db } from "./db";

// Wave 3 item 3.5 — one write path for a tick on the trimester to-dos, used by
// the Checklist tab and by the open task on Hoy. Same rows as every other
// checklist (`{ key, done }` in `checklistState`); the sync hooks in
// `lib/db.ts` stamp them like any other edit.
//
// It sets a value rather than flipping one, so a double tap, or a tap on Hoy
// and one on the Checklist tab, both land on what she meant.

export async function setChecklistDone(key: string, done: boolean): Promise<void> {
  const table = db().checklistState;
  const existing = await table.where("key").equals(key).first();
  if (existing?.id !== undefined) {
    if (existing.done !== done) await table.update(existing.id, { done });
    return;
  }
  if (done) await table.add({ key, done: true });
}
