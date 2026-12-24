"use client";

import { useEffect, useState } from "react";

import { AvisosStep } from "@/components/onboarding/AvisosStep";
import { BabyStep } from "@/components/onboarding/BabyStep";
import { DepartmentStep } from "@/components/onboarding/DepartmentStep";
import { InviteStep } from "@/components/onboarding/InviteStep";
import { PerfilStep } from "@/components/onboarding/PerfilStep";
import { fetchAuthStatus } from "@/lib/auth/status";
import { db, type Profile } from "@/lib/db";
import {
  SETUP_DISMISSED_KEY,
  nextSetupCard,
  parseDismissed,
  type SetupCardId,
  type SetupFacts,
} from "@/lib/home/setupCards";
import { SETUP_CARDS_COPY as COPY } from "@/lib/i18n/es-PY/setupCards";
import { answeredProfileFields, emptyAnswers, type OnboardingAnswers } from "@/lib/onboarding/progress";
import { readPushState } from "@/lib/push/client";

// Plan 2.1 — what onboarding no longer asks, offered on Hoy one card at a
// time (lib/home/setupCards.ts decides which). Closed, a card is a title, a
// line and two buttons; "Responder" opens the same screen onboarding used,
// in place. An answer is written to the same profile field the onboarding
// step wrote; "Ahora no" is remembered on this phone only.

function readDismissed(): string[] {
  try {
    return parseDismissed(window.localStorage.getItem(SETUP_DISMISSED_KEY));
  } catch {
    return [];
  }
}

function writeDismissed(ids: string[]) {
  try {
    window.localStorage.setItem(SETUP_DISMISSED_KEY, JSON.stringify(ids));
  } catch {
    // Private mode: the card comes back next time. Nothing is lost.
  }
}

async function updateProfile(fields: Partial<Profile>): Promise<boolean> {
  try {
    const existing = (await db().profile.toArray())[0];
    if (!existing?.id) return false;
    await db().profile.update(existing.id, fields);
    return true;
  } catch {
    return false;
  }
}

export function SetupCards({
  profile,
  visible = true,
  onAvailable,
}: {
  profile: SetupFacts["profile"];
  /** Hoy shows one optional card at a time (lib/home/optionalCard.ts). */
  visible?: boolean;
  /** Whether a question is left, once this phone has been read. */
  onAvailable?: (has: boolean) => void;
}) {
  const [dismissed, setDismissed] = useState<string[] | null>(null);
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [avisosOffered, setAvisosOffered] = useState<boolean | null>(null);
  const [open, setOpen] = useState(false);
  const [answers, setAnswers] = useState<OnboardingAnswers>(emptyAnswers);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setDismissed(readDismissed());
  }, []);

  // The first three cards are decided from this phone alone. Only once none
  // of them is left does Hoy ask the server whether she is signed in (the
  // invitation) and whether push is set up (the avisos): every Hoy open would
  // otherwise add an /api/v1/auth-status request to the entry gate's own.
  const localCard =
    dismissed === null ? undefined : nextSetupCard({ profile, signedIn: false, avisosOffered: false, dismissed });
  const needsRemote = localCard === null;
  useEffect(() => {
    if (!needsRemote) return;
    let cancelled = false;
    void fetchAuthStatus()
      .then((status) => !cancelled && setSignedIn(status.signedIn))
      .catch(() => !cancelled && setSignedIn(false));
    void readPushState()
      .then((state) => !cancelled && setAvisosOffered(state.status === "off"))
      .catch(() => !cancelled && setAvisosOffered(false));
    return () => {
      cancelled = true;
    };
  }, [needsRemote]);

  // Wait for the reads it needs, so a card does not flash in and back out.
  const card =
    localCard === undefined
      ? undefined
      : localCard ??
        (signedIn === null || avisosOffered === null
          ? undefined
          : nextSetupCard({ profile, signedIn, avisosOffered, dismissed: dismissed! }));
  const has = card === undefined ? null : card !== null;
  useEffect(() => {
    if (has !== null) onAvailable?.(has);
  }, [has, onAvailable]);
  // An open card stays open even if Hoy would now pick another one.
  if (!card || (!visible && !open)) return null;

  function dismiss(id: SetupCardId) {
    const next = [...readDismissed().filter((d) => d !== id), id];
    writeDismissed(next);
    setDismissed(next);
    setOpen(false);
    setError("");
    setAnswers(emptyAnswers());
  }

  async function save(fields: Partial<Profile>, id: SetupCardId) {
    setSaving(true);
    setError("");
    const ok = await updateProfile(fields);
    setSaving(false);
    if (!ok) {
      setError("No pudimos guardarlo en este teléfono. Probá de nuevo.");
      return;
    }
    // The profile updates live and the card goes by itself; an empty answer
    // (all three perfil questions skipped) counts as "Ahora no".
    if (Object.values(fields).every((value) => value === undefined)) dismiss(id);
    else setOpen(false);
  }

  const update = (patch: Partial<OnboardingAnswers>) => setAnswers((current) => ({ ...current, ...patch }));
  const close = () => {
    setOpen(false);
    setError("");
  };
  const copy = COPY.cards[card];

  return (
    <section aria-label={COPY.region} data-setup-card={card}>
      {!open ? (
        // One row, as tall as "Para hacer": Hoy has a fixed height budget.
        <div className="flex items-center gap-2 rounded-card border border-line bg-white p-3">
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-extrabold leading-snug text-ink">{copy.title}</h3>
            <p className="sr-only">{copy.text}</p>
          </div>
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="min-h-[44px] shrink-0 rounded-tile bg-petrol px-4 text-sm font-extrabold text-white"
          >
            {COPY.answer}
          </button>
          <button
            type="button"
            onClick={() => dismiss(card)}
            aria-label={COPY.later}
            title={COPY.later}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-lg text-ink/60"
          >
            <span aria-hidden>×</span>
          </button>
        </div>
      ) : (
        <>
          {card === "perfil" && (
            <PerfilStep
              answers={answers}
              onChange={update}
              onContinue={() => void save(answeredProfileFields(answers), "perfil")}
              onBack={close}
            />
          )}
          {card === "department" && (
            <DepartmentStep
              answers={answers}
              saving={saving}
              error={error}
              onChange={update}
              onContinue={() =>
                void save({ department: answers.department, city: answers.city.trim() || undefined }, "department")
              }
              onBack={close}
            />
          )}
          {card === "bebe" && (
            <BabyStep
              answers={answers}
              saving={saving}
              isLast={false}
              onChange={update}
              onContinue={() => {
                const name = answers.babyName.trim();
                if (!name) {
                  dismiss("bebe");
                  return;
                }
                void save({ babies: [{ name }] }, "bebe");
              }}
              onBack={close}
            />
          )}
          {card === "invitar" && <InviteStep onFinish={() => dismiss("invitar")} onBack={close} />}
          {card === "avisos" && <AvisosStep onFinish={() => dismiss("avisos")} onBack={close} />}
          {error && card !== "department" && <p className="mt-2 px-1 text-sm text-terracotta">{error}</p>}
        </>
      )}
    </section>
  );
}
