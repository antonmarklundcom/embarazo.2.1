"use client";

import { useEffect, useState } from "react";

import { formatAppointment } from "@/lib/appointments";
import { INVITATION_PREVIEW_COPY as COPY, SHARING_LEVELS_COPY } from "@/lib/i18n/es-PY/compartir";
import { babyAgeInWeeks, TELL_FAMILY_COPY } from "@/lib/i18n/es-PY/nacimiento";
import { OPTIONAL_FIELDS, type ChoiceField, type OptionalField } from "@/lib/sharing/choices";
import { readSharingPreview, switchSharedField, type SharingPreview } from "@/lib/sharing/client";
import type { CompanionSnapshot } from "@/lib/sharing/fields";

// Plan 2.9 — what an invitation shares, shown before she sends one.
//
// The rows are the snapshot itself (`readSharingPreview` uses the publish's own
// functions), not a sentence somebody has to remember to update. `SHOWN` has a
// key for every field of `CompanionSnapshot`, so a field added there without a
// row here does not compile.

type Show = (snapshot: CompanionSnapshot) => string | null;
const SHOWN: Record<Exclude<keyof CompanionSnapshot, "updatedAt">, Show> & { updatedAt: "footnote" } = {
  week: (s) => (s.week ? String(s.week) : null),
  dueDate: (s) => (s.dueDate ? formatAppointment(s.dueDate) : null),
  nextAppointmentAt: (s) => (s.nextAppointmentAt ? formatAppointment(s.nextAppointmentAt) : null),
  babyName: (s) => s.babyName,
  born: () => COPY.yes,
  babyAgeWeeks: (s) => (s.babyAgeWeeks === null ? null : babyAgeInWeeks(s.babyAgeWeeks)),
  updatedAt: "footnote",
};

/** A pregnancy and a birth are never served together, so neither are their rows. */
const PREGNANCY_ONLY: readonly (keyof CompanionSnapshot)[] = ["week", "dueDate", "nextAppointmentAt"];
const BIRTH_ONLY: readonly (keyof CompanionSnapshot)[] = ["born", "babyAgeWeeks"];

function isOptional(field: keyof CompanionSnapshot): field is OptionalField {
  return (OPTIONAL_FIELDS as readonly string[]).includes(field);
}

function Row({ label, value, muted }: { label: string; value: string; muted: boolean }) {
  return (
    <div className="flex justify-between gap-3">
      <dt className="text-muted">{label}</dt>
      <dd className={`text-right font-semibold ${muted ? "text-muted" : "text-ink"}`}>{value}</dd>
    </div>
  );
}

function SnapshotRows({ preview }: { preview: SharingPreview }) {
  const { snapshot, fields } = preview;
  const hidden = snapshot.born ? PREGNANCY_ONLY : BIRTH_ONLY;
  return (Object.keys(SHOWN) as (keyof CompanionSnapshot)[]).map((field) => {
    if (field === "updatedAt" || hidden.includes(field)) return null;
    const value = SHOWN[field](snapshot);
    const leftOut = isOptional(field) && !fields[field];
    return (
      <Row key={field} label={COPY[field]} value={value ?? (leftOut ? COPY.leftOut : COPY.empty)} muted={value === null} />
    );
  });
}

/** The pareja's own rows: only the levels she switched on carry a value. */
function ExtraRows({ preview: { extras, levels } }: { preview: SharingPreview }) {
  const weight = extras.weightGrams === null
    ? null
    : `${(extras.weightGrams / 1000).toLocaleString("es-PY", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} kg`;
  const kicks = extras.kickCount === null ? null : String(extras.kickCount);
  return (
    <>
      <Row label={COPY.weight} value={weight ?? (levels.peso ? COPY.empty : COPY.leftOut)} muted={weight === null} />
      <Row label={COPY.kicks} value={kicks ?? (levels.pataditas ? COPY.empty : COPY.leftOut)} muted={kicks === null} />
    </>
  );
}

