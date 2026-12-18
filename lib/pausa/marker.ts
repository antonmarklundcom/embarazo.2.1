// Piece 0.13 — when may this phone tell the server "she resumed", and which
// pause is it resuming?
//
// An ordinary snapshot publish never carries the pause flag, so a phone that
// has not synced the pause yet cannot lift it (the server ignores a publish
// without the flag while paused). Only a resume this phone actually observed
// sends `paused: false`, together with the `pausedAt` of the pause it saw:
//
//   * The marker holds the `pausedAt` of the latest pause this phone SAW on
//     its profile — her tap on "Pausar", a publish, or an app start after sync
//     brought the pause. A larger value replaces a smaller one, never the
//     other way round.
//   * While the marker is set and the profile is no longer paused (her tap on
//     "Reanudar", or sync bringing the resume), the next publish from this
//     phone carries `paused: false, pausedAt: <marker>`; a successful one
//     clears the marker. The server lifts the pause only if that value is at
//     least the stored pause's (`resumeLifts` in lib/server/sharing.ts), so a
//     stale resume of an earlier pause cannot lift a later one.
//   * A phone that never saw the pause has no marker and sends nothing.
//   * The previous format ("1", no identity) is read as "a pause was seen,
//     which one unknown": the resume is sent without `pausedAt` and lifts only
//     a pause stored without one. It is replaced by a number the moment this
//     phone sees a pause again, so it cannot keep anything paused.
//
// New key (never rename existing `mibebe.*` keys).

export const PAUSE_SEEN_KEY = "mibebe.sharing.pauseSeen";

/** A pause is pending a resume from this phone; `pausedAt` undefined = unknown. */
export interface PendingResume {
  pausedAt?: number;
}

function readMarker(): string | null {
  try {
    return localStorage.getItem(PAUSE_SEEN_KEY);
  } catch {
    return null;
  }
}

function asPausedAt(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 1 ? value : undefined;
}

/** Record the pause this phone just observed (`pausedAt` of its profile). */
export function notePaused(pausedAt: number | null | undefined): void {
  if (typeof pausedAt !== "number" || !Number.isFinite(pausedAt)) return;
  const current = asPausedAt(readMarker());
  if (current !== undefined && current >= pausedAt) return;
  try {
    localStorage.setItem(PAUSE_SEEN_KEY, String(Math.trunc(pausedAt)));
  } catch {
    // Storage refused: the resume is then carried by the phone that made it.
  }
}

/** The resume this phone still owes the server, or null. */
export function resumePending(paused: boolean): PendingResume | null {
  if (paused) return null;
  const raw = readMarker();
  if (raw === null) return null;
  const pausedAt = asPausedAt(raw);
  return pausedAt === undefined ? {} : { pausedAt };
}

/** The resume was stored by the server. */
export function clearPauseSeen(): void {
  try {
    localStorage.removeItem(PAUSE_SEEN_KEY);
  } catch {
    // Nothing to forget.
  }
}
