import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  ArticleSchema,
  ComparisonSchema,
  DirectoryListingSchema,
  validateContentArray,
} from "@/lib/content/schemas";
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
    for (const file of ["articles.ts", "comparisons.ts", "directory.ts"]) {
      const source = readFileSync(join(process.cwd(), "lib", "seed", file), "utf8");
      const runtimeImports = source.split("\n").filter((line) => /^import (?!type )/.test(line));
      expect(runtimeImports.filter((line) => line.includes("content/schemas")), file).toEqual([]);
    }
  });
});
