import "../zodJitless.ts";
import { z } from "zod";
import { DEPARTMENTS } from "../departments.ts";

// G1 content ops (BUILD-PLAN.md): the zod schemas below are the single source
// of truth for every hand-authored JSON content file under lib/seed/*.json.
// A file that fails one of these checks must fail loudly and readably — a
// non-developer (founder, Gemini-assisted content edit) has to be able to
// find the file and the entry from the message alone. See
// scripts/validate-content.mts for the CLI that runs these against every file
// and `lib/seed/*.ts` for the loaders that run them again at import time.

const DEPARTMENT_SLUGS = new Set(DEPARTMENTS.map((d) => d.slug));

/** Slugs: lowercase, hyphen-separated, no leading/trailing/double hyphens. */
export const slugSchema = z
  .string()
  .regex(
    /^[a-z0-9]+(-[a-z0-9]+)*$/,
    "debe ser un slug en minúsculas, con guiones (ej: 'terere-mate-cocido')",
  );

/**
 * Content ids (`dir-san-001`, `vid-alimentacion`, `food-terere`…): same shape
 * as a slug, plus a check that it isn't a sloppy placeholder token someone
 * left while drafting (`todo`, `xxx`, `changeme`, `sample`, `test-1`…).
 */
const PLACEHOLDER_ID_RE = /(^|-)(todo|xxx+|changeme|sample|tbd|foo|bar|test)(-|$|\d)/i;
export const idSchema = z
  .string()
  .regex(
    /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/,
    "debe ser un id en minúsculas, con guiones (ej: 'dir-san-001')",
  )
  .refine(
    (id) => !PLACEHOLDER_ID_RE.test(id),
    "el id parece de relleno (todo/xxx/changeme/sample/test) — poné un id real y estable",
  );

/** Paraguayan phone numbers as `+595` followed by 9 digits, no formatting. */
export const paraguayPhoneSchema = z
  .string()
  .regex(
    /^\+595\d{9}$/,
    "el teléfono debe tener el formato +595 seguido de 9 dígitos, sin espacios ni guiones (ej: +595981234567)",
  );

export const paraguayPhoneOptionalSchema = paraguayPhoneSchema.optional();

/** A department slug that exists in lib/departments.ts. */
export const departmentSlugSchema = z
  .string()
  .refine((slug) => DEPARTMENT_SLUGS.has(slug), {
    // zod 4 removed the `(value) => ({ message })` second-argument form. The
    // replacement is an `error` callback, which receives the issue rather than
    // the value — `issue.input` is the slug that failed. Same text as before.
    error: (issue) =>
      `departamento desconocido: "${issue.input}" — tiene que ser uno de los 18 departamentos de lib/departments.ts`,
  });

/** `YYYY-MM-DD`, and must round-trip through Date (catches 2026-02-30 etc). */
export const isoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "la fecha debe tener el formato YYYY-MM-DD")
  .refine((value) => {
    const parts = value.split("-").map(Number);
    const y = parts[0] ?? 0;
    const m = parts[1] ?? 0;
    const d = parts[2] ?? 0;
    const parsed = new Date(Date.UTC(y, m - 1, d));
    return (
      parsed.getUTCFullYear() === y &&
      parsed.getUTCMonth() === m - 1 &&
      parsed.getUTCDate() === d
    );
  }, "la fecha no existe en el calendario (revisá día/mes)");

/**
 * A fixed epoch-millisecond timestamp, sanity-bounded to roughly "the life of
 * this app" (2024–2035). This is what a hand-authored JSON file can carry —
 * unlike a `Date.now() + n * DAY` expression in a `.ts` seed file, a JSON
 * number can't be "computed at module load", but a stray value (0, a
 * date-string mistakenly left, a year in the far past/future) still is a
 * mistake worth failing loudly on.
 */
export const fixedTimestampSchema = z
  .number()
  .int()
  .refine(
    (ms) => ms > Date.UTC(2024, 0, 1) && ms < Date.UTC(2035, 0, 1),
    "el timestamp (ms desde epoch) está fuera de rango 2024–2035 — usá un valor fijo, no Date.now()",
  );

