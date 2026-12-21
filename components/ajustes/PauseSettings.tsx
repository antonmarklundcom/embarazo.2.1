import { useEffect, useRef, useState } from "react";

import { PAUSA_COPY, pausaSupportLine } from "@/lib/i18n/es-PY/pausa";
import { pauseHere, resumeHere, usePause } from "@/lib/pausa/client";

// Piece 0.13 — "Pausar el seguimiento", the Ajustes row. Rendered inside
// "Modo de uso" (ModeSettings), which is where the mode is switched, so the
// action exists once on the screen.
//
// Pausing asks once, inline, like DangerZone: one confirm that says what stops
// and what is kept, and no reason. Resuming is one tap. Focus moves into the
// confirm when it opens and back to the row's button when it closes, so a
// screen-reader or keyboard user is never left on a button that vanished.
//
// No client directive here, as in the rest of this folder: the boundary is
// AjustesClient.

export function PauseSettings({
  canPause,
}: {
  /** `canOfferPause`: pregnancy mode, a pregnancy, no birth recorded. */
  canPause: boolean;
}) {
  // 0.13 rebuild: the pause is this phone's server-confirmed state, not a
  // profile field.
  const { paused, pending, resumedElsewhere } = usePause();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const confirmTitle = useRef<HTMLParagraphElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const support = pausaSupportLine();

  useEffect(() => {
    if (confirming) confirmTitle.current?.focus();
    else if (restoreFocus.current) {
      restoreFocus.current = false;
      trigger.current?.focus();
    }
  }, [confirming]);

  async function apply(next: boolean) {
    setBusy(true);
    setError("");
    if (next) {
      // Applies on this phone at once; "pending" is shown by `pending` below.
      const change = await pauseHere();
      setBusy(false);
      if (change === "failed") {
        setError(PAUSA_COPY.saveFailed);
        return;
      }
    } else {
      const change = await resumeHere();
      setBusy(false);
      if (change !== "done") {
        setError(change === "needs-connection"
          ? PAUSA_COPY.resumeNeedsConnection
          : change === "conflict" ? PAUSA_COPY.resumeConflict : PAUSA_COPY.saveFailed);
        return;
      }
    }
    restoreFocus.current = true;
    setConfirming(false);
  }

  function cancel() {
    restoreFocus.current = true;
    setConfirming(false);
  }

  if (paused) {
    return (
      <div className="mt-4 border-t border-black/5 pt-4" data-testid="pausa-ajustes">
        <p className="text-sm font-extrabold text-ink">{PAUSA_COPY.pausedLine}</p>
        <p className="mt-1 text-sm text-muted">{PAUSA_COPY.pausedDetail}</p>
        {pending && <p role="status" className="mt-1 text-sm text-muted">{PAUSA_COPY.pausePending}</p>}
        {support && <p className="mt-1 text-sm text-muted">{support}</p>}
        <button
          ref={trigger}
          type="button"
          onClick={() => void apply(false)}
          disabled={busy}
          className="mt-3 min-h-[44px] w-full rounded-tile bg-petrol px-4 py-2.5 text-sm font-medium text-white disabled:opacity-60"
        >
          {PAUSA_COPY.resume}
        </button>
        {error && <p role="alert" className="mt-2 text-sm text-terracotta">{error}</p>}
      </div>
    );
  }

  if (!canPause) return null;

  return (
    <div className="mt-4 border-t border-black/5 pt-4" data-testid="pausa-ajustes">
      {resumedElsewhere && !confirming && (
        <p role="status" className="mb-2 text-sm text-muted">{PAUSA_COPY.resumedElsewhere}</p>
      )}
      {!confirming ? (
        <>
          <button
            ref={trigger}
            type="button"
            onClick={() => setConfirming(true)}
            className="min-h-[44px] w-full rounded-tile border border-black/10 bg-cream px-4 py-2.5 text-sm font-medium text-ink"
          >
            {PAUSA_COPY.row}
          </button>
          <p className="mt-1.5 text-xs text-muted">{PAUSA_COPY.rowHint}</p>
        </>
      ) : (
        <div role="group" aria-labelledby="pausa-confirm-title" aria-describedby="pausa-confirm-body" className="space-y-2">
          <p
            id="pausa-confirm-title"
            ref={confirmTitle}
            tabIndex={-1}
            className="text-sm font-extrabold text-ink outline-none"
          >
            {PAUSA_COPY.confirmTitle}
          </p>
          <p id="pausa-confirm-body" className="text-sm text-ink/80">
            {PAUSA_COPY.confirmBody}
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => void apply(true)}
              disabled={busy}
              className="min-h-[44px] flex-1 rounded-tile bg-petrol px-4 py-2.5 text-sm font-medium text-white disabled:opacity-60"
            >
              {PAUSA_COPY.confirm}
            </button>
            <button
              type="button"
              onClick={cancel}
              disabled={busy}
              className="min-h-[44px] flex-1 rounded-tile bg-white px-4 py-2.5 text-sm font-medium text-petrol shadow-soft"
            >
              {PAUSA_COPY.cancel}
            </button>
          </div>
        </div>
      )}
      {error && <p role="alert" className="mt-2 text-sm text-terracotta">{error}</p>}
    </div>
  );
}
