// Test-only. Shared by familyLines.test.ts and afterBirthHelp.test.ts (plan 2.2).
//
// The family's line is practical and emotional support only. This list is the
// teeth of that rule: any line touching health (symptoms, food rules,
// medicines, home remedies, exercise, weight, risk, what is normal, hospital,
// the baby's development, breastfeeding, controls and vaccines dates) fails.
//
// Matched as lowercase substrings. Stems are used where Spanish inflects
// ("sangr" catches sangre/sangrado, "vacun" catches vacuna/vacunas).
// Dropped on purpose, because they blocked innocent lines without catching
// anything the other terms miss:
//   - "té": a substring of "esté", "esperté", etc.
//   - "control" / "consulta": going with her to the control is an allowed
//     kind of help. Dates of controls are kept out by "semanas de" and
//     "calendario" below.
//   - "descans": helping so she can rest is practical support, not advice.
export const BANNED_TERMS = [
  "médic",
  "medic",
  "doctor",
  "remedio",
  "yuyo",
  "pohã",
  "dolor",
  "sangr",
  "síntoma",
  "sintoma",
  "comer",
  "aliment",
  "dieta",
  "nutri",
  "peso",
  "kilo",
  "engord",
  "vacun",
  "lactancia",
  "amamant",
  "pecho",
  "leche",
  "fiebre",
  "presión",
  "presion",
  "hospital",
  "sanatorio",
  "guardia",
  "emergencia",
  "urgencia",
  "pastilla",
  "vitamina",
  "fólico",
  "suplement",
  "ejercicio",
  "gestación",
  "semanas de",
  "riesgo",
  "normal",
  "náusea",
  "nausea",
  "mareo",
  "contracc",
  "ecograf",
  "salud",
  "receta",
  "dosis",
  "desarroll",
  "calendario",
  "cesárea",
  "ley ",
  "guaraníes",
  "gs.",
  "ips",
  "ministerio",
];
