import type { MetadataRoute } from "next";
import { getFlag } from "@/lib/server/flags";
import { ARTICLES } from "@/lib/seed/articles";
import { PUBLISHED_DIRECTORY } from "@/lib/seed/directory";
import { PUBLISHED_EVENTS } from "@/lib/seed/events";
import { PUBLISHED_RECOMENDADOS } from "@/lib/seed/recomendados";
import { contentSitemapPaths } from "@/lib/seo/sitemapContent";
import { siteGuideUrl } from "@/lib/siteLinks";

// Plan item 4.7: rebuilt at most hourly, so `/recomendados` comes back within
// the hour after its flag is switched on (the flag read is cached 60 s and
// falls back to its default, off, without a database).
export const revalidate = 3600;

// The app's own search surface. Week pages, guías with a site twin and the
// old /conoce landing are left out: embarazo.com.py is the indexable version
// of each (their canonicals point there — lib/siteLinks.ts), and /conoce
// 301s to the site. App-shell tool pages that only make sense with local
// on-device data (e.g. /herramientas/*) are excluded as well — they carry no
// organic-search value on their own.
const appUrl = process.env.NEXT_PUBLIC_APP_URL || "https://app.embarazo.com.py";

// Night run item 6: `/` and `/derechos` are not listed. Both sit behind the
// account gate (`isPublicAppPath`), so a crawler following them lands on a
// redirect to the sign-in screen. `/derechos` needs her own data for its
// leave-date calculator; making it public means changing `lib/auth/access.ts`,
// which is a separate decision.
// Plan item 4.7: `/directorio`, `/eventos` and `/recomendados` are listed only
// while they have something to show (`lib/seo/sitemapContent.ts`).
const CONTENT_ROUTE_META: Record<string, { changeFrequency: "weekly"; priority: number }> = {
  "/directorio": { changeFrequency: "weekly", priority: 0.6 },
  "/recomendados": { changeFrequency: "weekly", priority: 0.5 },
  "/eventos": { changeFrequency: "weekly", priority: 0.4 },
};

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const now = new Date();

  const contentRoutes: MetadataRoute.Sitemap = contentSitemapPaths({
    directory: PUBLISHED_DIRECTORY.length > 0,
    events: PUBLISHED_EVENTS.length > 0,
    recomendados: PUBLISHED_RECOMENDADOS.length > 0 && (await getFlag("recomendados")),
  }).map((path) => ({ url: `${appUrl}${path}`, lastModified: now, ...CONTENT_ROUTE_META[path] }));

  const staticRoutes: MetadataRoute.Sitemap = [
    { url: `${appUrl}/guias`, lastModified: now, changeFrequency: "weekly", priority: 0.8 },
    ...contentRoutes,
    // Public and useful from a search: emergency numbers and alarm signs.
    { url: `${appUrl}/emergencia`, lastModified: now, changeFrequency: "monthly", priority: 0.6 },
    { url: `${appUrl}/preguntas`, lastModified: now, changeFrequency: "monthly", priority: 0.5 },
    // Plan 4.2: public under /semana; ends on the week pages.
    { url: `${appUrl}/semana/calculadora`, lastModified: now, changeFrequency: "yearly", priority: 0.6 },
    { url: `${appUrl}/privacidad`, lastModified: now, changeFrequency: "yearly", priority: 0.2 },
    // Play requires this URL to be publicly reachable; it is also the one page
    // somebody may need to find from a search engine rather than from the app.
    { url: `${appUrl}/borrar-cuenta`, lastModified: now, changeFrequency: "yearly", priority: 0.2 },
    { url: `${appUrl}/terminos`, lastModified: now, changeFrequency: "yearly", priority: 0.2 },
  ];

  const articleRoutes: MetadataRoute.Sitemap = ARTICLES.filter(
    (a) => siteGuideUrl(a.slug) === null,
  ).map((a) => ({
    url: `${appUrl}/guias/${a.slug}`,
    lastModified: new Date(a.date),
    changeFrequency: "monthly",
    priority: 0.7,
  }));

  return [...staticRoutes, ...articleRoutes];
}
