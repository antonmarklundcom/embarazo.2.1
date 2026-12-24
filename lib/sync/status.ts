import type { RejectedRecords, SyncOutcome } from "./client";
import { SYNC_REJECTED_COPY } from "@/lib/i18n/es-PY/sync";

/**
 * 0.9 (A15): the one line about records the account copy is missing, or
 * nothing. Shown alongside whatever `syncStatusView` says; the card's existing
 * "Volver a intentar" is the retry.
 */
export function rejectedLine(rejected: RejectedRecords | undefined): string | undefined {
  if (!rejected || rejected.count <= 0) return undefined;
  const line = SYNC_REJECTED_COPY.rejected(rejected.count);
  return rejected.byKind.clock ? `${line} ${SYNC_REJECTED_COPY.clock}` : line;
}

export function syncStatusView(input: {
  running: boolean; offline?: boolean; pending: number | undefined; lastError?: string; lastSyncAt?: number;
  rejected?: RejectedRecords;
}): { title: string; description: string; retry: boolean; rejected?: string } {
  const view = baseStatusView(input);
  const rejected = input.running ? undefined : rejectedLine(input.rejected);
  return rejected ? { ...view, rejected, retry: true } : view;
}

function baseStatusView(input: {
  running: boolean; offline?: boolean; pending: number | undefined; lastError?: string; lastSyncAt?: number;
}): { title: string; description: string; retry: boolean } {
  if (input.running) return { title: "Sincronizando tus registros…", description: "Estamos comprobando la copia en tu cuenta.", retry: false };
  if (input.lastError) return {
    title: "No pudimos actualizar la copia en tu cuenta",
    description: "Los registros de este teléfono siguen guardados acá. La copia de tu cuenta puede estar incompleta.",
    retry: true,
  };
  if (input.offline) return { title: "Sin conexión con tu cuenta", description: "Los registros disponibles siguen en este teléfono. No comprobamos cambios de otros aparatos.", retry: true };
  if (input.pending === undefined) return { title: "Comprobando la copia…", description: "Estamos leyendo los registros de este teléfono.", retry: false };
  if (input.pending > 0) return {
    title: "Guardado en este teléfono; falta subir",
    description: "Hay registros pendientes. Se intentará cuando puedas conectar con tu cuenta.",
    retry: true,
  };
  if (!input.lastSyncAt) return {
    title: "Todavía no confirmamos la copia en tu cuenta",
    description: "Los registros disponibles están guardados en este teléfono.",
    retry: true,
  };
  return { title: "Última sincronización completada", description: "No hay registros locales pendientes de subir.", retry: false };
}

/**
 * A non-throwing sync outcome must never imply a complete cross-device export.
 *
 * `partial` (0.9) is not complete, but it is not "local-only" either: the pull
 * finished, so this phone holds every other device's records, and the refused
 * ones are here too. Making a backup never refuses her own data, so a caller
 * treats `partial` as "export, and say the account copy is missing some".
 */
export function exportCompleteness(outcome: SyncOutcome): "complete" | "partial" | "local-only" | "refused" {
  if (outcome === "ok") return "complete";
  if (outcome === "partial") return "partial";
  if (outcome === "account-mismatch") return "refused";
  return "local-only";
}
