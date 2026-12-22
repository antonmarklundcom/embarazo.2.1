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

/** Plan 2.9 — "Lo que se comparte" (components/InvitationPreview.tsx). */
export const INVITATION_PREVIEW_COPY = {
  title: "Lo que van a ver",
  intro: "Así están tus datos ahora mismo. Se actualizan cuando abrís Familia.",
  partnerTitle: "Tu pareja",
  familyTitle: "Tu familia o una amiga",
  week: "Semana",
  dueDate: "Fecha probable de parto",
  nextAppointmentAt: "Próximo control",
  babyName: "Apodo del bebé",
  // Plan 2.2 — after the birth.
  born: "Ya nació",
  yes: "Sí",
  babyAgeWeeks: "Edad del bebé",
  birth: "Que tu bebé ya nació",
  nothingNew:
    "Registraste que tu bebé nació. Por ahora no les mandamos nada nuevo, ni del embarazo ni del nacimiento.",
  weight: "Tu último peso",
  kicks: "Tus últimas pataditas",
  /** The value for a field she left out. */
  leftOut: "No lo ven",
  /** The value for a field she never filled in. */
  empty: "Sin cargar",
  partnerExtra: "También ve la lista que le marques en «Para tu pareja».",
  updatedAt: "También les llega la fecha de la última actualización.",
  never: "Nunca ven tus notas, tus síntomas ni tus fotos.",
  switchesTitle: "Elegí si compartís esto",
  switches: {
    babyName: { on: "Lo ven tu pareja y tu familia.", off: "No lo ve nadie más que vos." },
    nextAppointmentAt: {
      on: "Lo ven tu pareja y tu familia, y pueden decirte que te acompañan.",
      off: "No lo ve nadie más que vos.",
    },
    birth: {
      on: "Tu pareja y tu familia ven que nació y cuántas semanas tiene. La fecha no.",
      off: "No se lo contamos a nadie.",
    },
  },
  unknown: "Todavía no pudimos comprobar qué se comparte. Con internet, volvé a abrir esta pantalla.",
  loading: "Viendo qué se comparte…",
  doneOff: "Listo. Dejan de verlo cuando se actualice su pantalla.",
  needsConnection: "No cambiamos nada: para esto necesitás internet. Probá de nuevo cuando tengas conexión.",
} as const;
