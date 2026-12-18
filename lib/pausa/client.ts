"use client";

// Piece 0.13 — "Pausar el seguimiento", the device half.
//
// One write to the profile row, then two best-effort follow-ups that make the
// pause true beyond this screen:
//   1. push: this phone re-publishes its schedule with the silenced categories
//      emptied (`applyPauseToPush`), which REPLACES the queued reminders on the
//      server — already-queued pokes are cancelled, not only future ones;
//   2. family: the companion snapshot is re-published in its neutral form
//      (`publishCompanionSnapshot` reads the pause), and the server serves
//      only that neutral state from then on.
// Nobody is notified. Sync carries the field to her other phones like the rest
// of the profile row (the Dexie hook marks it dirty).

import { db, notDeleted } from "@/lib/db";
import { applyPauseToPush } from "@/lib/push/client";
import { publishCompanionSnapshot } from "@/lib/sharing/client";
import { pausePatch } from "./state";
import { notePaused } from "./marker";

/** Pause or resume. True when the change was stored on this phone. */
export async function setTrackingPaused(paused: boolean): Promise<boolean> {
  try {
    const profile = notDeleted(await db().profile.toArray())[0];
    if (profile?.id === undefined) return false;
    const patch = pausePatch(paused);
    await db().profile.update(profile.id, patch);
    // Seen here, so a later resume from this phone is delivered even if this
    // publish (or the resume's) never reaches the server.
    notePaused(patch.pausedAt);
  } catch {
    return false;
  }
  // Neither follow-up may fail the change itself: offline, signed out or push
  // off are ordinary, and both are repeated on the next app start / publish.
  void applyPauseToPush().catch(() => undefined);
  void publishCompanionSnapshot().catch(() => false);
  return true;
}
