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
