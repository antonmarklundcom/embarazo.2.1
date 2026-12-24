// Screen text for the account-copy card in Ajustes (components/SyncStatusCard.tsx,
// lib/sync/status.ts) when a sync finished but the server would not take some
// records (wave 0 item 0.9). docs/CONTENT-COUNTRY-RULE.md §3.

export const SYNC_REJECTED_COPY = {
  /** N records stayed on this phone and are not in the account copy. */
  rejected: (count: number): string =>
    count === 1
      ? "Hay 1 registro que no pudimos guardar en tu cuenta."
      : `Hay ${count} registros que no pudimos guardar en tu cuenta.`,
  /** Added when at least one was refused because the phone's clock is ahead. */
  clock: "Revisá la fecha y hora del teléfono.",
} as const;
