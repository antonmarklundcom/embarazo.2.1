import React, { useEffect, useState } from "react";
import { decryptNote, isUnlocked } from "@/lib/crypto";
import { isPicked, type DiaryNote } from "@/lib/resumen/selection";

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
          <li key={entry.id} className="text-sm">
            <span className="text-xs text-muted">
              {new Date(entry.createdAt).toLocaleDateString("es-PY")} · Semana {entry.week}
            </span>
            <p className="whitespace-pre-wrap break-words text-ink">
              {entry.noteEncrypted
                ? <EncryptedText ciphertext={entry.note} />
                : entry.note}
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}

function EncryptedText({ ciphertext }: { ciphertext: DiaryNote["note"] }) {
  const [result, setResult] = useState<{ source: string; text: string }>();
  useEffect(() => {
    if (!ciphertext || !isUnlocked()) return;
    let active = true;
    decryptNote(ciphertext).then(
      (text) => { if (active) setResult({ source: ciphertext, text }); },
      () => { if (active) setResult({ source: ciphertext, text: "No se pudo abrir esta nota." }); },
    );
    return () => { active = false; };
  }, [ciphertext]);
  if (!isUnlocked()) return "Nota bloqueada.";
  return result && result.source === ciphertext ? result.text : "Abriendo nota…";
}
