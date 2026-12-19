// Screen text for the offline search on Guías (plan 4.4,
// components/search/GuideSearch.tsx). Plain and calm: an empty result is
// never her fault. docs/CONTENT-COUNTRY-RULE.md §3.

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

export const SEARCH_COPY = {
  open: "Buscar en guías, semanas y preguntas",
  label: "¿Qué querés buscar?",
  placeholder: "Por ejemplo: náuseas, control, licencia",
  privacy: "La búsqueda se hace en tu teléfono. Lo que escribís no se envía a ningún lado.",
  loading: "Preparando la búsqueda…",
  tooShort: "Escribí al menos 2 letras.",
  count: (n: number) => `${n} ${plural(n, "resultado", "resultados")}`,
  countShown: (shown: number, total: number) => `${total} resultados. Te mostramos los ${shown} primeros.`,
  empty: (query: string) => `No encontramos nada con «${query}». Probá con otra palabra o con menos palabras.`,
  failed: "No pudimos abrir la búsqueda. Si estás sin conexión, abrila una vez con internet y después funciona sin conexión.",
  retry: "Probar de nuevo",
  needsConnection: "Necesita conexión para abrirse",
  kinds: { guia: "Guía", semana: "Semana a semana", faq: "Pregunta frecuente" },
} as const;
