import type { Article } from "../types";
import rawArticles from "./articles.json";

// 8 genuinely Paraguay-specific guías in es-PY voseo (build spec §5).
// reviewedBy is informational seed metadata; the visible byline on the page
// uses NEXT_PUBLIC_MEDICAL_REVIEWER via <MedicalReviewByline>.
//
// G1 content ops: content lives in articles.json so it can be edited without
// touching TypeScript. Plan item 1.9: it is validated at BUILD time only —
// `npm run validate:content` (run by `prebuild`, so `npm run build` fails on a
// malformed entry, naming the file and the entry) and
// `lib/seed/seedContent.test.ts`. It used to be validated here, at import,
// which shipped the schema module and zod to every phone to re-prove what the
// build had already proved. The schema returns the entries unchanged, so the
// typed JSON is the same data the validated copy was (the test checks).
export const ARTICLES = rawArticles as Article[];

export function getArticleBySlug(slug: string): Article | undefined {
  return ARTICLES.find((a) => a.slug === slug);
}