/**
 * K19-L0 — a string that may carry a Guaraní translation alongside its es-PY
 * original.
 *
 * This generalises the ad-hoc `text` / `textGu` pair that `lib/emergency.ts`
 * and `lib/sharing/cheers.ts` grew independently. One shape, because the
 * rendering rule is one rule: on a safety surface the Guaraní line is shown
 * **stacked under the Spanish and always** (D6) — never behind the locale
 * toggle, because the woman who needs the Guaraní sentence at 3 a.m. is
 * exactly the woman who never opened Ajustes.
 *
 * `gn` is optional and stays optional. Guaraní here is hand-written and
 * pending native-speaker review (a founder gate, like the medical reviewer);
 * a required field would have forced someone to invent the missing lines to
 * make the build pass, which is the failure mode the gate exists to prevent.
 *
 * The two refinements are the ones a translation pass actually gets wrong:
 * a blank `gn` (a key added, the sentence never written) and a `gn` that is a
 * verbatim copy of the `es` (a paste that looks translated in a diff).
 */
export const bilingualTextSchema = z
  .object({
    es: z.string().min(1, "falta el texto en español"),
    gn: z.string().min(1).optional(),
  })
  .refine(
    (t) => t.gn === undefined || t.gn.trim().length > 0,
    "el texto en guaraní está vacío — escribí la frase o sacá la clave `gn`",
  )
  .refine(
    (t) => t.gn === undefined || t.gn.trim() !== t.es.trim(),
    "el texto en guaraní es idéntico al español — parece un copiar/pegar, no una traducción",
  );

/** A string with an optional Guaraní twin. See `bilingualTextSchema`. */
export type BilingualText = z.infer<typeof bilingualTextSchema>;

export const ArticleSchema = z.object({
  slug: slugSchema,
  title: z.string().min(1),
  excerpt: z.string().min(1),
  html: z.string().min(1),
  date: isoDateSchema,
  author: z.string().min(1),
  reviewedBy: z.string().min(1).optional(),
  cluster: z.string().min(1).optional(),
  // C6 — the weeks this guía is for (feature map #15). Both optional and both
  // required together: an article with no range is *always* relevant (señales
  // de alarma, dengue) and shows up as a fallback, which is a different thing
  // from an article whose range someone half-filled in.
  fromWeek: z.number().int().min(1).max(42).optional(),
  toWeek: z.number().int().min(1).max(42).optional(),
})
  .refine(
    (article) =>
      (article.fromWeek === undefined) === (article.toWeek === undefined),
    "poné fromWeek y toWeek juntos, o ninguno de los dos (sin rango = la guía sirve para todo el embarazo)",
  )
  .refine(
    (article) =>
      article.fromWeek === undefined ||
      article.toWeek === undefined ||
      article.fromWeek <= article.toWeek,
    "el rango de semanas está al revés: fromWeek tiene que ser menor o igual que toWeek",
  );
export type Article = z.infer<typeof ArticleSchema>;

/**
 * C2 — the weekly one-liner (feature map #11): one concrete "what is happening
 * now" sentence per week, shown under the home hero.
 *
 * The length cap is a content rule with teeth: the block is one line on a
 * 360 px phone, and a paragraph pasted in here would push the rest of the home
 * screen down instead of failing. `milestone` in `lib/weeks.ts` is where the
 * longer version belongs.
 */
export const WeeklyLineSchema = z.object({
  week: z
    .number()
    .int()
    .min(1, "la semana tiene que estar entre 1 y 42")
    .max(42, "la semana tiene que estar entre 1 y 42"),
  line: z
    .string()
    .min(1)
    .max(
      110,
      "la frase de la semana tiene que entrar en una línea (máximo 110 caracteres) — si necesitás más, va en el 'milestone' de lib/weeks.ts",
    ),
});
export type WeeklyLine = z.infer<typeof WeeklyLineSchema>;

/**
 * Wave 3 item 3.1 — "una semana distinta cada semana", sample weeks.
 *
 * Every factual or health claim in a part carries its source: the document's
 * name, its publisher, its URL, and the day it was opened and read. A claim
 * whose source could not be opened carries the literal pending marker
 * instead, never an invented reference, and such a week can never render
 * (lib/seed/py/weekSamples.ts). A part with no factual claim has `sources: []`.
 */
export const WEEK_SOURCE_PENDING = "[COMPLETAR: source]" as const;

