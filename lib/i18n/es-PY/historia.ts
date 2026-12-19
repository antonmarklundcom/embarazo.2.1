// Screen text for "La historia del nacimiento" (plan 4.3,
// app/(app)/herramientas/historia/page.tsx and its card on the baby home).
// Neutral on purpose: a birth can be hard, early, or end in loss, so nothing
// here congratulates, assumes how it went or asks for anything.
// docs/CONTENT-COUNTRY-RULE.md §3.

export const STORY_COPY = {
  cardTitle: "Tu historia del nacimiento",
  cardBody: "Un lugar para escribir cómo fue, con tus palabras y cuando quieras.",
  cardLink: "Abrir tu historia",
  title: "Tu historia del nacimiento",
  intro: "Escribí lo que quieras recordar, como lo viviste. No hace falta completar nada: podés dejarla a medias y volver cuando quieras.",
  privacy: "Si tenés PIN cuando la guardás, se cifra en este teléfono y ni nosotros podemos leerla. Sin PIN, se copia a tu cuenta como tu diario.",
  withheld: "Tu historia se guardó con PIN en otro teléfono, así que acá no se puede leer ni cambiar. Abrila en ese teléfono.",
  label: "Tu historia",
  save: "Guardar",
  saved: "Guardado.",
  notYet: "Esta página se abre cuando registres el nacimiento.",
  goHome: "Ir a Hoy",
  pinTitle: "Desbloqueá tu historia",
  pinBody: "Tenés un PIN puesto. Sin él no podemos leer ni escribir tu historia.",
  pinLabel: "PIN",
  unlock: "Desbloquear",
  pinWrong: "PIN incorrecto.",
  delete: "Borrar mi historia",
  deleteConfirm: "¿Borrar tu historia? Se borra en este teléfono y en tu cuenta.",
  deleteYes: "Sí, borrar",
  cancel: "Cancelar",
  deleted: "Tu historia se borró.",
  shareTitle: "Compartir una parte",
  shareIntro: "Elegí qué compartir. Solo sale de tu teléfono lo que escribas acá, y solo si tocás un botón.",
  shareTitleLabel: "Título",
  shareTitleDefault: "Mi historia",
  shareExcerptLabel: "Lo que querés compartir (opcional)",
  shareWhatsApp: "Enviar por WhatsApp",
  shareNative: "Compartir…",
  shareImage: "Compartir como imagen",
  downloadImage: "Guardar la imagen",
} as const;
