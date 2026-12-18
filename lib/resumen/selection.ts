import type { RecentSummary } from "@/lib/controlPrep";
import type { JournalEntry } from "@/lib/db";

export const defaults = {
  recent: true,
  recentWeight: true,
  recentSymptoms: true,
  recentKicks: true,
  recentContractions: true,
  // Gestational age is the first thing a clinician asks for and is not diary content.
  pregnancy: true,
  location: false,
  weight: false,
  symptoms: false,
  kicks: false,
  contractions: false,
  notes: false,
};

export type Sections = typeof defaults;
export type DiaryNote = Pick<JournalEntry, "id" | "createdAt" | "week" | "note" | "noteEncrypted">;

// A live query can replace an entry while the report is open. Consent
// applies to the version picked, never to new text under the same id.
export function isPicked(entry: DiaryNote, picked: DiaryNote[]) {
  return picked.some((item) =>
    item.id === entry.id && item.createdAt === entry.createdAt &&
    item.note === entry.note && item.noteEncrypted === entry.noteEncrypted
  );
}

export function toggleNote(entry: DiaryNote, picked: DiaryNote[]) {
  const others = picked.filter((item) => item.id !== entry.id);
  return isPicked(entry, picked) ? others : [...others, entry];
}

export function fmtDate(ts: number): string {
  return new Date(ts).toLocaleDateString("es-PY", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
}

// RecentReport's empty message describes the entire period. A partial
// selection can only support a claim about the rows actually shown.
export function showRecent(sections: Sections, summary: RecentSummary) {
  const { recentWeight, recentSymptoms, recentKicks, recentContractions } = sections;
  if (!sections.recent) return false;
  if (summary.empty) {
    return recentWeight && recentSymptoms && recentKicks && recentContractions;
  }
  return Boolean(
    (recentWeight && summary.weight) ||
    (recentSymptoms && (summary.topSymptoms.length || summary.lowMoodDays)) ||
    (recentKicks && summary.kickSessions) ||
    (recentContractions && summary.contractions)
  );
}
