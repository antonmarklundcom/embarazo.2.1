// Plan 2.5 — "Tu semana en resumen": the week that just ended, read back to
// her from her own records on this phone. Pure, so what the card can and
// cannot say is decided here and tested (lib/home/weekSummary.test.ts).
//
// Nothing is sent and nothing is counted: the inputs are rows already on the
// device, the output is shown once and thrown away. Only things she DID are
// returned. A kind of record she did not use is absent (never "0 días"), and
// when she recorded nothing the whole summary is null, so the card does not
// appear at all — no "you did nothing this week".

export interface SummaryRows {
  kickSessions: readonly { startedAt: number; count: number; deletedAt?: number | null }[];
  journalEntries: readonly { createdAt: number; mood?: string; deletedAt?: number | null }[];
  photoEntries: readonly { createdAt: number }[];
}

export interface WeekSummary {
  /** The completed week being summed up (the friendly week minus one). */
  week: number;
  /** Kicks counted across the sessions started that week. */
  kicks?: number;
  /** Distinct local days with a mood on them. */
  moodDays?: number;
  photos?: number;
  /** Her next control, only when one is saved and still ahead. */
  nextControl?: number;
}

/** Local-calendar bounds [start, end) of the friendly week `week - 1`. */
export function lastWeekBounds(lmpDate: number, week: number): { start: number; end: number } {
  const lmp = new Date(lmpDate);
  const day = (offset: number) =>
    new Date(lmp.getFullYear(), lmp.getMonth(), lmp.getDate() + offset).getTime();
  return { start: day((week - 2) * 7), end: day((week - 1) * 7) };
}

function localDayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

export function weekSummary(
  rows: SummaryRows,
  {
    week,
    lmpDate,
    nextAppointment,
    now = Date.now(),
  }: { week: number; lmpDate: number; nextAppointment?: number; now?: number },
): WeekSummary | null {
  if (week < 2) return null;
  const { start, end } = lastWeekBounds(lmpDate, week);
  const inWeek = (ms: number) => ms >= start && ms < end;

  const kicks = rows.kickSessions
    .filter((s) => !s.deletedAt && inWeek(s.startedAt))
    .reduce((sum, s) => sum + Math.max(0, s.count), 0);
  const moodDays = new Set(
    rows.journalEntries
      .filter((e) => !e.deletedAt && e.mood && inWeek(e.createdAt))
      .map((e) => localDayKey(e.createdAt)),
  ).size;
  const photos = rows.photoEntries.filter((p) => inWeek(p.createdAt)).length;

  // The control date is a plan, not something she did last week: it rides
  // along with a summary, it never makes one on its own.
  if (kicks === 0 && moodDays === 0 && photos === 0) return null;

  const summary: WeekSummary = { week: week - 1 };
  if (kicks > 0) summary.kicks = kicks;
  if (moodDays > 0) summary.moodDays = moodDays;
  if (photos > 0) summary.photos = photos;
  if (nextAppointment !== undefined && nextAppointment > now) summary.nextControl = nextAppointment;
  return summary;
}
