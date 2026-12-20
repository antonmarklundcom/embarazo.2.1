"use client";

import { useLiveQuery } from "dexie-react-hooks";

import { canRestoreConflict, discardConflict, restoreConflict, unresolvedConflicts } from "@/lib/sync/client";
import { isBirthStory } from "@/lib/journal/birthStory";

// BUILD-PLAN A3. "Journal-note conflicts are kept as a `conflicts` row and
// surfaced, never silently dropped" — this is the surfacing half. Without a
// screen, the row is just a quieter way of losing the note.
//
// It renders nothing at all when there is nothing to say, which is the normal
// case: a user with one device never sees this.

function formatDate(ms: number): string {
  return new Date(ms).toLocaleString("es-PY", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function SyncConflicts({ birthStory = false }: { birthStory?: boolean } = {}) {
  // Plan 4.3: a kept copy of her birth story shows on its own page only,
  // never under the diary or the symptom log. PR 184: `unresolvedConflicts`
  // also hides a kept copy that a later deletion has superseded.
  const conflicts = useLiveQuery(
    async () => (await unresolvedConflicts())
      .filter((conflict) => isBirthStory(conflict.localPayload) === birthStory),
    [birthStory],
  );

  if (!conflicts || conflicts.length === 0) return null;

  return (
    <section className="rounded-card border border-terracotta/30 bg-white p-4 shadow-soft">
      <h2 className="text-sm font-extrabold text-ink">
        Una nota tuya cambió en otro teléfono
      </h2>
      {conflicts.some(canRestoreConflict) && (
        <p className="mt-1 text-xs text-muted">
          Guardamos lo que habías escrito acá para que elijas.
        </p>
      )}

      <ul className="mt-3 space-y-3">
        {conflicts.map((conflict) => {
          const available = canRestoreConflict(conflict);
          return (
            <li
              key={conflict.id}
              className="rounded-tile border border-black/10 bg-cream p-3"
            >
              {available && "remoteDeleted" in conflict && conflict.remoteDeleted === true && (
                <p className="mb-2 text-xs text-muted">
                  En el otro teléfono esta nota se borró. Si recuperás la tuya, vuelve a aparecer en todos tus teléfonos.
                </p>
              )}
              <p className="text-xs text-muted">
                Tu versión del {formatDate(conflict.localUpdatedAt)}
              </p>
              <p className="mt-1 whitespace-pre-wrap text-sm text-ink">
                {!available
                  ? "Esta copia anterior no guardó el texto. No se puede recuperar desde acá."
                  : conflict.localPayload.noteEncrypted
                    ? "Nota protegida. Para leerla vas a necesitar el PIN con el que la guardaste."
                    : conflict.localPayload.note}
              </p>
              <div className="mt-3 flex items-start gap-2">
                {available && (
                  <button
                    type="button"
                    onClick={() => void restoreConflict(conflict.id!)}
                    className="min-h-[44px] flex-1 rounded-tile bg-petrol px-3 text-sm font-extrabold text-white"
                  >
                    Recuperar la mía
                  </button>
                )}
                <div className="flex-1 text-center">
                  <button
                    type="button"
                    onClick={() => void discardConflict(conflict.id!)}
                    className="min-h-[44px] w-full rounded-tile border border-black/10 px-3 text-sm font-extrabold text-ink"
                  >
                    {available ? "Quedarme con la otra versión" : "Cerrar aviso"}
                  </button>
                  {available && <p className="mt-1 text-xs text-muted">Tu versión se descarta.</p>}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
