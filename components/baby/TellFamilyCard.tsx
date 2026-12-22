"use client";

import { useEffect, useState } from "react";

import { TELL_FAMILY_COPY as COPY } from "@/lib/i18n/es-PY/nacimiento";
import { publishCompanionSnapshot, switchSharedField, type SharedView } from "@/lib/sharing/client";

/**
 * Plan 2.2 — on Hoy after the birth: may the people she invited know?
 *
 * Asked, never assumed. It shows only when somebody would be told and she has
 * not said yes. Taking it back is in Familia. Once she has said yes, opening
 * Hoy sends the current age in weeks, so the family does not see an old one.
 */
export function TellFamilyCard({ ownerView, onTold }: { ownerView: SharedView | null; onTold: () => void }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const told = ownerView?.fields?.birth;

  useEffect(() => {
    if (told === true) void publishCompanionSnapshot();
  }, [told]);

  const companions = (ownerView?.members ?? []).filter((member) => member.role !== "owner");
  // `undefined`: the server did not say. Nothing is asked and nothing is sent.
  if (told !== false || companions.length === 0) return null;

  async function tell() {
    setBusy(true);
    setFailed(false);
    const result = await switchSharedField("birth", true);
    setBusy(false);
    if (result === "done") onTold();
    else setFailed(true);
  }

  return (
    <section aria-label={COPY.title} className="rounded-card bg-white p-4 shadow-soft">
      <h2 className="text-base font-extrabold text-ink">{COPY.title}</h2>
      <p className="mt-1 text-sm leading-relaxed text-muted">{COPY.body}</p>
      <button
        type="button"
        disabled={busy}
        onClick={() => void tell()}
        className="mt-3 min-h-[44px] w-full rounded-tile bg-petrol px-4 py-2.5 text-sm font-extrabold text-white disabled:opacity-60"
      >
        {COPY.button}
      </button>
      {failed && (
        <p role="alert" className="mt-2 text-sm font-semibold text-terracotta">
          {COPY.failed}
        </p>
      )}
    </section>
  );
}
