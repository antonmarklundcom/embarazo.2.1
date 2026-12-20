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
  "Si no usás tu cuenta durante 24 meses (no abrís la app con tu sesión ni se sincroniza), te mandamos un único correo de aviso y, si en los 30 días siguientes no volvés a entrar, borramos la cuenta y sus registros del servidor. Las cuentas sin un correo confirmado no se borran por esta vía.";
