"use client";

import { useEffect, useState } from "react";
import { decryptNote, isUnlocked } from "@/lib/crypto";
import type { JournalEntry } from "@/lib/db";

export function useJournalNote(entry: JournalEntry) {
  const [text, setText] = useState<string | null>(null);

  // Both pages rerender when the PIN prompt closes, even if the row is unchanged.
  const unlocked = isUnlocked();
  useEffect(() => {
    let active = true;
    async function load() {
      if (!entry.note || !entry.noteEncrypted) {
        setText(entry.note);
        return;
      }
      if (!unlocked) {
        setText(null);
        return;
      }
      try {
        const plain = await decryptNote(entry.note);
        if (active) setText(plain);
      } catch {
        if (active) setText(null);
      }
    }
    void load();
    return () => {
      active = false;
    };
  }, [entry.note, entry.noteEncrypted, unlocked]);

  return text;
}
