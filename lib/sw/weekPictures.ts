import slots from "@/lib/realistic-image-slots.json";
import { MAX_WEEK, MIN_WEEK } from "@/lib/pregnancy";

/**
 * Plan item 1.1: pictures are no longer in the install precache, but the week
 * she is on and the next two must still open offline. These are the files the
 * week hero can ask for: the canonical render and every width and format of
 * its realistic replacement (`lib/realisticImages.ts`), because the browser
 * picks one from the srcset and the worker cannot know which.
 *
 * File names follow `public/assets/img/manifest.json`; `precacheBudget.test.ts`
 * checks that every file named here exists, so a manifest change cannot make
 * this list fetch 404s.
 */
export const WEEK_PICTURE_WIDTHS = [640, 1280] as const;
export const WEEK_PICTURE_FORMATS = ["avif", "webp"] as const;
/** The current week plus this many after it. */
export const WEEKS_AHEAD = 2;

export function weekPictureUrls(week: number): string[] {
  if (!Number.isInteger(week) || week < MIN_WEEK || week > MAX_WEEK) return [];
  const canonical = `/assets/semanas/bebe-${week}.webp`;
  const slug = (slots as Record<string, string>)[canonical];
  if (!slug) return [];
  const urls = [canonical];
  for (const width of WEEK_PICTURE_WIDTHS) {
    for (const format of WEEK_PICTURE_FORMATS) urls.push(`/assets/img/${slug}-${width}.${format}`);
  }
  return urls;
}

/** The current week's pictures and the next {@link WEEKS_AHEAD} weeks'. */
export function upcomingWeekPictureUrls(week: number | null): string[] {
  if (week === null) return [];
  const urls: string[] = [];
  for (let offset = 0; offset <= WEEKS_AHEAD; offset++) urls.push(...weekPictureUrls(week + offset));
  return urls;
}
