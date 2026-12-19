import {
  WEEK_SOURCE_PENDING,
  WeekObservationSchema,
  WeekStepsSchema,
  validateContentArray,
  type WeekObservation,
  type WeekPart,
  type WeekSteps,
} from "../../content/schemas";
import {
  reviewFor,
  weekSampleClinicalText,
  weekSampleContentId,
  type ApprovalRegistry,
  type ShownReview,
} from "../../content/approvals";
import { REVIEW_REGISTRY } from "../approvals";
import { publishedOnly } from "../gate";
import rawObservations from "../shared/weekObservations.json";
import rawSteps from "./weekSteps.json";

// Wave 3 item 3.1 — "una semana distinta cada semana". Three sample weeks
// (8, 20, 34) to test tone with the owner and the clinical reviewer before
// weeks 4 to 13 are written.
//
// Per docs/CONTENT-COUNTRY-RULE.md each week is split in two entries with the
// same key: what she may notice (true in any country) in
// lib/seed/shared/weekObservations.json, and the action, the question for her
// control and the way someone can help (written for Paraguay: IPS, the puesto
// de salud) in lib/seed/py/weekSteps.json.
//
// **Hidden until signed.** A week renders only through `approvedWeekSample`,
// which needs a current approval of the whole week's exact text in
// lib/seed/approvals.json (content id `semana:<week>`). A week that still has
// a claim marked "[COMPLETAR: source]" never renders, approved or not: a
// signature does not replace a source. No screen calls this yet.

const observationFile = rawObservations as { lang: string; items: unknown[] };
const stepsFile = rawSteps as { lang: string; items: unknown[] };

const observations = validateContentArray(
  "lib/seed/shared/weekObservations.json",
  observationFile.items,
  WeekObservationSchema,
  (entry) => String(entry.week),
);
const steps = validateContentArray(
  "lib/seed/py/weekSteps.json",
  stepsFile.items,
  WeekStepsSchema,
  (entry) => String(entry.week),
);
const errors = [...observations.errors, ...steps.errors];
if (errors.length > 0) {
  throw new Error(`Contenido inválido en las semanas de muestra:\n${errors.join("\n")}`);
}

export const WEEK_SAMPLES_LANG = { shared: observationFile.lang, py: stepsFile.lang };

/** One week with its four parts, drafted, NOT necessarily approved. */
export interface WeekSample {
  week: number;
  observation: WeekPart;
  action: WeekPart;
  question: WeekPart;
  help: WeekPart;
}

function combine(
  observationList: readonly WeekObservation[],
  stepList: readonly WeekSteps[],
): WeekSample[] {
  const byWeek = new Map(stepList.map((entry) => [entry.week, entry]));
  return observationList.flatMap((entry) => {
    const weekSteps = byWeek.get(entry.week);
    if (!weekSteps) return [];
    return [
      {
        week: entry.week,
        observation: entry.observation,
        action: weekSteps.action,
        question: weekSteps.question,
        help: weekSteps.help,
      },
    ];
  });
}

/**
 * Every drafted sample week, for tests and review only. Never
 * render from this: render from `approvedWeekSample`.
 */
export const DRAFT_WEEK_SAMPLES: WeekSample[] = combine(
  publishedOnly(observations.valid),
  publishedOnly(steps.valid),
);

const PARTS = ["observation", "action", "question", "help"] as const;

/** True while any claim in the week still waits for a source. */
export function hasPendingSource(sample: WeekSample): boolean {
  return PARTS.some((part) =>
    sample[part].sources.some((source) => "pending" in source && source.pending === WEEK_SOURCE_PENDING),
  );
}

/** The text a reviewer signs for this week (the hash pins it). */
export function weekSampleText(sample: WeekSample): string {
  return weekSampleClinicalText({
    observation: sample.observation.text,
    action: sample.action.text,
    question: sample.question.text,
    help: sample.help.text,
  });
}

/**
 * The week to show, with the review that lets it render, or `null`: no draft
 * for that week, a claim still without its source, or no current approval of
 * the week's exact text by a registered reviewer.
 */
export function approvedWeekSample(
  week: number,
  registry: ApprovalRegistry = REVIEW_REGISTRY,
  drafts: readonly WeekSample[] = DRAFT_WEEK_SAMPLES,
): { sample: WeekSample; review: ShownReview } | null {
  const sample = drafts.find((entry) => entry.week === week);
  if (!sample || hasPendingSource(sample)) return null;
  const review = reviewFor(registry, weekSampleContentId(week), weekSampleText(sample));
  return review ? { sample, review } : null;
}
