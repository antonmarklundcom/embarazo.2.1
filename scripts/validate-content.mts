import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  ArticleSchema,
  DirectoryListingSchema,
  AdPlacementSchema,
  EventItemSchema,
  VideoItemSchema,
  FoodEntrySchema,
  WeeklyLineSchema,
  FamilyLineSchema,
  ConversationCardSchema,
  DailyQuestionSchema,
  WeekObservationSchema,
  WeekStepsSchema,
  ComparisonSchema,
  LimbSizeSchema,
  PerspectiveBandSchema,
  ObstetraNoteSchema,
  InsightTemplateSchema,
  FaqEntrySchema,
  BabyNameSchema,
  PriceEntrySchema,
  ExerciseSchema,
  RecommendationSchema,
  ReviewerSchema,
  ApprovalSchema,
  validateContentArray,
} from "../lib/content/schemas.ts";
import {
  approvalProblems,
  foodClinicalText,
  foodContentId,
  guiaContentId,
  insightClinicalText,
  insightContentId,
  obstetraContentId,
  weekSampleClinicalText,
  weekSampleContentId,
  type ReviewableItem,
} from "../lib/content/approvals.ts";
import { seedLayoutProblems } from "../lib/content/seedLayout.ts";

// G1 content ops (BUILD-PLAN.md): `npm run validate:content` runs the same
// zod schemas that lib/seed/*.ts run at import time, over every hand-authored
// JSON content file, and prints one readable line per problem — file, entry,
// field, plain-Spanish reason — so a non-developer editing content (or a
// founder pasting in Gemini-generated entries) can fix it without touching
// TypeScript. Wired into .github/workflows/ci.yml.

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

function readJson(relativePath: string): unknown {
  return JSON.parse(readFileSync(repoRoot + relativePath, "utf8"));
}

type Check = { errors: string[] };

const checks: Check[] = [];