export const WeekSourceSchema = z.union([
  z
    .object({
      claim: z.string().min(10, "la afirmación está vacía o es muy corta"),
      document: z.string().min(3, "falta el nombre del documento"),
      publisher: z.string().min(2, "falta quién publica la fuente"),
      url: z.url("la fuente necesita una URL válida"),
      readOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "readOn tiene que ser una fecha AAAA-MM-DD"),
    })
    .strict(),
  z
    .object({
      claim: z.string().min(10, "la afirmación está vacía o es muy corta"),
      pending: z.literal(WEEK_SOURCE_PENDING),
    })
    .strict(),
]);
export type WeekSource = z.infer<typeof WeekSourceSchema>;

export const WeekPartSchema = z
  .object({
    text: z
      .string()
      .min(30, "el texto es muy corto (mínimo 30 caracteres)")
      .max(240, "el texto es muy largo (máximo 240 caracteres)"),
    sources: z.array(WeekSourceSchema),
  })
  .strict();
export type WeekPart = z.infer<typeof WeekPartSchema>;

const weekNumber = z
  .number()
  .int()
  .min(1, "la semana tiene que estar entre 1 y 42")
  .max(42, "la semana tiene que estar entre 1 y 42");

/** lib/seed/shared/weekObservations.json — what she may notice; true anywhere. */
export const WeekObservationSchema = z
  .object({ week: weekNumber, observation: WeekPartSchema })
  .strict();
export type WeekObservation = z.infer<typeof WeekObservationSchema>;

/** lib/seed/py/weekSteps.json — an action, a question for her control, a way to help. */
export const WeekStepsSchema = z
  .object({
    week: weekNumber,
    action: WeekPartSchema,
    question: WeekPartSchema,
    help: WeekPartSchema,
  })
  .strict();
export type WeekSteps = z.infer<typeof WeekStepsSchema>;

/**
 * The wider family's line for the week (lib/seed/py/familyLines.json): one
 * concrete, kind thing la abuela, la tía or la madrina can do or say. Shown
 * under the "Para la familia" band. Practical and emotional support only; the
 * banned-term guard in lib/seed/py/familyLines.test.ts keeps health content
 * out. 90–160 characters so it reads as one short paragraph on a 360 px phone.
 */
export const FamilyLineSchema = z.object({
  week: z
    .number()
    .int()
    .min(1, "la semana tiene que estar entre 1 y 42")
    .max(42, "la semana tiene que estar entre 1 y 42"),
  text: z
    .string()
    .min(90, "la frase para la familia es muy corta (mínimo 90 caracteres)")
    .max(160, "la frase para la familia es muy larga (máximo 160 caracteres)"),
});
export type FamilyLine = z.infer<typeof FamilyLineSchema>;

/**
 * "Para conversar" (lib/seed/shared/conversationCards.json): one open question
 * for her and whoever accompanies her (a pareja, her mother, a sister, a
 * friend) to talk about before the baby arrives. Conversation starters only;
 * the banned-term guard in lib/seed/shared/conversationCards.test.ts keeps
 * health, legal and money facts out. 60–140 characters so a card reads in one
 * breath on a 360 px phone. The themes are a fixed list, in screen order.
 */
export const CONVERSATION_THEMES = [
  "casa",
  "reparto",
  "plata",
  "visitas",
  "ilusiones",
  "criar",
] as const;
export type ConversationTheme = (typeof CONVERSATION_THEMES)[number];

export const ConversationCardSchema = z.object({
  id: idSchema,
  theme: z.enum(CONVERSATION_THEMES, {
    message: `el tema tiene que ser uno de: ${CONVERSATION_THEMES.join(", ")}`,
  }),
  text: z
    .string()
    .min(60, "la pregunta es muy corta (mínimo 60 caracteres)")
    .max(140, "la pregunta es muy larga (máximo 140 caracteres)"),
});
export type ConversationCard = z.infer<typeof ConversationCardSchema>;

/**
 * "Pregunta del día" (lib/seed/py/dailyQuestions.json): one light question a
 * day on Hoy, with 2 to 4 answers, and how other mamás answered. Preferences,
 * plans, family and traditions only; the banned-term guard in
 * lib/seed/py/dailyQuestions.test.ts keeps health content out.
 *
 * The id and the option key end up inside an anonymous counter id,
 * `poll-<id>-<key>` (lib/poll/dailyPoll.ts), so both use the counter's own
 * alphabet: lowercase, digits and hyphens. Lengths keep the card compact on a
 * 360 px phone: the question 40 to 110 characters, each answer up to 28 so the
 * buttons wrap in two rows at most.
 */