export function InvitationPreview({
  refreshKey,
  ready = true,
}: {
  /** Re-read when this changes (a publish or a level change just finished). */
  refreshKey?: unknown;
  /** False while the first publish is still asking the server for her choices. */
  ready?: boolean;
}) {
  const [preview, setPreview] = useState<SharingPreview | null>(null);
  const [read, setRead] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    let cancelled = false;
    void readSharingPreview().catch(() => null).then((next) => {
      if (cancelled) return;
      setPreview(next);
      setRead(true);
    });
    return () => {
      cancelled = true;
    };
  }, [refreshKey, ready]);

  async function toggle(field: ChoiceField, shared: boolean) {
    setBusy(true);
    setMessage("");
    const result = await switchSharedField(field, shared);
    setPreview(await readSharingPreview().catch(() => null));
    setBusy(false);
    if (result === "done") setMessage(shared ? (field === "birth" ? TELL_FAMILY_COPY.done : "") : COPY.doneOff);
    else if (result === "needs-connection") setMessage(COPY.needsConnection);
    else setMessage(result === "account-mismatch" ? SHARING_LEVELS_COPY.accountMismatch : SHARING_LEVELS_COPY.failed);
  }

  if (!preview) {
    return (
      <p role="status" className="mt-3 rounded-tile bg-cream p-3 text-sm text-muted">
        {read && ready ? COPY.unknown : COPY.loading}
      </p>
    );
  }

  // Plan 2.2: recorded but not told (or in "Planeando"): nothing new is sent,
  // so there are no rows to preview, only what is true.
  const quiet = preview.birth === "untold" || preview.birth === "held";
  const switches: ChoiceField[] = preview.birth === "none"
    ? [...OPTIONAL_FIELDS]
    : [...(preview.birth === "untold" || preview.fields.birth ? (["birth"] as const) : []), "babyName"];

  return (
    <section aria-label={COPY.title} className="mt-3 rounded-tile border border-line bg-cream p-3">
      <h3 className="text-sm font-extrabold text-ink">{COPY.title}</h3>
      {quiet ? (
        <p className="mt-2 rounded-tile bg-white p-3 text-sm leading-relaxed text-ink">{COPY.nothingNew}</p>
      ) : (
      <>
      <p className="mt-0.5 text-xs leading-relaxed text-muted">{COPY.intro}</p>

      <section aria-label={COPY.partnerTitle} className="mt-3 rounded-tile bg-white p-3">
        <h4 className="text-xs font-extrabold uppercase tracking-[1.6px] text-petrol">{COPY.partnerTitle}</h4>
        <dl className="mt-2 space-y-1 text-sm">
          <SnapshotRows preview={preview} />
          {preview.birth === "none" && <ExtraRows preview={preview} />}
        </dl>
        <p className="mt-2 text-xs leading-relaxed text-muted">{COPY.partnerExtra}</p>
      </section>

      <section aria-label={COPY.familyTitle} className="mt-2 rounded-tile bg-white p-3">
        <h4 className="text-xs font-extrabold uppercase tracking-[1.6px] text-petrol">{COPY.familyTitle}</h4>
        <dl className="mt-2 space-y-1 text-sm">
          <SnapshotRows preview={preview} />
        </dl>
      </section>
      </>
      )}

      <h4 className="mt-3 text-sm font-extrabold text-ink">{COPY.switchesTitle}</h4>
      <ul className="mt-2 space-y-2">
        {switches.map((field) => {
          const on = preview.fields[field];
          return (
            <li key={field}>
              <button
                type="button"
                role="switch"
                aria-checked={on}
                disabled={busy}
                onClick={() => void toggle(field, !on)}
                className={`flex min-h-[44px] w-full items-start gap-3 rounded-tile border px-3 py-2.5 text-left disabled:opacity-60 ${
                  on ? "border-petrol/30 bg-pastel-salvia" : "border-line bg-white"
                }`}
              >
                <span
                  aria-hidden
                  className={`mt-0.5 flex h-6 w-10 shrink-0 items-center rounded-full px-0.5 transition ${
                    on ? "justify-end bg-petrol" : "justify-start bg-ink/20"
                  }`}
                >
                  <span className="h-5 w-5 rounded-full bg-white" />
                </span>
                <span className="min-w-0">
                  <span className="block text-sm font-extrabold text-ink">{COPY[field]}</span>
                  <span className={`block text-sm font-semibold ${on ? "text-ink/80" : "text-muted"}`}>
                    {on ? COPY.switches[field].on : COPY.switches[field].off}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {message && (
        <p role="status" className="mt-2 text-sm font-semibold text-petrol">
          {message}
        </p>
      )}

      <p className="mt-3 text-xs leading-relaxed text-muted">
        {COPY.updatedAt} <strong>{COPY.never}</strong>
      </p>
    </section>
  );
}
