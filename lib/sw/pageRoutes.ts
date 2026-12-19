// The page routes the service worker precaches by URL.
//
// One list for two readers: `app/sw.ts` (bundled by Next) and the postbuild
// step `scripts/sw-page-revisions.mts` (plain Node), which hashes each of these
// pages' prerendered HTML for its revision. That is why this module imports
// nothing: Node runs it with --experimental-strip-types, which cannot resolve
// the app's extension-less imports or the `@/` alias. The week range and the
// article slugs are passed in by each caller.
//
// __SW_MANIFEST only contains build-time static assets (JS/CSS chunks,
// public/ files) — prerendered page ROUTES are served by the Next.js
// server per-request and are never added to it automatically, even
// though they're statically generated. List them explicitly so the app
// shell, all 42 /semana/[n] pages, and the guías are genuinely precached
// and available offline on first install (not just after a visit).
export const FIXED_PAGE_ROUTES: readonly string[] = [
  "/",
  "/guias",
  "/herramientas",
  "/herramientas/resumen",
  "/planeando",
  "/planeando/checklist",
  // D3 food lookup: explicitly precached like the weeks/guías so "¿Puedo
  // comer...?" works fully offline from first install, not just after a
  // visit — it's meant to be reachable with zero network, ever.
  "/herramientas/comer",
  // E6: the questions people ask before trusting an app with a pregnancy.
  // Needing signal to read the answer is a bad first impression.
  "/preguntas",
  // D2: the dental screen is pure reading with no state, and the place it is
  // most useful is a waiting room with no signal.
  "/herramientas/dental",
  // U3: the flag is runtime (useFlag), but the route itself is static and
  // renders its own honest empty state when the flag is off — precached
  // unconditionally like the other tool pages above.
  "/recomendados",
  // R0-2: README documents both of these as precached, but neither was
  // actually in this list. A phone that installs the app and goes offline
  // before ever opening them got the generic /offline fallback instead —
  // for /emergencia (SOS numbers, alarm signs, saved contacts) that is the
  // worst possible page to fail on.
  "/emergencia",
  "/derechos",
  // The same gap, one level down (docs/log/r0-2.md flagged it and left it for
  // a maintainer call): the two timers a woman reaches for when something may
  // be wrong, and the carné she hands over at the guardia. All three are
  // "use client" pages whose data is already on the phone (Dexie), so the only
  // thing standing between them and a cold, signal-less first open was this
  // list. Contracciones and Pataditas now carry their own alarm (preterm
  // contractions, 2 hours without 10 movements) — an alarm that only exists
  // with signal is not one.
  "/herramientas/contracciones",
  "/herramientas/pataditas",
  "/herramientas/carne",
  // KNOWN-ISSUES R0-2 (#10): the README listed these five as working offline
  // while only the three above were precached, so a phone that installed the
  // app and went offline before ever opening them got /offline. Decision, by
  // evidence rather than by wording: precache them. Each is a static
  // "use client" page with no server-side session, cookie or fetch in its
  // render (no getSession/cookies/headers/dynamic, no notFound/redirect), so
  // the HTML the install downloads is the same for everyone and carries no
  // account data; the data it shows is read from Dexie after hydration. The
  // account gate (components/AccountEntryGate.tsx) still decides who may see
  // that data: offline it admits only a device with a verified account
  // (`verifiedOfflineAccountId`), and anyone else gets its "unavailable"
  // panel, never the cached shell's contents. Nothing here matches
  // PRIVATE_NAVIGATION (admin|familia|cuenta|ajustes), whose pages render
  // somebody's account and stay NetworkOnly.
  "/herramientas/sintomas",
  "/herramientas/diario",
  "/herramientas/fotos",
  "/herramientas/peso",
  "/herramientas/checklist",
  // "Para conversar": fixed question cards plus a localStorage list of ids, a
  // static "use client" page with no session, cookie or fetch in its render.
  // Precached like dental, so it opens on a couch with no signal.
  "/herramientas/conversar",
  // Plan 4.3: her birth story is read and written like the diary, offline too.
  "/herramientas/historia",
  // Night run item 5: the "Mi semana" app shortcut opens /semana, which sends
  // her on to her current week from Dexie — offline too.
  "/semana",
];

/** Every precached page: the fixed list, each week page and each guía. */
export function pageRoutesFor(weeks: { min: number; max: number }, articleSlugs: readonly string[]): string[] {
  return [
    ...FIXED_PAGE_ROUTES,
    ...Array.from({ length: weeks.max - weeks.min + 1 }, (_, i) => `/semana/${weeks.min + i}`),
    ...articleSlugs.map((slug) => `/guias/${slug}`),
  ];
}
