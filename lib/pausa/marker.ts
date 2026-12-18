// Piece 0.13 — when may this phone tell the server "she resumed"?
//
// An ordinary snapshot publish never carries the pause flag, so a phone that
// has not synced the pause yet cannot lift it (the server ignores a publish
// without the flag while paused). Only a resume this phone actually observed
// sends `paused: false`:
//
//   * The marker is set whenever this phone SEES its profile paused — her
//     tap on "Pausar", a publish, or an app start after sync brought the pause.
//   * While the marker is set and the profile is no longer paused (her tap on
//     "Reanudar", or sync bringing the resume), the next publish from this
//     phone carries `paused: false`; a successful one clears the marker. An
//     offline or failed resume therefore retries at the next publish / app
//     start instead of leaving the family on the neutral line for good.
//   * A phone that never saw the pause has no marker and sends nothing.
//
// New key (never rename existing `mibebe.*` keys).

export const PAUSE_SEEN_KEY = "mibebe.sharing.pauseSeen";

/** Record what this phone just observed about the pause. */
export function notePaused(paused: boolean): void {
  if (!paused) return;
  try {
    localStorage.setItem(PAUSE_SEEN_KEY, "1");
  } catch {
    // Storage refused: the resume is then carried by the phone that made it.
  }
}

/** True while a resume this phone observed has not reached the server yet. */
export function resumePending(paused: boolean): boolean {
  if (paused) return false;
  try {
    return localStorage.getItem(PAUSE_SEEN_KEY) === "1";
  } catch {
    return false;
  }
}

/** The resume was stored by the server. */
export function clearPauseSeen(): void {
  try {
    localStorage.removeItem(PAUSE_SEEN_KEY);
  } catch {
    // Nothing to forget.
  }
}
