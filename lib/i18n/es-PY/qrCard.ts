// Text on the printed clinic QR card (scripts/gen-clinic-qr.mts, plan item 4.7).
// docs/CONTENT-COUNTRY-RULE.md §3. No facts about clinics, prices or medicine.

export const QR_CARD_COPY = {
  headline: "Tu embarazo, semana a semana",
  body: "Hecha para Paraguay. Funciona sin internet.",
  scan: "Escaneá el código con la cámara de tu teléfono",
  /** "o entrá a app.embarazo.com.py" */
  typeIt: (host: string) => `o entrá a ${host}`,
} as const;