export const DailyQuestionOptionSchema = z
  .object({
    key: z.string().regex(/^[a-z]$/, "la clave de la respuesta es una letra minúscula"),
    label: z
      .string()
      .min(1, "la respuesta está vacía")
      .max(28, "la respuesta es muy larga (máximo 28 caracteres)"),
  })
  .strict();

export const DailyQuestionSchema = z
  .object({
    id: z
      .string()
      .min(2)
      .max(60)
      .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "id inválido: minúsculas, números y guiones"),
    text: z
      .string()
      .min(40, "la pregunta es muy corta (mínimo 40 caracteres)")
      .max(110, "la pregunta es muy larga (máximo 110 caracteres)"),
    options: z
      .array(DailyQuestionOptionSchema)
      .min(2, "la pregunta necesita al menos 2 respuestas")
      .max(4, "la pregunta puede tener como máximo 4 respuestas")
      .refine(
        (options) => new Set(options.map((option) => option.key)).size === options.length,
        "dos respuestas tienen la misma clave",
      ),
  })
  .strict();
export type DailyQuestion = z.infer<typeof DailyQuestionSchema>;

/**
 * C3 — foot and hand measurements per week (feature map #12), the two tabs
 * beside "tamaño". Optional per side: a week may have a foot figure and no
 * hand one, and the tab for the missing side simply does not appear.
 *
 * The upper bounds are sanity rails, not medicine: a newborn foot is ~8 cm, so
 * a `18` typed instead of `1.8` is a CI failure rather than a card claiming
 * the baby has a foot the size of a forearm.
 */
const limbCmSchema = z
  .number()
  .positive()
  .max(12, "medida en cm fuera de rango para un pie o una mano — ¿faltó la coma decimal?");

export const LimbSizeSchema = z
  .object({
    week: z.number().int().min(1).max(42),
    footCm: limbCmSchema.optional(),
    footComparison: z.string().min(1).max(60).optional(),
    handCm: limbCmSchema.optional(),
    handComparison: z.string().min(1).max(60).optional(),
  })
  .refine(
    (entry) => entry.footCm !== undefined || entry.handCm !== undefined,
    "una entrada sin pie ni mano no sirve para nada — borrala en vez de dejarla vacía",
  );
export type LimbSize = z.infer<typeof LimbSizeSchema>;

/** Illustrative fruit references; no invented item dimensions or scale claim. */
export const ComparisonSchema = z
  .object({
    week: z.number().int().min(4).max(42),
    item: z.string().min(1).max(60),
    basis: z.enum(["length", "weight"]),
    imageSrc: z.string().regex(
      /^\/assets\/comparaciones\/[a-z0-9-]+\.(?:webp|svg)$/,
      "la imagen tiene que vivir en /assets/comparaciones/",
    ),
  })
  .strict();
export type Comparison = z.infer<typeof ComparisonSchema>;

/**
 * C4 — the perspective switcher (feature map #13): the same week explained
 * three ways.
 *
 * Entries are **week ranges**, not weeks, and the narrowest range containing a
 * week wins. That is what lets this ship as seven bands of real writing today
 * and be deepened one week at a time later — adding `{fromWeek: 24, toWeek: 24}`
 * overrides the band for that week with no code change. A per-week file of 126
 * strings written in one sitting would be filler, and filler is worse here than
 * a paragraph that holds for six weeks.
 */
export const PerspectiveBandSchema = z
  .object({
    fromWeek: z.number().int().min(1).max(42),
    toWeek: z.number().int().min(1).max(42),
    vos: z.string().min(1).max(400),
    pareja: z.string().min(1).max(400),
    familia: z.string().min(1).max(400),
  })
  .refine(
    (band) => band.fromWeek <= band.toWeek,
    "el rango está al revés: fromWeek tiene que ser menor o igual que toWeek",
  );
export type PerspectiveBand = z.infer<typeof PerspectiveBandSchema>;

