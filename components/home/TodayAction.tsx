"use client";

import Link from "next/link";
import { useEffect } from "react";
import { useLiveQuery } from "dexie-react-hooks";

import { NextAppointmentCard, type AppointmentGuest } from "@/components/NextAppointmentCard";
import { db } from "@/lib/db";
import { chooseTodayAction } from "@/lib/home/todayAction";
import { TODAY_COPY as COPY } from "@/lib/i18n/es-PY/today";

// Plan 2.11 — the one thing at the top of Hoy, between the week strip and the
// ring. The choice is `chooseTodayAction` (lib/home/todayAction.ts), made here
// on the phone from rows already on it. Renders nothing when the rule picks
// nothing. When it picks the control, Hoy does not show that card again lower
// down (app/(app)/page.tsx asks the same rule through `controlLeads`).

export function TodayAction({
  week,
  selfCentered,
  appointmentAt,
  guests,
  companionAppointmentAt,
  photoVisible = true,
  onPhotoAvailable,
}: {
  week: number;
  selfCentered: boolean;
  appointmentAt?: number;
  guests: AppointmentGuest[];
  companionAppointmentAt: number | null;
  /**
   * The photo is one of Hoy's optional cards (lib/home/optionalCard.ts): it
   * shows only when nothing above it does. A near control always shows.
   */
  photoVisible?: boolean;
  onPhotoAvailable?: (has: boolean) => void;
}) {
  const photoWeeks = useLiveQuery(
    async () => (await db().photoEntries.toArray()).map((photo) => photo.week),
    [],
  );
  const action = chooseTodayAction({
    now: Date.now(),
    appointmentAt,
    week,
    selfCentered,
    // Until the photos are read, decide on the control alone.
    photoWeeks: photoWeeks ?? [],
  });
  const photo = photoWeeks === undefined ? null : action?.kind === "photo";
  useEffect(() => {
    if (photo !== null) onPhotoAvailable?.(photo);
  }, [photo, onPhotoAvailable]);
  if (!action || (action.kind === "photo" && !photoVisible)) return null;

  return (
    <section aria-label={COPY.region} className="relative mx-auto mt-3 max-w-md overflow-hidden rounded-card bg-white text-ink shadow-soft">
      {action.kind === "control" ? (
        <NextAppointmentCard
          appointmentAt={appointmentAt}
          guests={guests}
          companionAppointmentAt={companionAppointmentAt}
        />
      ) : (
        <div className="flex items-center justify-between gap-3 p-4">
          <p className="text-base font-extrabold leading-tight">{COPY.photoTitle(action.week)}</p>
          <Link
            href="/herramientas/fotos"
            className="flex min-h-[44px] shrink-0 items-center rounded-full bg-pastel-salvia px-4 text-sm font-extrabold text-petrol"
          >
            {COPY.photoLink}
          </Link>
        </div>
      )}
    </section>
  );
}
