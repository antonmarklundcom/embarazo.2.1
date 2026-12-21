// Screen text added in wave 0 item 0.7 for "Qué ve tu pareja"
// (components/SharingLevels.tsx). The section's older text stays where it is;
// only the new lines live here. docs/CONTENT-COUNTRY-RULE.md §3.

export const SHARING_LEVELS_COPY = {
  /** A switch-off saved on this phone that the server has not confirmed yet. */
  pendingOff:
    "Lo apagaste en este teléfono y este teléfono ya no lo comparte. Todavía no pudimos confirmarlo con el servidor: lo seguimos intentando cada vez que tengas internet.",
  /** Confirmed off: what OFF protects, from when. */
  doneOff: "Listo, apagado. Tu pareja deja de verlo cuando se actualice su pantalla.",
  /** A switch-on refused because the levels changed on another phone. */
  conflict: "Tus opciones cambiaron desde otro teléfono. Te mostramos cómo están ahora.",
  /** Switching on needs the server's yes. */
  needsConnection: "Para activarlo necesitás internet. Probá de nuevo cuando tengas conexión.",
  /** This phone's data belongs to another account. */
  accountMismatch: "Los datos de este teléfono son de otra cuenta, así que no cambiamos nada.",
  /** Anything else. */
  failed: "No pudimos guardar el cambio. Probá de nuevo.",
} as const;