/**
 * K9 / F3 — the sentences the symptom-insight card may say.
 *
 * A seed file rather than strings in a component **so a medical reviewer can
 * read every sentence the app will ever say about somebody's symptoms in one
 * sitting**, without reading TypeScript. Same separation C5 made between an
 * obstetra's note and the code that places it, and the same gate: a template
 * renders only with its own approval in `lib/seed/approvals.json` (F22).
 *
 * `line` states what she logged; `hint` points at her control. Neither may
 * contain causal or diagnostic language — asserted in `lib/seed/insights.test.ts`,
 * which is where the review guardrails live.
 */
export const InsightTemplateSchema = z
  .object({
    id: z.enum(["sleep", "mood", "frequent"]),
    line: z.string().min(10).max(240),
    hint: z.string().min(10).max(200),
  })
  .strict();
export type InsightTemplate = z.infer<typeof InsightTemplateSchema>;

/**
 * C5 — the "de la obstetra" card (feature map #14): one bylined note per week.
 *
 * **Every string here is a draft awaiting a real reviewer's signature.** A note
 * renders only with its own approval in `lib/seed/approvals.json`, and the card
 * is signed by the reviewer who approved that exact text (F22; Z2's rule:
 * never claim a medical review that has not happened). The cap keeps a note to
 * something a person reads standing up with a phone in one hand.
 */
export const ObstetraNoteSchema = z.object({
  week: z.number().int().min(1).max(42),
  note: z.string().min(1).max(320),
});
export type ObstetraNote = z.infer<typeof ObstetraNoteSchema>;

/**
 * F22 — who may be named as a clinical reviewer (`lib/seed/reviewers.json`).
 *
 * A registry, not an approval: being listed here makes nobody's name appear
 * anywhere. Only an entry in `approvals.json` does, and only on the exact text
 * it approved. `registration` is the professional registry number, when the
 * reviewer agrees to publish it.
 */
export const ReviewerSchema = z
  .object({
    id: idSchema,
    name: z.string().min(3).max(80),
    profession: z.string().min(3).max(80),
    registration: z.string().min(1).max(40).optional(),
  })
  .strict();
export type Reviewer = z.infer<typeof ReviewerSchema>;

/**
 * F22 — one clinician's approval of one piece of clinical text, at one version
 * (`lib/seed/approvals.json`).
 *
 * `contentHash` is `contentHash()` in `lib/content/approvals.ts` over the text
 * as it renders. Editing the text changes the hash, which turns the approval
 * stale: the item falls back to "no review" until it is approved again. Nobody
 * writes this entry on a clinician's behalf; it records a sign-off that
 * happened, with its date.
 */
export const ApprovalSchema = z
  .object({
    contentId: z
      .string()
      .regex(
        /^(obstetra:([1-9]|[1-3]\d|4[0-2])|insight:[a-z]+|food:[a-z0-9-]+|guia:[a-z0-9-]+)$/,
        'contentId inválido: "obstetra:<semana>", "insight:<id>", "food:<id>" o "guia:<slug>"',
      ),
    reviewerId: idSchema,
    reviewedAt: isoDateSchema,
    contentHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/, "contentHash tiene que ser un SHA-256 en hexadecimal (64 caracteres)"),
  })
  .strict();
export type Approval = z.infer<typeof ApprovalSchema>;

/**
 * E6 — the FAQ (feature map #29).
 *
 * Topics are a closed set because the accordion is embedded in more than one
 * place and each embed asks for the topics it is the right screen for — the
 * privacy page shows `privacidad` + `cuenta`, and nobody has to remember to
 * update a second list when a question is added.
 */
export const FaqTopicSchema = z.enum(["privacidad", "cuenta", "app", "salud"]);
export type FaqTopic = z.infer<typeof FaqTopicSchema>;

export const FaqEntrySchema = z.object({
  id: idSchema,
  topic: FaqTopicSchema,
  question: z.string().min(1).max(120),
  // Long enough to answer honestly, short enough that nobody scrolls past it.
  answer: z.string().min(1).max(700),
});
export type FaqEntry = z.infer<typeof FaqEntrySchema>;

/**
 * D2 — the name picker's catalogue (feature map #21).
 *
 * `origin` is a small closed set rather than free text because it is the filter
 * the screen is built on, and because "guaraní" being a first-class category
 * beside "español" is the point of shipping this at all: it is the one name
 * list a Paraguayan mother cannot get from a translated global app.
 */
export const NameOriginSchema = z.enum(["guarani", "espanol", "biblico"]);
export type NameOrigin = z.infer<typeof NameOriginSchema>;

