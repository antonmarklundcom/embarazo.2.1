import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  ApprovalSchema,
  ArticleSchema,
  ComparisonSchema,
  DailyQuestionSchema,
  DirectoryListingSchema,
  ExerciseSchema,
  FoodEntrySchema,
  PerspectiveBandSchema,
  RecommendationSchema,
  ReviewerSchema,
  validateContentArray,
} from "@/lib/content/schemas";
import { REVIEW_REGISTRY } from "@/lib/seed/approvals";
import { EJERCICIOS } from "@/lib/seed/ejercicios";
import { FOOD } from "@/lib/seed/food";
import { PUBLISHED_PERSPECTIVES } from "@/lib/seed/perspectives";
import { PUBLISHED_DAILY_QUESTIONS } from "@/lib/seed/py/dailyQuestions";
import { RECOMENDADOS } from "@/lib/seed/recomendados";
import rawApprovals from "@/lib/seed/approvals.json";
import rawDailyQuestions from "@/lib/seed/py/dailyQuestions.json";
import rawEjercicios from "@/lib/seed/ejercicios.json";
import rawFood from "@/lib/seed/food.json";
import rawPerspectives from "@/lib/seed/perspectives.json";
import rawRecomendados from "@/lib/seed/recomendados.json";
import rawReviewers from "@/lib/seed/reviewers.json";
import { ARTICLES } from "@/lib/seed/articles";
import { COMPARISONS } from "@/lib/seed/comparisons";
import { PUBLISHED_DIRECTORY } from "@/lib/seed/directory";
import { publishedOnly } from "@/lib/seed/gate";
import rawArticles from "@/lib/seed/articles.json";
import rawComparisons from "@/lib/seed/comparisons.json";
import rawDirectory from "@/lib/seed/directory.json";

// Plan item 1.9 — the three seed modules ship plain typed JSON; validation
// moved to build time. These checks keep that move honest.

describe("seed content validated at build time", () => {
  it("every entry passes its schema", () => {
    expect(validateContentArray("articles", rawArticles as unknown[], ArticleSchema, (a) => a.slug).errors).toEqual([]);
    expect(validateContentArray("comparisons", rawComparisons as unknown[], ComparisonSchema, (c) => String(c.week)).errors).toEqual([]);
    expect(validateContentArray("directory", rawDirectory.listings as unknown[], DirectoryListingSchema).errors).toEqual([]);
  });

  // The typed JSON must be exactly the data the import-time validation used
  // to return, or something on screen changed.
  it("the modules export the same data the validated copy was", () => {
    expect(ARTICLES).toEqual(validateContentArray("articles", rawArticles as unknown[], ArticleSchema, (a) => a.slug).valid);
    expect(COMPARISONS).toEqual(validateContentArray("comparisons", rawComparisons as unknown[], ComparisonSchema, (c) => String(c.week)).valid);
    expect(PUBLISHED_DIRECTORY).toEqual(
      publishedOnly(validateContentArray("directory", rawDirectory.listings as unknown[], DirectoryListingSchema).valid),
    );
  });

  // The opposite failure: moving validation must not make it toothless. A
  // malformed entry is still refused, and `npm run build` runs the refusal.
  it("still refuses a malformed entry, and the build runs that check first", () => {
    const broken = [{ ...(rawArticles as Record<string, unknown>[])[0], slug: "" }];
    expect(validateContentArray("articles", broken, ArticleSchema, (a) => a.slug).errors.length).toBeGreaterThan(0);
    const { scripts } = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(scripts.prebuild).toContain("scripts/validate-content.mts");
    // The search index (PR 212) is built from content, so only from content
    // that has passed validation.
    const prebuild = scripts.prebuild ?? "";
    if (prebuild.includes("build-search-index")) {
      expect(prebuild.indexOf("validate-content")).toBeLessThan(prebuild.indexOf("build-search-index"));
    }
  });

  it("the modules no longer import the schema module at runtime", () => {
    for (const file of [...["articles.ts", "comparisons.ts", "directory.ts"], ...FIRST_SCREEN_MODULES]) {
      const source = readFileSync(join(process.cwd(), "lib", "seed", file), "utf8");
      const runtimeImports = source.split("\n").filter((line) => /^import (?!type )/.test(line));
      expect(runtimeImports.filter((line) => line.includes("content/schemas")), file).toEqual([]);
    }
  });
});

// The second round: the seed modules the first screen (Hoy and the layouts)
// loaded, found by searching its built chunks for `lib/seed/*.json`.
const FIRST_SCREEN_MODULES = ["py/dailyQuestions.ts", "perspectives.ts", "approvals.ts", "food.ts", "recomendados.ts", "ejercicios.ts"];

describe("the first screen's seed modules, validated at build time", () => {
  const cases = [
    ["dailyQuestions", rawDailyQuestions.items, DailyQuestionSchema],
    ["perspectives", rawPerspectives, PerspectiveBandSchema],
    ["reviewers", rawReviewers, ReviewerSchema],
    ["approvals", rawApprovals, ApprovalSchema],
    ["food", rawFood, FoodEntrySchema],
    ["recomendados", rawRecomendados, RecommendationSchema],
    ["ejercicios", rawEjercicios, ExerciseSchema],
  ] as const;

  it("every entry passes its schema", () => {
    for (const [name, raw, schema] of cases) {
      expect(validateContentArray(name, raw as unknown[], schema as never).errors, name).toEqual([]);
    }
  });

  it("the modules export the same data the validated copy was", () => {
    const valid = (raw: unknown, schema: unknown) => validateContentArray("x", raw as unknown[], schema as never).valid;
    expect(PUBLISHED_DAILY_QUESTIONS).toEqual(publishedOnly(valid(rawDailyQuestions.items, DailyQuestionSchema)));
    expect(PUBLISHED_PERSPECTIVES).toEqual(publishedOnly(valid(rawPerspectives, PerspectiveBandSchema)));
    expect(REVIEW_REGISTRY).toEqual({ reviewers: valid(rawReviewers, ReviewerSchema), approvals: valid(rawApprovals, ApprovalSchema) });
    expect(FOOD).toEqual(valid(rawFood, FoodEntrySchema));
    expect(RECOMENDADOS).toEqual(valid(rawRecomendados, RecommendationSchema));
    expect(EJERCICIOS).toEqual(valid(rawEjercicios, ExerciseSchema));
  });

  it("validate:content checks each of their files", () => {
    const script = readFileSync(join(process.cwd(), "scripts", "validate-content.mts"), "utf8");
    for (const file of ["py/dailyQuestions", "perspectives", "reviewers", "approvals", "food", "recomendados", "ejercicios"]) {
      expect(script, file).toContain(`lib/seed/${file}.json`);
    }
  });
});
