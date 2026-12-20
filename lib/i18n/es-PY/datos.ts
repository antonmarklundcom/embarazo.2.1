// Plan item 4.5 — "your data lives on this phone", and the retention sentence
// on the privacy page. docs/CONTENT-COUNTRY-RULE.md §3.

export const DATA_NOTICE = {
  title: "Tus datos viven en este teléfono",
  notInstalled:
    "Si borrás los datos del navegador o cambiás de teléfono, se pueden perder. Instalar la app y guardar una copia los protege.",
  notPersistent:
    "El navegador podría borrarlos si se queda sin espacio. Guardar una copia de vez en cuando los protege.",
  backup: "Descargar una copia",
  dismiss: "Entendido",
} as const;

/** Shown on /privacidad only while the `inactive_account_retention` flag is on. */
export const RETENTION_SENTENCE =
  "Borramos del servidor las cuentas que pasan 24 meses sin uso (sin abrir la app con la sesión iniciada ni sincronizar), junto con sus registros. Un mes antes te mandamos un correo de aviso; si volvés a entrar, la cuenta se conserva. Las cuentas sin un correo confirmado no se borran por esta vía.";