export const BabyNameSchema = z.object({
  name: z.string().min(1).max(40),
  origin: NameOriginSchema,
  // f / m / u — "u" is for names used for anyone, not a placeholder.
  gender: z.enum(["f", "m", "u"]),
  meaning: z.string().min(1).max(160),
});
export type BabyName = z.infer<typeof BabyNameSchema>;

export const VideoItemSchema = z.object({
  id: idSchema,
  title: z.string().min(1),
  description: z.string().min(1),
  topic: z.string().min(1),
  trimester: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]).optional(),
  week: z.number().int().positive().optional(),
  youtubeId: z.string().min(1),
  durationLabel: z.string().min(1).optional(),
});
export type VideoItem = z.infer<typeof VideoItemSchema>;

export const EventItemSchema = z.object({
  id: idSchema,
  title: z.string().min(1),
  type: z.enum(["charla", "taller", "feria", "clase", "encuentro"]),
  department: departmentSlugSchema,
  city: z.string().min(1),
  venue: z.string().min(1).optional(),
  date: fixedTimestampSchema,
  description: z.string().min(1),
  organizer: z.string().min(1),
  whatsappNumber: paraguayPhoneOptionalSchema,
  mapsUrl: z.string().url().optional(),
  isSponsored: z.boolean(),
});
export type EventItem = z.infer<typeof EventItemSchema>;

export const DirectoryCategorySchema = z.enum([
  "sanatorio",
  "obstetra",
  "ecografia",
  "cordon",
  "pediatra",
  "lactancia",
  "vacunatorio",
  "tienda_bebe",
  "farmacia",
]);

export const DirectoryListingSchema = z.object({
  id: idSchema,
  name: z.string().min(1),
  category: DirectoryCategorySchema,
  department: departmentSlugSchema,
  city: z.string().min(1),
  address: z.string().min(1).optional(),
  whatsappNumber: paraguayPhoneSchema,
  mapsUrl: z.string().url().optional(),
  isSponsored: z.boolean(),
  priority: z.number().int(),
});
export type DirectoryListing = z.infer<typeof DirectoryListingSchema>;

export const AdPlacementSchema = z.object({
  id: idSchema,
  sponsorName: z.string().min(1),
  type: z.enum(["sanatorio", "ecografia", "cordon", "nutricion"]),
  trimester: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
  headline: z.string().min(1),
  body: z.string().min(1),
  offerTag: z.string().min(1).optional(),
  whatsappNumber: paraguayPhoneSchema,
  ctaLabel: z.string().min(1),
  priority: z.number().int(),
});
export type AdPlacement = z.infer<typeof AdPlacementSchema>;

// D3 — "¿Puedo comer...?" food lookup.
export const FoodVerdictSchema = z.enum(["safe", "precaucion", "evitar"]);
export type FoodVerdict = z.infer<typeof FoodVerdictSchema>;

export const FoodEntrySchema = z.object({
  id: idSchema,
  name: z.string().min(1),
  synonyms: z.array(z.string().min(1)).optional(),
  verdict: FoodVerdictSchema,
  reason: z.string().min(1),
  detail: z.string().min(1).optional(),
  source: z.string().min(1),
  // Unset = not yet reviewed by the medical reviewer. Gated by
  // lib/seed/gate.ts's reviewedOnly() — must never render unset.
  reviewedBy: z.string().min(1).optional(),
});
export type FoodEntry = z.infer<typeof FoodEntrySchema>;

// ---------------------------------------------------------------------------
// K10 — "¿Cuánto cuesta?" (P6)
// ---------------------------------------------------------------------------

/** Where a procedure is paid for. Same three settings K9-F5 asks about. */
export const CareSettingSchema = z.enum(["ips", "publico", "privado"]);

/**
 * One price band, in guaraníes.
 *
 * A **range**, never a number, and both ends are required. Paraguay has no
 * published tariff for most of this, so every figure is a range somebody
 * sourced — and a single number would read as a quote the app is not in a
 * position to give. `min` and `max` may be equal when a fee genuinely is fixed
 * (a public hospital charging nothing is `0`–`0`, which is the honest way to
 * say free rather than omitting the row).
 */
