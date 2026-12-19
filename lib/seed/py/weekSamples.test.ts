import { describe, expect, it } from "vitest";

import {
  DRAFT_WEEK_SAMPLES,
  WEEK_SAMPLES_LANG,
  approvedWeekSample,
  hasPendingSource,
  weekSampleText,
  type WeekSample,
} from "./weekSamples";
import { contentHash, weekSampleContentId, type ApprovalRegistry } from "../../content/approvals";
import { WeekPartSchema, WeekSourceSchema } from "../../content/schemas";
import { REVIEW_REGISTRY } from "../approvals";

// Wave 3 item 3.1: the three sample weeks are drafts. Nothing reaches a user
// until the clinical reviewer signs the exact text of a week.

const REVIEWER = {
  id: "obstetra-prueba",
  name: "Obstetra de prueba",
  profession: "Obstetra",
};

function registryApproving(sample: WeekSample, text = weekSampleText(sample)): ApprovalRegistry {
  return {
    reviewers: [REVIEWER] as unknown as ApprovalRegistry["reviewers"],
    approvals: [
      {
        contentId: weekSampleContentId(sample.week),
        reviewerId: REVIEWER.id,
        reviewedAt: "2027-01-10",
        contentHash: contentHash(text),
      },
    ] as unknown as ApprovalRegistry["approvals"],
  };
}

/** The same week with every pending source replaced by a real-looking one. */
function withAllSources(sample: WeekSample): WeekSample {
  const fill = (part: WeekSample["observation"]) => ({
    ...part,
    sources: part.sources.map((source) =>
      "pending" in source
        ? {
            claim: source.claim,
            document: "Documento de prueba",
            publisher: "Prueba",
            url: "https://example.test/doc",
            readOn: "2027-01-01",
          }
        : source,
    ),
  });
  return {
    week: sample.week,
    observation: fill(sample.observation),
    action: fill(sample.action),
    question: fill(sample.question),
    help: fill(sample.help),
  };
}

describe("the sample weeks", () => {
  it("are exactly three, one early, one middle, one late, and both files are es-PY", () => {
    expect(DRAFT_WEEK_SAMPLES.map((sample) => sample.week)).toEqual([8, 20, 34]);
    expect(WEEK_SAMPLES_LANG).toEqual({ shared: "es-PY", py: "es-PY" });
  });

  it("each has an observation, an action, a question for the control and a way to help", () => {
    for (const sample of DRAFT_WEEK_SAMPLES) {
      for (const part of [sample.observation, sample.action, sample.question, sample.help]) {
        expect(WeekPartSchema.safeParse(part).success, `semana ${sample.week}`).toBe(true);
      }
      expect(sample.question.text, `semana ${sample.week}`).toMatch(/^Para llevar al control: «.+\?»$/);
    }
  });

  it("every observation states a fact, and every fact carries a source", () => {
    for (const sample of DRAFT_WEEK_SAMPLES) {
      expect(sample.observation.sources.length, `semana ${sample.week}`).toBeGreaterThan(0);
    }
  });

  it("no live registry approval exists for any of them, so all three are hidden", () => {
    for (const sample of DRAFT_WEEK_SAMPLES) {
      expect(
        REVIEW_REGISTRY.approvals.some((a) => a.contentId === weekSampleContentId(sample.week)),
      ).toBe(false);
      expect(approvedWeekSample(sample.week), `semana ${sample.week}`).toBeNull();
    }
  });

  it("the gate opens for a week whose sources are complete and whose exact text is approved", () => {
    const sample = DRAFT_WEEK_SAMPLES.find((s) => s.week === 20)!;
    expect(hasPendingSource(sample)).toBe(false);
    const shown = approvedWeekSample(20, registryApproving(sample));
    expect(shown?.sample.week).toBe(20);
    expect(shown?.review.reviewerName).toBe(REVIEWER.name);
  });

  it("an approval of an older text does not open it", () => {
    const sample = DRAFT_WEEK_SAMPLES.find((s) => s.week === 20)!;
    const registry = registryApproving(sample, weekSampleText(sample).replace("bebé", "niño"));
    expect(approvedWeekSample(20, registry)).toBeNull();
  });

  it("a week with a claim still marked [COMPLETAR: source] stays hidden even when approved", () => {
    for (const week of [8, 34]) {
      const sample = DRAFT_WEEK_SAMPLES.find((s) => s.week === week)!;
      expect(hasPendingSource(sample), `semana ${week}`).toBe(true);
      expect(approvedWeekSample(week, registryApproving(sample)), `semana ${week}`).toBeNull();
      // Opposite failure: once the source is filled in and that text approved, it opens.
      const filled = withAllSources(sample);
      expect(approvedWeekSample(week, registryApproving(filled), [filled])?.sample.week).toBe(week);
    }
  });

  it("an approval for one week does not open another", () => {
    const sample = DRAFT_WEEK_SAMPLES.find((s) => s.week === 20)!;
    expect(approvedWeekSample(8, registryApproving(sample))).toBeNull();
    expect(approvedWeekSample(34, registryApproving(sample))).toBeNull();
  });

  it("is warm and plain: voseo, no scolding imperatives, no doses, no emojis", () => {
    const text = DRAFT_WEEK_SAMPLES.map(weekSampleText).join(" ").toLowerCase();
    for (const banned of [
      "tenés que",
      "tienes",
      "debés",
      "deberías",
      "debe ",
      "no te olvides",
      "nunca",
      "prohibido",
      "dosis",
      " mg",
      "pastilla",
      "diagnóstico",
    ]) {
      expect(text.includes(banned), `contiene «${banned}»`).toBe(false);
    }
    expect(text).not.toMatch(/\p{Extended_Pictographic}/u);
  });

  it("the source schema refuses a claim with neither a source nor the pending marker", () => {
    expect(WeekSourceSchema.safeParse({ claim: "Una afirmación sin fuente." }).success).toBe(false);
    expect(
      WeekSourceSchema.safeParse({ claim: "Una afirmación sin fuente.", pending: "ya la busco" }).success,
    ).toBe(false);
    expect(
      WeekSourceSchema.safeParse({
        claim: "Una afirmación con fuente.",
        document: "Doc",
        publisher: "OMS",
        url: "no es una url",
        readOn: "2026-12-19",
      }).success,
    ).toBe(false);
  });
});