{
  const raw = readJson("lib/seed/articles.json") as unknown[];
  checks.push(
    validateContentArray("lib/seed/articles.json", raw, ArticleSchema, (a) => a.slug),
  );
}
{
  const raw = readJson("lib/seed/videos.json") as unknown[];
  checks.push(validateContentArray("lib/seed/videos.json", raw, VideoItemSchema));
}
{
  const raw = readJson("lib/seed/events.json") as unknown[];
  checks.push(validateContentArray("lib/seed/events.json", raw, EventItemSchema));
}
{
  const raw = (readJson("lib/seed/directory.json") as { listings: unknown[] }).listings;
  checks.push(
    validateContentArray("lib/seed/directory.json", raw, DirectoryListingSchema),
  );
}
{
  const raw = (readJson("lib/seed/placements.json") as { placements: unknown[] })
    .placements;
  checks.push(validateContentArray("lib/seed/placements.json", raw, AdPlacementSchema));
}
{
  // C2 weekly one-liner. Keyed by week rather than by id, so the duplicate
  // check catches "two entries for semana 24" — the failure mode of a file
  // that is edited a week at a time.
  try {
    const raw = readJson("lib/seed/weeklyLines.json") as unknown[];
    checks.push(
      validateContentArray(
        "lib/seed/weeklyLines.json",
        raw,
        WeeklyLineSchema,
        (entry) => String(entry.week),
      ),
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    // Not created yet — the app falls back to showing no line at all.
  }
}
{
  // The wider family's line per week (lib/seed/py/, country-tagged file).
  // Keyed by week, like the weekly one-liner. The file's own shape
  // ({ lang, items }) is checked by the seed layout block below.
  const file = readJson("lib/seed/py/familyLines.json") as { items?: unknown[] };
  checks.push(
    validateContentArray(
      "lib/seed/py/familyLines.json",
      Array.isArray(file.items) ? file.items : [],
      FamilyLineSchema,
      (entry) => String(entry.week),
    ),
  );
}
{
  // "Para conversar" question cards (lib/seed/shared/, country-tagged file).
  // Keyed by id. The file's own shape ({ lang, items }) is checked by the
  // seed layout block below.
  const file = readJson("lib/seed/shared/conversationCards.json") as { items?: unknown[] };
  checks.push(
    validateContentArray(
      "lib/seed/shared/conversationCards.json",
      Array.isArray(file.items) ? file.items : [],
      ConversationCardSchema,
    ),
  );
}
{
  // Wave 3 item 3.1 — sample weeks, split by the country rule: what she may
  // notice (lib/seed/shared/) and the action, question and help
  // (lib/seed/py/). Keyed by week. Every claim carries a source or the
  // "[COMPLETAR: source]" marker (checked by the schema); the weeks are
  // hidden until approved (lib/seed/py/weekSamples.ts).
  const observations = readJson("lib/seed/shared/weekObservations.json") as { items?: unknown[] };
  checks.push(
    validateContentArray(
      "lib/seed/shared/weekObservations.json",
      Array.isArray(observations.items) ? observations.items : [],
      WeekObservationSchema,
      (entry) => String(entry.week),
    ),
  );
  const steps = readJson("lib/seed/py/weekSteps.json") as { items?: unknown[] };
  checks.push(
    validateContentArray(
      "lib/seed/py/weekSteps.json",
      Array.isArray(steps.items) ? steps.items : [],
      WeekStepsSchema,
      (entry) => String(entry.week),
    ),
  );
}
{
  // "Pregunta del día" (lib/seed/py/, country-tagged file). Keyed by id: the
  // id is half of the anonymous counter id `poll-<id>-<key>`, so a duplicate
  // would merge two questions' answers. Option keys are unique per question
  // (checked by the schema).
  const file = readJson("lib/seed/py/dailyQuestions.json") as { items?: unknown[] };
  checks.push(
    validateContentArray(
      "lib/seed/py/dailyQuestions.json",
      Array.isArray(file.items) ? file.items : [],
      DailyQuestionSchema,
    ),
  );
}
{
  // C3 foot/hand sizes. Keyed by week: this file is edited a week at a time,
  // so the duplicate worth catching is "two entries for semana 24".
  try {
    const raw = readJson("lib/seed/limbSizes.json") as unknown[];
    checks.push(
      validateContentArray(
        "lib/seed/limbSizes.json",
        raw,
        LimbSizeSchema,
        (entry) => String(entry.week),
      ),
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    // Not created yet — the card falls back to the single "tamaño" tab.
  }
}
{
  // U7 comparison sizes. Keyed by week like the limb sizes, and for the same
  // reason: this file is edited a week at a time.
  try {
    const raw = readJson("lib/seed/comparisons.json") as unknown[];
    checks.push(
      validateContentArray(
        "lib/seed/comparisons.json",
        raw,
        ComparisonSchema,
        (entry) => String(entry.week),
      ),
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    // Not created yet — the hero falls back to the baby alone.
  }
}
{
  // C4 perspective bands. Keyed by the range itself, so two identical ranges
  // are a duplicate while a narrower override of a wider band is not.
  try {
    const raw = readJson("lib/seed/perspectives.json") as unknown[];
    checks.push(
      validateContentArray(
        "lib/seed/perspectives.json",
        raw,
        PerspectiveBandSchema,
        (band) => `${band.fromWeek}-${band.toWeek}`,
      ),
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    // Not created yet — the switcher does not render at all.
  }
}
{
  // C5 "de la obstetra" notes, keyed by week.
  try {
    const raw = readJson("lib/seed/obstetraNotes.json") as unknown[];
    checks.push(
      validateContentArray(
        "lib/seed/obstetraNotes.json",
        raw,
        ObstetraNoteSchema,
        (entry) => String(entry.week),
      ),
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    // Not created yet — the card does not render.
  }
}
{
  // K9/F3 insight sentences, keyed by template id. Every line here is copy a
  // medical reviewer signs off on before the card can render at all.
  try {
    const raw = readJson("lib/seed/insights.json") as unknown[];
    checks.push(
      validateContentArray("lib/seed/insights.json", raw, InsightTemplateSchema),
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    // Not created yet — the card does not render.
  }
}
{
  // E6 FAQ.
  try {
    const raw = readJson("lib/seed/faq.json") as unknown[];
    checks.push(validateContentArray("lib/seed/faq.json", raw, FaqEntrySchema));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    // Not created yet — the accordion renders nothing.
  }
}
{
  // D2 name picker. Keyed by the name itself — the same name twice is the
  // failure mode of a list that grows by pasting.
  try {
    const raw = readJson("lib/seed/names.json") as unknown[];
    checks.push(
      validateContentArray("lib/seed/names.json", raw, BabyNameSchema, (n) => n.name),
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    // Not created yet — the picker shows its empty state.
  }
}
{
  // D3 food lookup — validated the same way as everything else.
  try {
    const raw = readJson("lib/seed/food.json") as unknown[];
    checks.push(validateContentArray("lib/seed/food.json", raw, FoodEntrySchema));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    // food.json not created yet (pre-D3) — nothing to validate.
  }
}

{
  // K10 price guide — same pipeline as D3.
  const raw = readJson("lib/seed/prices.json") as unknown[];
  checks.push(validateContentArray("lib/seed/prices.json", raw, PriceEntrySchema));
}

{
  // D6 "Ejercicios" — schema-valid the same way as everything else, plus an
  // extra check no other collection needs: every step's `imageSrc` must be a
  // real file under public/assets/ejercicios/, UNLESS it carries
  // "placeholder" (the same substring `publishedOnly()` scans for) — those
  // entries validate and simply stay hidden until the file lands.
  const raw = readJson("lib/seed/ejercicios.json") as unknown[];
  const { valid, errors } = validateContentArray(
    "lib/seed/ejercicios.json",
    raw,
    ExerciseSchema,
  );
  const { existsSync } = await import("node:fs");
  for (const exercise of valid) {
    exercise.steps.forEach((step, stepIndex) => {
      if (step.imageSrc.toLowerCase().includes("placeholder")) return;
      const onDisk = repoRoot + "public" + step.imageSrc;
      if (!existsSync(onDisk)) {
        errors.push(
          `lib/seed/ejercicios.json — entrada #${exercise.id} — paso ${stepIndex + 1}: la imagen "${step.imageSrc}" no existe en public${step.imageSrc} — subí el archivo o volvé a poner "placeholder" en el nombre`,
        );
      }
    });
  }
  checks.push({ errors });
}

{
  // U3 "Recomendados" — curated free resources, keyed by id like the rest.
  const raw = readJson("lib/seed/recomendados.json") as unknown[];
  checks.push(
    validateContentArray("lib/seed/recomendados.json", raw, RecommendationSchema),
  );
}

// Extra guard for "timestamps computed at module load" (BUILD-PLAN G1): a
// seed .ts file should never call Date.now() to derive content dates —
// content dates belong in the JSON as fixed epoch-millisecond numbers.
{
  const { readdirSync } = await import("node:fs");
  const seedDir = repoRoot + "lib/seed/";
  const offenders: string[] = [];
  for (const name of readdirSync(seedDir)) {
    if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
    const contents = readFileSync(seedDir + name, "utf8")
      // Strip comments first so a line *describing* this rule (like the one
      // in this very file) doesn't trip it — only actual code counts.
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    if (/Date\.now\(\)|new Date\(\)/.test(contents)) {
      offenders.push(`lib/seed/${name}`);
    }
  }
  if (offenders.length > 0) {
    checks.push({
      errors: offenders.map(
        (file) =>
          `${file}: calcula una fecha con Date.now()/new Date() al cargar el módulo — las fechas de contenido tienen que ser un número fijo (epoch ms) en el JSON, no calcularse en código`,
      ),
    });
  }
}

// F22 — the review registry. Who may be named (reviewers.json), which exact
// texts each of them approved (approvals.json), and whether every `reviewedBy`
// a seed entry claims is backed by a current approval. A stale approval is a
// warning, not an error: the item already renders as unreviewed, and
// re-approving it is the clinician's job, not the build's.
{
  const reviewers = validateContentArray(
    "lib/seed/reviewers.json",
    readJson("lib/seed/reviewers.json") as unknown[],
    ReviewerSchema,
  );
  const approvals = validateContentArray(
    "lib/seed/approvals.json",
    readJson("lib/seed/approvals.json") as unknown[],
    ApprovalSchema,
    (entry) => entry.contentId,
  );
  checks.push({ errors: [...reviewers.errors, ...approvals.errors] });

  type Note = { week: number; note: string };
  type Template = { id: string; line: string; hint: string };
  type Food = {
    id: string;
    name: string;
    verdict: string;
    reason: string;
    detail?: string;
    reviewedBy?: string;
  };
  type Guide = { slug: string; html: string; reviewedBy?: string };
  type WeekText = { text: string };
  type WeekObservationRow = { week: number; observation: WeekText };
  type WeekStepsRow = { week: number; action: WeekText; question: WeekText; help: WeekText };
  const weekSteps = new Map(
    ((readJson("lib/seed/py/weekSteps.json") as { items?: WeekStepsRow[] }).items ?? []).map(
      (row) => [row.week, row],
    ),
  );
  const items: ReviewableItem[] = [
    // Wave 3 item 3.1: one reviewable unit per week, both halves together.
    ...((readJson("lib/seed/shared/weekObservations.json") as { items?: WeekObservationRow[] })
      .items ?? []).flatMap((row) => {
      const stepsRow = weekSteps.get(row.week);
      if (!stepsRow) return [];
      return [
        {
          contentId: weekSampleContentId(row.week),
          text: weekSampleClinicalText({
            observation: row.observation?.text ?? "",
            action: stepsRow.action?.text ?? "",
            question: stepsRow.question?.text ?? "",
            help: stepsRow.help?.text ?? "",
          }),
        },
      ];
    }),
    ...(readJson("lib/seed/obstetraNotes.json") as Note[]).map((n) => ({
      contentId: obstetraContentId(n.week),
      text: n.note,
    })),
    ...(readJson("lib/seed/insights.json") as Template[]).map((t) => ({
      contentId: insightContentId(t.id),
      text: insightClinicalText(t),
    })),
    ...(readJson("lib/seed/food.json") as Food[]).map((f) => ({
      contentId: foodContentId(f.id),
      text: foodClinicalText(f),
      claimedReviewer: f.reviewedBy,
    })),
    ...(readJson("lib/seed/articles.json") as Guide[]).map((a) => ({
      contentId: guiaContentId(a.slug),
      text: a.html,
      claimedReviewer: a.reviewedBy,
    })),
  ];
  const { errors, stale } = approvalProblems(
    { reviewers: reviewers.valid, approvals: approvals.valid },
    items,
  );
  checks.push({ errors });
  for (const line of stale) console.warn(`  ! revisión vencida — ${line}`);
}

// docs/CONTENT-COUNTRY-RULE.md — new content files go in lib/seed/shared/ or
// lib/seed/py/ as { "lang": "es-PY", "items": [...] }, never directly under
// lib/seed/ (the files already there are a frozen list in seedLayout.ts).
{
  const { readdirSync } = await import("node:fs");
  const listJson = (dir: string): string[] =>
    readdirSync(repoRoot + dir, { withFileTypes: true }).flatMap((entry) => {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) return listJson(rel);
      return entry.name.endsWith(".json") ? [rel] : [];
    });
  checks.push({ errors: seedLayoutProblems(listJson("lib/seed"), readJson) });
}

const allErrors = checks.flatMap((c) => c.errors);

if (allErrors.length > 0) {
  console.error(`\n✗ ${allErrors.length} problema(s) de contenido encontrados:\n`);
  for (const line of allErrors) {
    console.error(`  - ${line}`);
  }
  console.error("\nCorregí el archivo JSON indicado y volvé a correr `npm run validate:content`.\n");
  process.exit(1);
}

const totalEntries = checks.length;
console.log(`✓ Contenido válido (${totalEntries} archivo(s) revisados, sin errores).`);
