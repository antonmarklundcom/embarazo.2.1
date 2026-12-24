// Screen text for the setup cards on Hoy (plan 2.1,
// components/home/SetupCards.tsx): the questions onboarding no longer asks,
// each one optional and dismissible. docs/CONTENT-COUNTRY-RULE.md §3.

import type { SetupCardId } from "@/lib/home/setupCards";

export const SETUP_CARDS_COPY = {
  region: "Para completar cuando quieras",
  answer: "Responder",
  later: "Ahora no",
  cards: {
    // One line each at 360 px: Hoy's closed page has a 2,400 px budget.
    perfil: {
      title: "Contanos un poco más",
      text: "Tres preguntas opcionales sobre vos.",
    },
    department: {
      title: "¿En qué departamento vivís?",
      text: "Es opcional. Lo cambiás en Ajustes.",
    },
    bebe: {
      title: "¿Cómo le decís a tu bebé?",
      text: "Su nombre o el apodo que usan en casa.",
    },
    invitar: {
      title: "Invitá a tu pareja o tu familia",
      text: "Que sigan tu embarazo desde su teléfono.",
    },
    avisos: {
      title: "¿Querés recibir avisos?",
      text: "Elegí cuáles querés. Es opcional.",
    },
  } satisfies Record<SetupCardId, { title: string; text: string }>,
} as const;
