// Screen text for "Pausar el seguimiento" (piece 0.13): the row in Ajustes,
// its confirm, the calm Hoy, and the line a companion sees.
// docs/CONTENT-COUNTRY-RULE.md §3.
//
// Practical only: what stops, what is kept, how to come back. No reason is
// asked for or guessed at, and nothing here is medical.

export const PAUSA_COPY = {
  /** The row in Ajustes (inside "Modo de uso"). */
  row: "Pausar el seguimiento",
  /** One line under the row, before she opens the confirm. */
  rowHint: "La app deja de avisarte y tu familia deja de ver tu semana. No se borra nada.",
  /** The confirm. */
  confirmTitle: "¿Pausar el seguimiento?",
  confirmBody:
    "Dejamos de enviarte avisos del embarazo y tu familia deja de ver tu semana. Todo lo que anotaste queda guardado. Podés reanudar cuando quieras.",
  confirm: "Pausar",
  cancel: "Ahora no",
  /** Hoy and Ajustes while paused. */
  pausedLine: "El seguimiento está en pausa.",
  pausedDetail:
    "No te enviamos avisos del embarazo y tu familia no ve tu semana. Todo lo que anotaste sigue guardado.",
  /** The one-tap resume. Short on Hoy, full in Ajustes. */
  resumeShort: "Reanudar",
  resume: "Reanudar el seguimiento",
  /** Heading over her tools on the calm Hoy. */
  toolsTitle: "Tus herramientas siguen acá",
  /** Shown if the change could not be saved on this phone. */
  saveFailed: "No pudimos guardar el cambio. Probá de nuevo.",
  /** What a partner or family member sees instead of the week. */
  companionLine: "El seguimiento está en pausa.",
  // 0.13 rebuild (server-held pause): the states the server's answer adds.
  /** Paused on this phone; the server has not confirmed it yet. */
  pausePending:
    "Está en pausa en este teléfono. Todavía no pudimos avisarle al servidor: lo intentamos de nuevo cada vez que tengas internet.",
  /** Resuming needs the server's yes. */
  resumeNeedsConnection: "Para reanudar necesitás internet. Probá de nuevo cuando tengas conexión.",
  /** A resume refused because it was paused again on another phone. */
  resumeConflict: "Se volvió a pausar desde otro teléfono. Si querés, reanudalo de nuevo.",
  /** A pause refused because it was resumed on another phone after this phone last checked. */
  resumedElsewhere: "Se reanudó desde otro teléfono, así que no quedó en pausa. Si querés, pausalo de nuevo.",
} as const;

/**
 * A support line under the paused state. NOT written here: the reviewer
 * approves the wording. While it is a placeholder, `pausaSupportLine()`
 * returns null and nothing renders.
 */
export const PAUSA_SUPPORT_LINE = "[COMPLETAR: support line the reviewer approves]";

/** True while a string still carries the `[COMPLETAR` marker. */
export function isPausaPlaceholder(value: string): boolean {
  return value.trim() === "" || value.includes("[COMPLETAR");
}

/** The approved support line, or null while it is still a placeholder. */
export function pausaSupportLine(value: string = PAUSA_SUPPORT_LINE): string | null {
  return isPausaPlaceholder(value) ? null : value;
}
