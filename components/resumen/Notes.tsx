import React, { useEffect, useState } from "react";
import { decryptNote, isUnlocked } from "@/lib/crypto";
import { fmtDate, isPicked, type DiaryNote } from "@/lib/resumen/selection";

export function Notes({ enabled, entries, picked }: {
  enabled: boolean;
  entries: DiaryNote[];
  picked: DiaryNote[];
}) {
  const selected = enabled ? entries.filter((entry) => isPicked(entry, picked)) : [];
  if (!selected.length) return null;
  return (
    <section className="space-y-1">
      <h3 className="text-sm font-extrabold uppercase tracking-[1.6px] text-petrol">
        Notas
      </h3>
      <ul className="space-y-2">
        {selected.map((entry) => (
          <NoteRow key={entry.id} entry={entry} />
        ))}
      </ul>
    </section>
  );
}

function NoteRow({ entry }: { entry: DiaryNote }) {
  const ciphertext = entry.noteEncrypted ? entry.note : undefined;
  const [result, setResult] = useState<{ source: string; text: string | null }>();
  useEffect(() => {
    if (!ciphertext || !isUnlocked()) return;
    let active = true;
    decryptNote(ciphertext).then(
      (text) => { if (active) setResult({ source: ciphertext, text }); },
      () => { if (active) setResult({ source: ciphertext, text: null }); },
    );
    return () => { active = false; };
  }, [ciphertext]);
  const unlocked = !entry.noteEncrypted || isUnlocked();
  const text = !entry.noteEncrypted
    ? entry.note
    : unlocked && result && result.source === ciphertext ? result.text : undefined;
  const status = !unlocked
    ? "Nota bloqueada."
    : text === null ? "No se pudo abrir esta nota." : "Abriendo nota…";

  return (
    <li className={text == null ? "no-print text-sm" : "text-sm"}>
      <span className="text-xs text-muted">
        {fmtDate(entry.createdAt)} · Semana {entry.week}
      </span>
      <p className="whitespace-pre-wrap break-words text-ink">{text ?? status}</p>
    </li>
  );
}
