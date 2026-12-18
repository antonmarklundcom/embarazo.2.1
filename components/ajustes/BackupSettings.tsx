import { useEffect, useRef, useState } from "react";

import { clearOnboardingDraft } from "@/lib/onboarding/draftStorage";
import { db } from "@/lib/db";
import { waitForBackupSync } from "@/lib/sync/export";
import { exportCompleteness } from "@/lib/sync/status";
import { APP_NAME } from "@/lib/brand";
import {
  BackupError, RESTORE_TABLES, exportBackup, backupFileName, importBackup,
  type RestoreStep, type RestoreSummary, type RestoreTable,
} from "@/lib/backup";
import { syncNow } from "@/lib/sync/client";
import { requestPersistentStorage } from "@/lib/storagePersist";

const labels: Record<RestoreTable, string> = {
  profile: "Perfiles",
  pregnancy: "Embarazos",
  journalEntries: "Entradas del diario",
  kickSessions: "Conteos de pataditas",
  contractionEntries: "Contracciones",
  weightEntries: "Registros de peso",
  checklistState: "Tareas de tus listas",
  photoEntries: "Fotos de la panza",
  cycles: "Ciclos",
  cycleSettings: "Ajustes del ciclo",
  carnePhotos: "Fotos del carné",
  clinical: "Fichas clínicas",
  sleepEntries: "Registros de sueño",
  favoriteNames: "Nombres favoritos",
  conflicts: "Versiones de notas pendientes",
};

