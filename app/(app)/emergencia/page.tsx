"use client";

import Link from "next/link";
import { useId, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import {
  emergencyDetails, saveEmergencyContact, usePublicPageAccess, type EmergencyEditor,
} from "@/lib/access/usePublicPageAccess";
import { emergencia } from "@/lib/i18n/es-PY/emergencia";
import { useProfile } from "@/lib/useProfile";
import { formatCompletedGestation } from "@/lib/pregnancy";
import {
  ALARM_HEADING,
  ALARM_SIGNS,
  CALL_SCRIPT_STEPS,
  EMERGENCY_INTRO,
  EMERGENCY_NUMBERS,
  GO_NOW_LINE,
} from "@/lib/emergency";
import { Bilingual } from "@/components/Bilingual";
import { useT } from "@/lib/i18n/useLocale";
import { waLink } from "@/lib/whatsapp";
import { BABY_ALARM_SIGNS } from "@/lib/baby/content";
import {
  AFTER_BIRTH_CALL_STEPS,
  MATERNAL_NEWBORN_ALARM_SOURCE,
  POSTPARTUM_ALARM_SIGNS,
  postpartumCallContext,
} from "@/lib/baby/emergency";

// Emergency mode: everything works offline and all contacts are local-only.
export default function EmergenciaPage() {
  const access = usePublicPageAccess();
  const owner = access.mode === "owner" || access.mode === "localPreview" ? access : null;
  // Only an explicit unbound preview has a null id. Public never queries details.
  const accountId = access.mode === "public" ? undefined : access.accountId;
  const result = useLiveQuery(async () => accountId === undefined ? null : emergencyDetails(accountId), [accountId]);
  const details = result?.accountId === accountId ? result : null;
  const localProfile = useProfile();
  const profile = owner && !localProfile.loading ? localProfile : null;
  const t = useT();
  const afterBirth = profile?.birthDate !== undefined;
  const bothStages = profile === null;
  const birthContext = afterBirth ? postpartumCallContext(profile.birthDate!) : null;

  return (
    <div className="space-y-5">
      <header>
        <h1 className="text-2xl font-black tracking-tight text-ink">
          {t("emergency.title")}
        </h1>
        {afterBirth ? (
          <p className="mt-1 text-sm text-muted">
            Ante una señal de alarma en vos o en tu bebé, llamá o andá al servicio de salud más cercano.
          </p>
        ) : <Bilingual as="p" className="mt-1 text-sm text-muted" text={EMERGENCY_INTRO} />}
      </header>

      {/* National numbers — big tap targets */}
      <section className="space-y-3">
        {EMERGENCY_NUMBERS.map((n) => (
          <a
            key={n.number}
            href={`tel:${n.number}`}
            className="flex items-center justify-between rounded-card bg-terracotta p-5 text-white shadow-soft transition active:scale-[0.99]"
          >
            <div>
              <p className="text-2xl font-black">{n.number}</p>
              <p className="text-sm text-white">{n.name}</p>
              <Bilingual
                as="p"
                className="text-xs text-white"
                gnClassName="mt-0.5 block italic text-white"
                text={n.detail}
              />
            </div>
            <PhoneIcon />
          </a>
        ))}
      </section>

      {access.mode === "public" ? (
        <p className="text-sm text-muted">{emergencia.privateDetails}</p>
      ) : details && (
        <>
          <ContactCard
            key={`hospital-${access.mode}-${accountId}-${details.id}`}
            row={details}
            owner={owner}
            title={t("emergency.yourHospital")}
            hint={t("emergency.yourHospitalHint")}
            nameKey="sanatorioName"
            phoneKey="sanatorioPhone"
            namePlaceholder="Ej. Hospital Regional"
          />
          <ContactCard
            key={`contact-${access.mode}-${accountId}-${details.id}`}
            row={details}
            owner={owner}
            title={t("emergency.yourContact")}
            hint={t("emergency.yourContactHint")}
            nameKey="emergencyContactName"
            phoneKey="emergencyContactPhone"
            namePlaceholder="Ej. Mi hermana Ana"
          />
        </>
      )}

      {/* What to say */}
      <section className="rounded-card bg-white p-4 shadow-soft">
        <h2 className="text-base font-extrabold text-ink">
          {t("emergency.whenYouCall")}
        </h2>
        {birthContext && (
          <div className="mt-2 space-y-2 rounded-tile bg-sage/10 p-3 text-sm text-ink">
            <p className="font-bold">Explicá a quién le pasa:</p>
            <p>Si necesitás atención para vos: &ldquo;{birthContext.mother}&rdquo;</p>
            <p>Si necesitás atención para tu bebé: &ldquo;{birthContext.baby}&rdquo;</p>
          </div>
        )}
        {!afterBirth && profile?.hasPregnancy && profile.completed && (
          <p className="mt-2 rounded-tile bg-sage/10 p-3 text-sm text-ink">
            &ldquo;Estoy embarazada de{" "}
            <strong>{formatCompletedGestation(profile.completed)}</strong>
            .&rdquo;
          </p>
        )}
        {details && <ClinicalLine clinical={details} />}
        {bothStages && <h3 className="mt-3 text-sm font-bold text-ink">{emergencia.pregnancySteps}</h3>}
        {!afterBirth && (
          <ol className="mt-2 list-decimal space-y-1 pl-5 text-sm leading-relaxed text-ink/90">
            {CALL_SCRIPT_STEPS.map((step) => (
              <li key={step.es}>
                <Bilingual text={step} />
              </li>
            ))}
          </ol>
        )}
        {bothStages && <h3 className="mt-3 text-sm font-bold text-ink">{emergencia.afterBirthSteps}</h3>}
        {(bothStages || afterBirth) && (
          <ol className="mt-2 list-decimal space-y-1 pl-5 text-sm leading-relaxed text-ink/90">
            {AFTER_BIRTH_CALL_STEPS.map((step) => <li key={step}>{step}</li>)}
          </ol>
        )}
      </section>

      {/* Alarm signs */}
      {!afterBirth && <section className="rounded-card border border-terracotta/20 bg-terracotta/5 p-4">
        <Bilingual
          as="div"
          className="text-base font-extrabold text-ink"
          gnClassName="mt-0.5 block text-sm font-bold italic text-ink/70"
          text={ALARM_HEADING}
        />
        <ul className="mt-2 space-y-2 text-sm leading-relaxed text-ink/90">
          {ALARM_SIGNS.map((s) => (
            <li key={s.id} className="flex gap-2">
              <span className="text-terracotta" aria-hidden>
                •
              </span>
              <Bilingual text={s.text} />
            </li>
          ))}
        </ul>
        <Bilingual
          as="p"
          className="mt-3 rounded-tile bg-terracotta/10 p-3 text-sm font-semibold leading-relaxed text-ink"
          text={GO_NOW_LINE}
        />
        <Link
          href="/guias/senales-de-alarma-embarazo"
          className="mt-3 inline-block text-sm font-medium text-petrol underline"
        >
          {t("emergency.readFullGuide")}
        </Link>
      </section>}
      {(bothStages || afterBirth) && (
        <>
          <BirthAlarmSection title="Señales de alarma después del parto" signs={POSTPARTUM_ALARM_SIGNS} />
          <BirthAlarmSection title="Señales de alarma en tu bebé" signs={BABY_ALARM_SIGNS} />
          <p className="text-xs leading-relaxed text-muted">
            Información general basada en las{" "}
            <a href={MATERNAL_NEWBORN_ALARM_SOURCE} className="underline" target="_blank" rel="noopener noreferrer">
              orientaciones del MSPBS para madres y recién nacidos (2025)
            </a>. Si algo te preocupa aunque no aparezca en esta lista, consultá.
          </p>
        </>
      )}

      {/* Salud mental. Línea 155 is the MSPBS national mental-health line
          (free, 24 h), the same number already curated in
          lib/seed/recomendados.json and offered by MoodCheckIn — no number
          here that the repo does not already carry. Calm on purpose: this is
          not the alarm list above, it is a door left open. */}
      <section
        aria-labelledby="salud-mental"
        className="rounded-card bg-pastel-lavanda/60 p-4"
      >
        <h2 id="salud-mental" className="text-base font-extrabold text-ink">
          Salud mental
        </h2>
        <p className="mt-1 text-sm leading-relaxed text-ink/90">
          Si sentís angustia, una tristeza que no se va o pensás en hacerte
          daño, no estás sola. Hablar con alguien ayuda.
        </p>
        <a
          href="tel:155"
          className="mt-3 flex min-h-[44px] items-center justify-between gap-3 rounded-tile bg-white px-4 py-3 text-ink shadow-soft transition active:scale-[0.99]"
        >
          <span>
            <span className="block text-base font-extrabold">Línea 155</span>
            <span className="block text-sm text-ink/80">
              Gratuita y confidencial, las 24 horas
            </span>
          </span>
          <span className="text-sm font-extrabold text-petrol">Llamar</span>
        </a>
      </section>

      {/* Violencia. Línea 137 (SOS Mujer) is the Ministerio de la Mujer's
          national line for domestic and family violence: free from any phone,
          24 h, coordinated with the Policía Nacional (mujer.gov.py/sos-mujer,
          checked 2026-10-07). Curated in lib/seed/recomendados.json like 155,
          so no number here that the repo does not already carry. Same calm
          shape as the card above: a door left open, not an alarm. */}
      <section
        aria-labelledby="violencia"
        className="rounded-card bg-pastel-lavanda/60 p-4"
      >
        <h2 id="violencia" className="text-base font-extrabold text-ink">
          Si alguien te hace daño
        </h2>
        <p className="mt-1 text-sm leading-relaxed text-ink/90">
          Si alguien te lastima, te amenaza o tenés miedo en tu casa, no estás
          sola. Podés pedir orientación y ayuda.
        </p>
        <a
          href="tel:137"
          className="mt-3 flex min-h-[44px] items-center justify-between gap-3 rounded-tile bg-white px-4 py-3 text-ink shadow-soft transition active:scale-[0.99]"
        >
          <span>
            <span className="block text-base font-extrabold">Línea 137 · SOS Mujer</span>
            <span className="block text-sm text-ink/80">
              Gratuita, las 24 horas, desde cualquier teléfono
            </span>
          </span>
          <span className="text-sm font-extrabold text-petrol">Llamar</span>
        </a>
      </section>

      <p className="text-xs leading-relaxed text-muted">
        {t("emergency.disclaimer")}
      </p>
    </div>
  );
}

function BirthAlarmSection({ title, signs }: { title: string; signs: readonly string[] }) {
  return (
    <section aria-label={title} className="rounded-card border border-terracotta/20 bg-terracotta/5 p-4">
      <h2 className="text-base font-extrabold text-ink">{title}</h2>
      <ul className="mt-2 list-disc space-y-2 pl-5 text-sm leading-relaxed text-ink/90">
        {signs.map((sign) => <li key={sign}>{sign}</li>)}
      </ul>
      <p className="mt-3 rounded-tile bg-terracotta/10 p-3 text-sm font-semibold text-ink">
        Buscá atención ahora. No esperes al próximo control ni a una respuesta por WhatsApp.
      </p>
    </section>
  );
}

type Details = NonNullable<Awaited<ReturnType<typeof emergencyDetails>>>;
type ContactField =
  | "sanatorioName"
  | "sanatorioPhone"
  | "emergencyContactName"
  | "emergencyContactPhone";

function ContactCard({
  owner,
  row,
  title,
  hint,
  nameKey,
  phoneKey,
  namePlaceholder,
}: {
  owner: EmergencyEditor | null;
  row: Details;
  title: string;
  hint: string;
  nameKey: ContactField;
  phoneKey: ContactField;
  namePlaceholder: string;
}) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const t = useT();
  const nameId = useId();
  const phoneId = useId();

  const savedName = row[nameKey] ?? "";
  const savedPhone = row[phoneKey] ?? "";

  async function save() {
    if (!owner || !row.id) return;
    const changes: Partial<Record<ContactField, string>> = {
      [nameKey]: name.trim(),
      [phoneKey]: phone.trim(),
    };
    if (await saveEmergencyContact(owner, row.id, changes)) setEditing(false);
  }

  if ((!editing || !owner) && savedPhone) {
    const digits = savedPhone.replace(/[^\d+]/g, "");
    return (
      <section className="rounded-card bg-white p-4 shadow-soft">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h2 className="text-base font-extrabold text-ink">{title}</h2>
            <p className="mt-0.5 text-sm text-muted">
              {savedName || t("emergency.noName")} · {savedPhone}
            </p>
          </div>
          {owner && <button
            type="button"
            onClick={() => {
              setName(savedName);
              setPhone(savedPhone);
              setEditing(true);
            }}
            className="text-xs text-petrol underline"
          >
            {t("action.edit")}
          </button>}
        </div>
        <div className="mt-3 flex gap-2">
          <a
            href={`tel:${digits}`}
            className="flex-1 rounded-tile bg-petrol py-2.5 text-center text-sm font-medium text-white transition active:scale-[0.98]"
          >
            {t("emergency.callNow")}
          </a>
          <a
            href={waLink(savedPhone, "Necesito ayuda, es una emergencia.")}
            className="flex-1 rounded-tile bg-whatsapp py-2.5 text-center text-sm font-medium text-white transition active:scale-[0.98]"
          >
            {t("emergency.whatsapp")}
          </a>
        </div>
      </section>
    );
  }

  if (!owner) return null;
  return (
    <section className="rounded-card bg-white p-4 shadow-soft">
      <h2 className="text-base font-extrabold text-ink">{title}</h2>
      <p className="mt-0.5 text-sm text-muted">{hint}</p>
      <div className="mt-3 space-y-2">
        <label htmlFor={nameId} className="block text-sm font-bold text-ink">
          Nombre
        </label>
        <input
          id={nameId}
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={namePlaceholder}
          className="w-full rounded-tile border border-black/10 bg-cream/50 px-3 py-2.5 text-sm text-ink placeholder:text-muted focus:border-petrol focus:outline-none"
        />
        <label htmlFor={phoneId} className="block text-sm font-bold text-ink">
          Teléfono
        </label>
        <input
          id={phoneId}
          type="tel"
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
          placeholder="Ej. +595 981 000 000"
          className="w-full rounded-tile border border-black/10 bg-cream/50 px-3 py-2.5 text-sm text-ink placeholder:text-muted focus:border-petrol focus:outline-none"
        />
        <div className="flex gap-2">
          <button
            type="button"
            onClick={save}
            disabled={!phone.trim() || !row?.id}
            className="flex-1 rounded-tile bg-petrol py-2.5 text-sm font-medium text-white transition active:scale-[0.98] disabled:opacity-40"
          >
            {t("action.save")}
          </button>
          {editing && (
            <button
              type="button"
              onClick={() => setEditing(false)}
              className="rounded-tile px-4 py-2.5 text-sm text-muted"
            >
              {t("action.cancel")}
            </button>
          )}
        </div>
        <p className="text-xs text-muted">
          Se guarda en tu teléfono y, si tenés cuenta, también en tu copia,
          como el resto de tus datos.
        </p>
      </div>
    </section>
  );
}

// Blood type / allergies saved in the carné perinatal tool, if any.
function ClinicalLine({ clinical }: { clinical: Details }) {
  if (!clinical?.bloodType && !clinical?.allergies) return null;
  return (
    <p className="mt-2 rounded-tile bg-sage/10 p-3 text-sm text-ink">
      {clinical.bloodType && (
        <>
          Grupo sanguíneo: <strong>{clinical.bloodType}</strong>
        </>
      )}
      {clinical.bloodType && clinical.allergies && " · "}
      {clinical.allergies && (
        <>
          Alergias: <strong>{clinical.allergies}</strong>
        </>
      )}
    </p>
  );
}

function PhoneIcon() {
  return (
    <svg width="28" height="28" viewBox="0 0 24 24" fill="none" aria-hidden>
      <path
        d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A15 15 0 0 1 3 6a2 2 0 0 1 2-2z"
        stroke="white"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
    </svg>
  );
}