export const PriceBandSchema = z
  .object({
    setting: CareSettingSchema,
    min: z.number().int().min(0),
    max: z.number().int().min(0),
    /** What the band does not cover, when that is the thing people get wrong. */
    note: z.string().min(1).optional(),
  })
  .refine((band) => band.max >= band.min, {
    message: "max no puede ser menor que min",
  });

export const PriceEntrySchema = z
  .object({
    id: idSchema,
    /** "Ecografía", "Parto vaginal", "Cesárea", "Laboratorio de rutina". */
    name: z.string().min(1),
    /** One line saying what it is, for somebody who has never had one. */
    summary: z.string().min(1),
    bands: z.array(PriceBandSchema).min(1),
    /**
     * Where the figures came from, and **when**.
     *
     * Both required, unlike D3's food entries, which carry a source and no
     * date. Guaraní prices move with inflation in a way that "no comer sushi"
     * does not, and a price with no date is not a fact — it is a rumour with a
     * citation. The UI shows the date next to every figure.
     */
    source: z.string().min(1),
    sourceDate: isoDateSchema,
    // Unset = not yet reviewed. Gated by lib/seed/gate.ts's reviewedOnly().
    reviewedBy: z.string().min(1).optional(),
  })
  .refine(
    (entry) =>
      new Set(entry.bands.map((band) => band.setting)).size === entry.bands.length,
    { message: "no puede haber dos bandas para el mismo lugar de atención" },
  );
export type PriceBand = z.infer<typeof PriceBandSchema>;
export type PriceEntry = z.infer<typeof PriceEntrySchema>;

// ---------------------------------------------------------------------------
// D6 — "Ejercicios" (feature map #22): images + text, no video.
// ---------------------------------------------------------------------------

/** week ≤ 13 · week 14–27 · week ≥ 28 (same bands as `getTrimester`). */
export const ExerciseTrimesterSchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
]);

/**
 * `imageSrc` has one shape for both states: a real filename once the founder
 * drops the file in, or the literal `placeholder.webp` until then. The
 * `"placeholder"` substring is what `lib/seed/gate.ts`'s `publishedOnly()`
 * already scans for — no second mechanism, and `scripts/validate-content.mts`
 * skips the on-disk file check for exactly the same substring.
 */
const exerciseImageSrcSchema = z
  .string()
  .regex(
    /^\/assets\/ejercicios\/[a-z0-9-]+\.webp$/,
    "la imagen tiene que vivir en /assets/ejercicios/ y ser un .webp",
  );

export const ExerciseStepSchema = z.object({
  text: z.string().min(1).max(240),
  imageSrc: exerciseImageSrcSchema,
});
export type ExerciseStep = z.infer<typeof ExerciseStepSchema>;

/**
 * General prenatal wellness content (PR-19: ships under the generic
 * disclaimer, no medical reviewer required) — never a clinical instruction
 * for a diagnosed condition. `avoidIf` and `stopSigns` are required on every
 * entry, in plain language a non-clinician wrote and a non-clinician reads:
 * this is the content-level guardrail standing in for a reviewer's sign-off.
 */
export const ExerciseSchema = z.object({
  id: idSchema,
  title: z.string().min(1).max(60),
  trimesters: z.array(ExerciseTrimesterSchema).min(1).max(3),
  durationMin: z.number().int().positive().max(30),
  /** `"sin equipo"` or a short real thing ("una silla"). */
  equipment: z.string().min(1).max(40),
  benefits: z.array(z.string().min(1).max(140)).min(1),
  steps: z.array(ExerciseStepSchema).min(1).max(4),
  avoidIf: z.array(z.string().min(1).max(160)).min(1),
  stopSigns: z.array(z.string().min(1).max(80)).min(1),
  /** A public guideline: "ACOG", "OMS", "MSPBS". */
  source: z.string().min(1).max(80),
});
export type Exercise = z.infer<typeof ExerciseSchema>;

// ---------------------------------------------------------------------------
// U3 — "Recomendados" rail (feature map #27, replaces E4/"Beneficios"). See
// `docs/HANDOFF-2026-09-06.md` §2: no sponsors are signed yet, so this ships
// seeded with curated free public resources rather than invented products —
// same card, same WhatsApp/click-through plumbing (`isSponsored` exists from
// day one so a real sponsor deal is a data change later, not a rework).
// ---------------------------------------------------------------------------

