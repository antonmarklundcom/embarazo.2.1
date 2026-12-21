// Screen text added in wave 0 item 0.6 for "Copia de tus fotos" in Ajustes
// (components/PhotoBackupSettings.tsx). The card's older text stays where it
// is; only the new lines live here. docs/CONTENT-COUNTRY-RULE.md §3.

const fotos = (n: number) => (n === 1 ? "1 foto" : `${n} fotos`);

export const PHOTO_BACKUP_COPY = {
  /** A24: how many photos came back. */
  restored: (n: number) => `Recuperamos ${fotos(n)}.`,
  /** A24: not downloaded because there was no need (already here, deleted, or being deleted). */
  skipped: (n: number) =>
    n === 1
      ? "1 no hacía falta bajarla: ya estaba en este teléfono o la borraste."
      : `${n} no hacía falta bajarlas: ya estaban en este teléfono o las borraste.`,
  /** A24: a download that failed; it is tried again later. */
  failed: (n: number) =>
    n === 1
      ? "1 no se pudo bajar; la intentamos de nuevo la próxima vez."
      : `${n} no se pudieron bajar; las intentamos de nuevo la próxima vez.`,
  /** 0.6: backup is on in her account (another phone), but this phone does not upload. */
  notOnThisPhone:
    "La copia está activada en tu cuenta, pero este teléfono todavía no sube sus fotos. Si querés que también las guarde, activala acá.",
  /** 0.6: it was switched off on another phone, so this phone stopped uploading. */
  stoppedElsewhere:
    "La copia se apagó desde otro teléfono, así que este ya no sube fotos. Las fotos de este teléfono siguen acá.",
  /** 0.6: her switch-off here ended an older setting; another phone had switched it on again since. */
  offSuperseded:
    "La apagaste en este teléfono, pero desde otro teléfono la volvieron a activar después, así que en tu cuenta sigue activada. Para apagarla para todos, activala acá y volvé a apagarla.",
  /** 0.6: switching on needs the server's answer. */
  needsConnection: "Para activarla necesitás internet. Probá de nuevo cuando tengas conexión.",
} as const;
