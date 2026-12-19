import { APP_NAME } from "@/lib/brand";
import { companionReminderSentence, ownReminderSentence } from "@/lib/appointments";
import { babyAgeSentence } from "@/lib/baby/push";
import { homeSectionHref } from "@/lib/home/openSections";
import { cheerSentence, weeklyTipSentence } from "./sentences";
import type { PushCategory } from "./categories";

export interface LocalNotificationState {
  nextAppointment: number | null;
  companionReminder: boolean;
  week: number | null;
  birthDate: number | null;
  /**
   * Piece 0.13 — tracking is paused on this phone's profile (possibly synced
   * from her other phone before this one re-published its schedule). A poke
   * that still lands says nothing about the pregnancy.
   */
  paused?: boolean;
}

const GENERIC = { title: APP_NAME, body: "Tocá para abrir la app." } as const;

/** Compose only categories explicitly allowed on this device. No push payload. */
export async function composeAllowedNotification(
  local: LocalNotificationState,
  categories: readonly PushCategory[],
  now: number,
  readCompanion: () => Promise<number | null>,
  readCheer: () => Promise<string | null>,
): Promise<{ title: string; body: string; url?: string }> {
  if (local.paused) return { ...GENERIC };
  if (categories.includes("recordatorios")) {
    const own = ownReminderSentence(local.nextAppointment, now);
    if (own) return { ...own, url: "/herramientas/resumen" };
    if (local.companionReminder) {
      const companion = companionReminderSentence(await readCompanion(), now);
      if (companion) return companion;
    }
  }
  if (categories.includes("mimos")) {
    const cheer = await readCheer();
    // The cheer and who sent it are shown on Hoy, inside the "Acompañada" row.
    if (cheer) return { ...cheerSentence(cheer), url: homeSectionHref("acompanada") };
  }
  if (categories.includes("consejos")) {
    if (local.birthDate !== null) return { ...babyAgeSentence(local.birthDate, now), url: "/" };
    const weekly = weeklyTipSentence(local.week);
    // The same line WeeklyLineCard shows, inside Hoy's "Tu semana" row.
    if (weekly) return { ...weekly, url: homeSectionHref("tu-semana") };
  }
  // userVisibleOnly requires a visible notice even when a delayed poke is
  // delivered after opt-out. Never infer another category or expose its data.
  return { ...GENERIC };
}