export const RecomendadoKindSchema = z.enum(["recurso", "producto"]);
export type RecomendadoKind = z.infer<typeof RecomendadoKindSchema>;

/**
 * A recomendado's link is either an absolute `https://` URL (an external
 * resource) or an in-app path starting with `/`. The Ley 7383/2024 and
 * emergency-numbers entries deliberately point at `/derechos` and
 * `/emergencia` rather than an external page: this app already carries that
 * information in more depth (the leave-plan calculator, the tap-to-call
 * numbers), and a second copy of it in a JSON seed file is exactly the kind
 * of duplicate that drifts. `lib/seed/recomendados.test.ts` asserts every
 * `url` is one of these two shapes — never a bare domain, never `http://`.
 */
const recomendadoUrlSchema = z
  .string()
  .refine(
    (value) => value.startsWith("/") || value.startsWith("https://"),
    "el link tiene que ser una ruta interna (empieza con /) o una URL externa https://",
  );

export const RecommendationSchema = z
  .object({
    id: idSchema,
    kind: RecomendadoKindSchema,
    title: z.string().min(1).max(80),
    body: z.string().min(1).max(240),
    ctaLabel: z.string().min(1).max(40),
    whatsappNumber: paraguayPhoneOptionalSchema,
    url: recomendadoUrlSchema.optional(),
    imageSrc: z.string().min(1).optional(),
    /** Guaraníes, integer, **producto only** — a recurso has no price. */
    priceGs: z.number().int().positive().optional(),
    /** 0 = shown at every stage; 1–3 = shown only in that trimester. */
    stage: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
    priority: z.number().int(),
    /** Sponsor deals reuse this later — default false, no rework needed. */
    isSponsored: z.boolean().default(false),
  })
  .refine(
    (r) => (r.whatsappNumber !== undefined) !== (r.url !== undefined),
    "cada recomendado necesita exactamente uno: whatsappNumber o url, no los dos ni ninguno",
  )
  .refine(
    (r) => r.kind !== "producto" || r.priceGs !== undefined,
    "un producto necesita priceGs — si todavía no tiene precio, no es un producto, es un recurso",
  )
  .refine(
    (r) => r.kind !== "recurso" || r.priceGs === undefined,
    "priceGs es solo para productos — un recurso no lleva precio",
  );
export type Recommendation = z.infer<typeof RecommendationSchema>;

/**
 * Formats a zod error into one readable line per issue, naming the file, the
 * entry (by index and id when available) and the field.
 */
export function formatContentIssues(
  fileLabel: string,
  entryIndex: number,
  entryId: string | undefined,
  error: z.ZodError,
): string[] {
  const who = entryId ? `entrada #${entryIndex} (id: ${entryId})` : `entrada #${entryIndex}`;
  return error.issues.map((issue) => {
    const field = issue.path.length > 0 ? issue.path.join(".") : "(raíz)";
    return `${fileLabel} — ${who} — campo "${field}": ${issue.message}`;
  });
}

/**
 * Validates an array of raw entries against a schema, collecting every
 * failure across every entry (rather than stopping at the first) plus a
 * duplicate-key check (id, or `slug` for articles), so one CI run surfaces
 * the whole punch list instead of one file at a time.
 */
export function validateContentArray<T>(
  fileLabel: string,
  raw: unknown[],
  schema: z.ZodType<T>,
  getKey: (entry: T) => string | undefined = (entry) =>
    (entry as { id?: string }).id,
): { valid: T[]; errors: string[] } {
  const errors: string[] = [];
  const valid: T[] = [];
  const seenKeys = new Map<string, number>();

  raw.forEach((entry, index) => {
    const result = schema.safeParse(entry);
    const rawId =
      entry && typeof entry === "object" && "id" in entry
        ? String((entry as { id: unknown }).id)
        : undefined;
    if (!result.success) {
      errors.push(...formatContentIssues(fileLabel, index, rawId, result.error));
      return;
    }
    const key = getKey(result.data);
    if (key) {
      const firstSeenAt = seenKeys.get(key);
      if (firstSeenAt !== undefined) {
        errors.push(
          `${fileLabel} — entrada #${index} (id: ${rawId ?? key}): "${key}" duplicado, ya usado en la entrada #${firstSeenAt}`,
        );
        return;
      }
      seenKeys.set(key, index);
    }
    valid.push(result.data);
  });

  return { valid, errors };
}