export function BackupSettings() {
  // Backup / restore (Phase 0 hardening — data never leaves the device).
  const fileInputRef = useRef<HTMLInputElement>(null);
  const active = useRef(true);
  const answer = useRef<((ok: boolean) => void) | null>(null);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      answer.current?.(false);
      answer.current = null;
    };
  }, []);
  const [backupMsg, setBackupMsg] = useState("");
  const [backupErr, setBackupErr] = useState("");
  const [exporting, setExporting] = useState(false);
  const [localOnlyOffer, setLocalOnlyOffer] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [review, setReview] = useState<{ summary: RestoreSummary; step: RestoreStep } | null>(null);

  // Persistent storage (Phase 0 hardening): ask the browser not to silently
  // evict IndexedDB under storage pressure, and show the resulting status.
  const [persisted, setPersisted] = useState<boolean | null>(null);

  useEffect(() => {
    void requestPersistentStorage().then(setPersisted);
  }, []);

  async function handleExport(localOnly = false) {
    setBackupErr("");
    setBackupMsg("");
    setExporting(true);
    try {
      const owner = (await db().syncState.get("default"))?.accountId;
      const linked = Boolean(owner);
      if (linked && !localOnly) {
        const summary = await waitForBackupSync(() => syncNow({ waitForRunning: true }));
        const completeness = exportCompleteness(summary.outcome);
        if (completeness === "refused") {
          setLocalOnlyOffer(false);
          setBackupErr("No descargamos datos: entrá con la cuenta de estos registros.");
          return;
        }
        if (completeness === "local-only") {
          setLocalOnlyOffer(true);
          setBackupErr("No pudimos confirmar los registros de otros aparatos. Podés descargar solo lo disponible en este teléfono.");
          return;
        }
      }
      const blob = await exportBackup();
      if (!active.current || (await db().syncState.get("default"))?.accountId !== owner) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = backupFileName();
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setLocalOnlyOffer(false);
      setBackupMsg(localOnly
        ? "Copia local descargada. Puede faltar lo cargado desde otros aparatos."
        : "Copia descargada. Contiene los registros y fotos disponibles en este teléfono.");
    } catch (error) {
      setBackupErr(error instanceof BackupError
        ? "No pudimos generar una copia que se pueda restaurar. Revisá tus registros y el PIN."
        : "No pudimos generar la copia. Probá de nuevo.");
    } finally { setExporting(false); }
  }

  function ask(summary: RestoreSummary, step: RestoreStep) {
    return new Promise<boolean>((resolve) => {
      if (!active.current) return resolve(false);
      answer.current = resolve;
      setReview({ summary, step });
    });
  }

  function respond(ok: boolean) {
    answer.current?.(ok);
    answer.current = null;
    setReview(null);
  }

  async function handlePickRestoreFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || restoring || exporting) return;
    setRestoring(true);
    setBackupErr("");
    setBackupMsg("");
    try {
      if (!await importBackup(file, ask)) {
        setRestoring(false);
        return;
      }
      // Same reasoning as handleWipe: the restored file is the truth about this
      // device now, and a leftover onboarding draft is not part of it.
      clearOnboardingDraft();
      // Force a full reload so every screen re-reads the restored data.
      window.location.href = "/";
    } catch (error) {
      setBackupErr(
        error instanceof BackupError
          ? error.message
          : `No pudimos restaurar ese archivo. Verificá que sea una copia de seguridad de ${APP_NAME}.`,
      );
      setRestoring(false);
    }
  }

  return (
    <section className="rounded-card bg-white p-4 shadow-soft">
      <h2 className="text-base font-extrabold text-ink">Copia de seguridad</h2>
      <p className="mt-1 text-sm text-muted">
        Sin cuenta, tus datos viven solo en este teléfono: si lo perdés, lo
        cambiás o borrás los datos del navegador, se pierden para siempre a
        menos que tengas una copia. Descargá un archivo con todos tus datos y
        guardalo en un lugar privado. Si tenés cuenta, primero comprobamos la
        sincronización de tus registros. Las fotos del archivo son las que están
        disponibles en este teléfono; no se descargan automáticamente todas las
        fotos de otros aparatos. El archivo contiene información personal sin
        cifrar, excepto las notas que ya protegiste con PIN.
      </p>
      {persisted === false && (
        <p className="mt-2 text-sm text-terracotta">
          Tu navegador no garantizó guardado persistente para esta app. Hacer
          copias de seguridad periódicas es especialmente importante.
        </p>
      )}
      <button
        type="button"
        onClick={() => void handleExport()}
        disabled={exporting || restoring}
        className="mt-3 min-h-[44px] w-full rounded-tile bg-petrol px-4 py-2.5 text-sm font-medium text-white transition active:scale-[0.98]"
      >
        {exporting ? "Preparando copia…" : "Descargar mis datos"}
      </button>
      {localOnlyOffer && <button type="button" disabled={exporting || restoring} onClick={() => void handleExport(true)} className="mt-2 min-h-11 w-full rounded-tile border border-line px-4 py-2 text-sm font-bold text-petrol">Descargar solo la copia de este teléfono</button>}

      <input
        ref={fileInputRef}
        type="file"
        accept="application/json"
        onChange={handlePickRestoreFile}
        disabled={restoring || exporting}
        className="hidden"
      />
      <button
        type="button"
        onClick={() => fileInputRef.current?.click()}
        disabled={restoring || exporting}
        className="mt-2 min-h-[44px] w-full rounded-tile bg-cream px-4 py-2.5 text-sm font-medium text-petrol"
      >
        {restoring && !review ? "Procesando copia…" : "Restaurar desde un archivo"}
      </button>

      {review && (
        <div
          key={review.step}
          role="group"
          aria-label="Confirmar restauración"
          className="mt-3 space-y-3 rounded-tile border border-terracotta/30 bg-terracotta/5 p-3"
        >
          {review.step === "replace" ? (
            <>
              <p role="status" className="text-sm text-ink">
                La copia va a reemplazar todos los registros de este teléfono.
                Esta acción no se puede deshacer. Revisá las cantidades antes de confirmar.
              </p>
              <table className="w-full text-right text-sm tabular-nums text-ink">
                <thead>
                  <tr>
                    <th scope="col" className="text-left">Registros</th>
                    <th scope="col" className="px-2">Archivo</th>
                    <th scope="col">Este teléfono</th>
                  </tr>
                </thead>
                <tbody>
                  {RESTORE_TABLES.map((name) => (
                    <tr key={name} className="border-t border-line">
                      <th scope="row" className="py-1 text-left font-normal">{labels[name]}</th>
                      <td className="px-2">{review.summary.file[name]}</td>
                      <td>{review.summary.phone[name]}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          ) : (
            <p role="alert" className="text-sm text-ink">
              Esta copia antigua no incluye las versiones de tus notas que guardamos
              cuando hubo cambios en otro dispositivo. Tenés {review.summary.phone.conflicts} pendientes
              en este teléfono. Si seguís, vas a perder esas versiones. ¿Querés continuar?
            </p>
          )}
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => respond(true)}
              className="min-h-[44px] flex-1 rounded-tile bg-terracotta px-4 py-2.5 text-sm font-medium text-white disabled:opacity-60"
            >
              {review.step === "replace" ? "Sí, restaurar" : "Sí, perder esas versiones y restaurar"}
            </button>
            <button
              type="button"
              onClick={() => respond(false)}
              className="min-h-[44px] flex-1 rounded-tile bg-white px-4 py-2.5 text-sm font-medium text-petrol shadow-soft"
            >
              Cancelar
            </button>
          </div>
        </div>
      )}

      {backupMsg && <p role="status" aria-live="polite" className="mt-2 text-sm text-sage">{backupMsg}</p>}
      {backupErr && <p role="alert" className="mt-2 text-sm text-terracotta">{backupErr}</p>}
    </section>
  );
}
