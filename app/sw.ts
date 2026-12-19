import { defaultCache } from "@serwist/next/worker";
import type { PrecacheEntry, SerwistGlobalConfig } from "serwist";
import { Serwist, CacheFirst, ExpirationPlugin, NetworkFirst, NetworkOnly } from "serwist";
import { MIN_WEEK, MAX_WEEK, getCurrentWeek } from "@/lib/pregnancy";
// K11: the *index*, not the articles — the service worker needs eight slugs
// to precache, and importing the loader put every article body and zod into
// the worker bundle, which every user downloads.
import { ARTICLE_INDEX } from "@/lib/articles/loadIndex";
// PR-5b — the two sentences push learned to write. Pure, and unit-tested in
// lib/push/sentences.test.ts, because a service worker is the hardest place in
// the app to assert anything about.
import { composeAllowedNotification } from "@/lib/push/compose";
import { readNotificationPolicy } from "@/lib/push/notificationPolicy";
import { repairPrecache } from "@/lib/sw/repair";
import { revisionedPages } from "@/lib/sw/pageRevision";
import { upcomingWeekPictureUrls } from "@/lib/sw/weekPictures";
import {
  PUSH_TEST_CACHE,
  PUSH_TEST_KEY,
  PUSH_TEST_NOTICE,
  isFreshPushTest,
} from "@/lib/push/testNotice";

// Service worker (build spec §9). Compiled from app/sw.ts → public/sw.js.
declare global {
  interface WorkerGlobalScope extends SerwistGlobalConfig {
    __SW_MANIFEST: (PrecacheEntry | string)[] | undefined;
  }
}

declare const self: ServiceWorkerGlobalScope;

// __SW_MANIFEST only contains build-time static assets (JS/CSS chunks,
// public/ files) — prerendered page ROUTES are served by the Next.js
// server per-request and are never added to it automatically, even
// though they're statically generated. List them explicitly so the app
// shell, all 42 /semana/[n] pages, and the guías are genuinely precached
// and available offline on first install (not just after a visit).
const pageRoutes: string[] = [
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
  // Night run item 5: the "Mi semana" app shortcut opens /semana, which sends
  // her on to her current week from Dexie — offline too.
  "/semana",
  ...Array.from(
    { length: MAX_WEEK - MIN_WEEK + 1 },
    (_, i) => `/semana/${MIN_WEEK + i}`,
  ),
  ...ARTICLE_INDEX.map((a) => `/guias/${a.slug}`),
];

// ---------------------------------------------------------------------------
// K14 — what the cache is not allowed to hold
// ---------------------------------------------------------------------------
//
// `defaultCache` from @serwist/next contains a same-origin `NetworkFirst` rule
// for `/api/*` and another for document navigations. Both are right for the
// content this app is mostly made of and both were **wrong** for anything
// carrying a session: a companion's snapshot, a photo index, an admin page.
// They were being written to the `apis` and `pages` caches, which meant K2's
// central promise — "revoking a companion cuts everything instantly" — was
// true of the server and false of the phone. Revoke access, go offline, reload:
// the last good answer came straight back out of the cache, with the week, the
// due date and the baby's name in it.
//
// So: two `NetworkOnly` rules, and they sit **before** `...defaultCache`,
// because Serwist takes the first matching rule and `defaultCache`'s
// same-origin patterns would otherwise claim these first.
//
// Offline is not a regression here. A NetworkOnly navigation that cannot reach
// the network falls through to the `/offline` fallback below, which is the
// honest answer: this screen needs the server, and there is nothing safe to
// show without it.
//
// `lib/invariants/swCache.test.ts` reads these constants back out of this
// file. Since plan item 1.5 it asserts the default: every API route outside
// PUBLIC_API is NetworkOnly, and no route in PUBLIC_API reads a session.

/**
 * API paths whose response is scoped to whoever is signed in.
 *
 * `push` is here on the rule rather than on a judgement call: its GET returns
 * only the public VAPID key, which is the same for everyone, but its POST
 * links a subscription to a session and the rule this file enforces is "reads
 * a session → never cached". A route whose exemption depends on somebody
 * re-deriving that argument is a route that leaks the day the handler grows.
 * There is nothing to lose — nothing about subscribing works offline anyway.
 */
export const SESSION_BEARING_API =
  /^\/api\/v1\/(sync|sharing|photos|auth-status|ai|push|mis-preguntas)(\/|$)/;

/**
 * Plan item 1.5 — the only `/api/v1/` answers the worker may keep.
 *
 * Private by default: every other `/api/v1/` request is NetworkOnly, so a new
 * route that reads the session is never cached across accounts while somebody
 * remembers to add it to `SESSION_BEARING_API` above (which stays, as the named
 * record of the routes known to be private). Each path here is the same for
 * everyone and carries nothing about the person asking: the feature flags,
 * the placements, the directory, the public questions and a daily poll's
 * results (`GET /api/v1/poll/<questionId>`). Widening this list is a privacy
 * decision; `lib/invariants/swCache.test.ts` pins it.
 */
export const PUBLIC_API =
  /^\/api\/v1\/(flags|placements|directory|preguntas|poll\/[^/]+)$/;

/**
 * Pages that render somebody's account, family or admin panel.
 *
 * Matched on the **pathname alone**, deliberately. In an App Router app a
 * "navigation" is usually not a document request at all — tapping a link sends
 * an `RSC: 1` fetch, which `defaultCache` files under `pages-rsc` (and
 * `pages-rsc-prefetch` when the router prefetches on hover). A rule that only
 * caught `request.destination === "document"` would leave the common case —
 * in-app navigation to /familia — cached exactly as before. Nothing under these
 * paths is a static asset (those live under `/_next/`), so there is nothing
 * this over-matches.
 */
export const PRIVATE_NAVIGATION = /^\/(admin|familia|cuenta|ajustes)(\/|$)/;

// The build's precache list. Referenced exactly once: the bundler injects it at
// this one spot and refuses a second `self.__SW_MANIFEST`.
const BUILD_MANIFEST = self.__SW_MANIFEST ?? [];

// Plan item 1.1 — pictures are cached when first seen, not at install.
// `next.config.ts` keeps `public/assets/**`, the screenshots and the -og.jpg
// cards out of the precache (they were 15 of the 18 MB a phone downloaded on
// install). Both picture caches are bounded so a month of browsing the guías
// cannot grow without limit on a 16 GB phone.
const DAY_SECONDS = 24 * 60 * 60;
const weekPictures = new CacheFirst({
  cacheName: "mibebe-semanas",
  plugins: [new ExpirationPlugin({ maxEntries: 60, maxAgeSeconds: 60 * DAY_SECONDS, purgeOnQuotaError: true })],
});
const assetPictures = new CacheFirst({
  cacheName: "mibebe-assets",
  plugins: [new ExpirationPlugin({ maxEntries: 200, maxAgeSeconds: 30 * DAY_SECONDS, purgeOnQuotaError: true })],
});

// Network first, so after a deploy she searches the index that matches the
// pages (a withdrawn guide is not findable); the kept copy only when offline.
const searchIndex = new NetworkFirst({
  cacheName: "mibebe-busqueda",
  networkTimeoutSeconds: 3,
  plugins: [new ExpirationPlugin({ maxEntries: 1, purgeOnQuotaError: true })],
});

const serwist = new Serwist({
  // Pages carry a per-build revision (lib/sw/pageRevision.ts). Bare URLs were
  // never refreshed after the first install, so a phone kept HTML whose chunks
  // the next deploy had deleted and the app stopped loading.
  precacheEntries: [...BUILD_MANIFEST, ...revisionedPages(pageRoutes, BUILD_MANIFEST)],
  // Plan item 1.4 — calm updates. A new worker installs and then WAITS while
  // an older one controls an open tab; `components/UpdateToast.tsx` offers
  // "Hay una versión nueva · Actualizar", and only her tap sends the
  // `SKIP_WAITING` message (Serwist handles it when this is false; /reparar
  // sends the same message). Otherwise it takes over at the next cold start,
  // when no tab is left. It used to take over mid-session, under a page whose
  // JavaScript belonged to the previous build.
  skipWaiting: false,
  // Still claims tabs when it activates: on a first install, so the page that
  // installed it works offline at once; after her tap, so every tab moves to
  // the new worker together.
  clientsClaim: true,
  navigationPreload: true,
  runtimeCaching: [
    // Recovery must never replay an older repair script from a runtime cache.
    { matcher: ({ url, sameOrigin }) => sameOrigin && url.pathname === "/reparar", handler: new NetworkOnly() },
    // A3, widened by K14: /api/v1/sync is never cached, in either direction —
    // a cached pull would replay stale records over newer local ones, and a
    // cached push response would clear a dirty flag for a write the server
    // never got. Every other session-bearing route is here for the reason
    // above the constant: a cached copy outlives the access that produced it.
    {
      matcher: ({ url }) => SESSION_BEARING_API.test(url.pathname),
      handler: new NetworkOnly(),
    },
    // K14: and the pages that render those answers. A cached /familia is a
    // cached list of who can see this pregnancy.
    {
      matcher: ({ url, sameOrigin }) =>
        sameOrigin && PRIVATE_NAVIGATION.test(url.pathname),
      handler: new NetworkOnly(),
    },
    // K4 photo restore downloads a bump or carné photo straight from the
    // bucket, through a presigned GET (`lib/photos/client.ts`). That request is
    // cross-origin, and `defaultCache` ends in a catch-all `!sameOrigin`
    // NetworkFirst rule writing to a cache called `cross-origin` — so without
    // this rule every restored photo was also parked in the Cache API, where
    // sign-out and account deletion never looked. A presigned URL is by
    // definition one private object behind a short-lived capability; there is
    // nothing about it a cache should keep. Matched on the signature parameter
    // rather than on the bucket's origin because the origin is server-only
    // configuration (PHOTO_STORAGE_ENDPOINT) this worker is never built with.
    {
      matcher: ({ url, sameOrigin }) =>
        !sameOrigin && url.searchParams.has("X-Amz-Signature"),
      handler: new NetworkOnly(),
    },
    // Plan item 1.5: private by default. Any same-origin `/api/v1/` request
    // outside PUBLIC_API is NetworkOnly, so it can never reach the public rule
    // below or `defaultCache`'s NetworkFirst `apis` cache. A route added
    // tomorrow is private until somebody decides otherwise.
    {
      matcher: ({ url, sameOrigin }) =>
        sameOrigin && url.pathname.startsWith("/api/v1/") && !PUBLIC_API.test(url.pathname),
      handler: new NetworkOnly(),
    },
    // Network-first with cached fallback for the public read APIs (spec §9).
    //
    // K20 put `/api/v1/preguntas` here rather than leaving it to
    // `defaultCache`, for the reason /preguntas exists at all: the questions
    // women ask about privacy and about their rights are the ones they read
    // before trusting the app, often on a bus. Note the sibling it is NOT:
    // `/api/v1/mis-preguntas` reads the session and is covered by the
    // NetworkOnly rule above — which is the whole reason the two are separate
    // paths.
    //
    // I5/U1: the feature flags are here because `useFlag` must never blank a
    // render, so an offline device wants its last known answer rather than a
    // failed fetch falling back to the default and hiding a rail it had
    // yesterday. Plan item 1.5 adds a daily poll's results, which used to fall
    // through to `defaultCache` and are the same for everyone.
    {
      matcher: ({ url, sameOrigin }) => sameOrigin && PUBLIC_API.test(url.pathname),
      handler: new NetworkFirst({
        cacheName: "mibebe-api",
        networkTimeoutSeconds: 5,
      }),
    },
    // K11 (G3): the weekly hero renders.
    //
    // NOT precached, and that is a fact about the repo rather than a decision:
    // `public/assets/semanas/` is empty today — the founder has not added the
    // renders yet (REDESIGN-PLAN.md §4), and `WeekHeroImage` falls back to the
    // week number. Listing `bebe-12.webp` in `precacheEntries` now would make
    // every install fetch a 404, and a precache entry that 404s fails the
    // whole install — taking the app's offline mode with it.
    //
    // A runtime rule costs nothing while the directory is empty and starts
    // working the day the images land: the week she is on is the screen she
    // opens daily, so the second visit is already offline-capable. CacheFirst
    // because `bebe-24.webp` is immutable content at a versioned-by-meaning
    // URL — if the render changes, it is a different week.
    {
      // U7 widened this to the comparison objects, which are the same kind of
      // asset for the same reason: `mandioca.webp` is immutable content at a
      // versioned-by-meaning URL, and one file serves every week that names it.
      matcher: ({ url, sameOrigin }) =>
        sameOrigin &&
        (/^\/assets\/semanas\/bebe-\d+\.webp$/.test(url.pathname) ||
          /^\/assets\/comparaciones\/[a-z0-9-]+\.webp$/.test(url.pathname)),
      handler: weekPictures,
    },
    // Plan item 4.4: the offline search index. Not in the install precache;
    // kept the first time she opens search, fetched fresh when online and
    // served from the phone when not. It is one static file, the
    // same for everyone; her query never reaches the network.
    {
      matcher: ({ url, sameOrigin }) => sameOrigin && url.pathname === "/search-index.json",
      handler: searchIndex,
    },
    // Plan item 1.1: every other picture under /assets (the realistic renders
    // in /assets/img, exercises, articles) — cached the first time it is
    // shown instead of at install. Same immutable-content argument as above.
    {
      matcher: ({ url, sameOrigin }) => sameOrigin && url.pathname.startsWith("/assets/"),
      handler: assetPictures,
    },
    ...defaultCache,
  ],
  // Offline fallback (build spec §9): any navigation that isn't precached
  // and can't reach the network lands on /offline instead of a browser
  // error page. /offline itself is precached automatically (app shell).
  fallbacks: {
    entries: [
      {
        url: "/offline",
        matcher: ({ request }) => request.destination === "document",
      },
    ],
  },
});

// The recovery page is a plain response and cannot import app code. Its
// message is acknowledged only after a complete safe offline copy is ready.
let repairTask: Promise<void> | undefined;
const repairPorts = new Set<MessagePort>();
self.addEventListener("message", (event: ExtendableMessageEvent) => {
  if (event.data?.type !== "MIBEBE_REPAIR_PRECACHE" || !event.ports[0]) return;
  const source = event.source;
  if (!source || !("url" in source) || new URL(source.url).origin !== self.location.origin ||
      new URL(source.url).pathname !== "/reparar") return;
  const port = event.ports[0];
  repairPorts.add(port);
  port.postMessage({ type: "MIBEBE_REPAIR_PROGRESS", done: 0, total: serwist.getUrlsToPrecacheKeys().size });
  event.waitUntil((async () => {
    try {
      if (!repairTask) {
        repairTask = repairPrecache({
          storage: caches, cacheName: serwist.precacheStrategy.cacheName,
          entries: serwist.getUrlsToPrecacheKeys(), pages: new Set(pageRoutes),
          fetcher: self.fetch.bind(self),
          integrityForKey: key => serwist.getIntegrityForPrecacheKey(key),
          progress: (done, total) => { for (const listener of repairPorts) { try { listener.postMessage({ type: "MIBEBE_REPAIR_PROGRESS", done, total }); } catch { repairPorts.delete(listener); } } },
        }).finally(() => { repairTask = undefined; });
      }
      await repairTask;
      port.postMessage({ type: "MIBEBE_REPAIR_COMPLETE" });
    } catch {
      port.postMessage({ type: "MIBEBE_REPAIR_FAILED" });
    } finally { repairPorts.delete(port); }
  })());
});

// ---------------------------------------------------------------------------
// Plan item 1.1 — this week's picture and the next two stay offline
// ---------------------------------------------------------------------------
//
// With pictures out of the install, the week she is on would only be offline
// after she had opened it online. So while the app is in use (any same-origin
// request this worker sees), the worker reads her week from Dexie and puts
// that week's pictures and the next two weeks' into the picture caches, through
// the same strategies the page uses, so the expiration limits count them and a
// cached file is not downloaded again.
//
// `indexedDB.databases()` first: `indexedDB.open("mibebe")` on a phone that has
// not onboarded yet would create an empty database ahead of Dexie. A browser
// without `databases()` simply keeps the old behaviour of "seen once online".
// Short, because an attempt that ran mid-onboarding (no week yet) must not
// hold off the one right after it; each attempt is one small IndexedDB read.
const WARM_RETRY_MS = 2_000;
const WARM_REFRESH_MS = 6 * 60 * 60 * 1000;
let lastWarmAttempt = 0;
let warmedWeek: { week: number; at: number } | null = null;
let warming: Promise<void> | null = null;

async function currentWeekForWarm(): Promise<number | null> {
  if (typeof indexedDB.databases !== "function") return null;
  const names = (await indexedDB.databases()).map((db) => db.name);
  if (!names.includes("mibebe")) return null;
  const { week, birthDate } = await readLocalReminderState();
  return birthDate === null ? week : null;
}

async function warmWeekPictures(event: ExtendableEvent): Promise<void> {
  const week = await currentWeekForWarm();
  if (week === null) return;
  const now = Date.now();
  if (warmedWeek && warmedWeek.week === week && now - warmedWeek.at < WARM_REFRESH_MS) return;
  // Not the FetchEvent itself: Serwist's StrategyHandler answers ANY request
  // handled under a navigation FetchEvent with that navigation's preload
  // response, so the pictures failed with "no-response" or, worse, were
  // stored as the page's HTML. Only the lifetime extension is borrowed.
  const lifetime = { waitUntil: (promise: Promise<unknown>) => event.waitUntil(promise) } as unknown as ExtendableEvent;
  let complete = true;
  for (const url of upcomingWeekPictureUrls(week)) {
    const strategy = url.startsWith("/assets/semanas/") ? weekPictures : assetPictures;
    try {
      await strategy.handle({ request: new Request(url), event: lifetime });
    } catch {
      // Offline or a missing file: try again on a later request.
      complete = false;
    }
  }
  if (complete) warmedWeek = { week, at: now };
}

self.addEventListener("fetch", (event: FetchEvent) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/assets/") || url.pathname.startsWith("/_next/static/")) return;
  const now = Date.now();
  if (warming || now - lastWarmAttempt < WARM_RETRY_MS) return;
  lastWarmAttempt = now;
  warming = warmWeekPictures(event).catch(() => undefined).finally(() => { warming = null; });
  event.waitUntil(warming);
});

// And once when this worker activates. On a first install the page may have
// finished all its requests before the worker took control, and then no
// request would reach it until the next tap or app open. Activation waits for
// this at most ACTIVATE_WARM_MAX_MS; whatever is left is retried on the next
// request.
const ACTIVATE_WARM_MAX_MS = 5_000;
self.addEventListener("activate", (event: ExtendableEvent) => {
  if (warming) return;
  lastWarmAttempt = Date.now();
  warming = warmWeekPictures(event).catch(() => undefined).finally(() => { warming = null; });
  event.waitUntil(Promise.race([warming, new Promise((resolve) => setTimeout(resolve, ACTIVATE_WARM_MAX_MS))]));
});

// After the warm-up listener, on purpose: in Chromium a `fetch` listener added
// after Serwist's never ran (checked with console output from the worker:
// "early" logged for every request, "late" for none), so the order matters.
serwist.addEventListeners();

// ---------------------------------------------------------------------------
// BUILD-PLAN B5 — push, composed on the device
// ---------------------------------------------------------------------------
//
// The server sends a poke with NO BODY. Everything the notification says is
// written here, from IndexedDB, on the phone. That is what lets prenatal
// reminders exist at all without the server reading `syncRecords.payload`
// (ARCHITECTURE.md §4.3): it knows a time and a category, never an
// appointment, a week or a name.
//
// `userVisibleOnly: true` means we MUST show something for every push we
// receive. So the fallbacks below are not decoration — a push that resolved to
// nothing would be a browser-generated "This site has been updated in the
// background" notice, which is worse than anything we would write ourselves.

const NOTIFICATION_TAG = "mibebe-recordatorio";

/**
 * PR-5b — how recent a cheer has to be for a poke to be about it.
 *
 * The poke carries no body (see `scheduleCheerPoke`), so the service worker
 * works out what it is for the way it works out everything else: by looking at
 * local state. A cheer that arrived in the last few minutes is what a
 * `mimos` poke is; anything older is a cheer she has already had a poke about.
 *
 * Generous rather than tight, because the gap between the cheer and the poke
 * is one dispatch interval, and the failure mode of being too tight — a mimo
 * poke that resolves to a weekly tip — is the notification saying the wrong
 * true thing.
 */
const CHEER_WINDOW_MS = 30 * 60 * 1000;

interface LocalReminderState {
  /** The mamá's own next control, if she has one. */
  nextAppointment: number | null;
  /** K8 — whether this device asked to be reminded of somebody else's. */
  companionReminder: boolean;
  /** PR-5b — her gestational week, for the weekly tip. Null when unknown. */
  week: number | null;
  /** Growth plan item 9 (G3) — the baby's birth date, once recorded. */
  birthDate: number | null;
}

/** Read what the notification needs straight from Dexie's object store. */
async function readLocalReminderState(): Promise<LocalReminderState> {
  return new Promise((resolve) => {
    let settled = false;
    const NOTHING: LocalReminderState = {
      nextAppointment: null,
      companionReminder: false,
      week: null,
      birthDate: null,
    };
    const done = (value: LocalReminderState) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };

    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open("mibebe");
    } catch {
      return done(NOTHING);
    }

    request.onerror = () => done(NOTHING);
    request.onsuccess = () => {
      const database = request.result;
      // F21: this connection used to stay open for as long as the worker
      // lived (~30 s after a push in Chrome), and an open connection that
      // ignores `versionchange` blocks deleteDatabase and every schema
      // upgrade. "Borrar todos mis datos" and the account-deletion wipe waited
      // on it. Close it as soon as the read is over, and yield at once if a
      // page asks to delete or upgrade meanwhile.
      database.onversionchange = () => database.close();
      const finish = (value: LocalReminderState) => {
        try {
          database.close();
        } catch {
          // Already closed by onversionchange.
        }
        done(value);
      };
      try {
        // Both stores in one transaction: two sequential ones would be two
        // chances for the push event to be killed halfway through.
        const tx = database.transaction(["profile", "pregnancy"], "readonly");
        const profiles = tx.objectStore("profile").getAll();
        const pregnancies = tx.objectStore("pregnancy").getAll();
        tx.oncomplete = () => {
          const rows = (profiles.result ?? []) as {
            nextAppointment?: number;
            companionReminder?: boolean;
            deletedAt?: number | null;
          }[];
          const live = rows.find((row) => !row.deletedAt);
          const pregnancy = ((pregnancies.result ?? []) as {
            lmpDate?: number;
            birthDate?: number;
            deletedAt?: number | null;
          }[]).find((row) => !row.deletedAt);
          finish({
            nextAppointment:
              typeof live?.nextAppointment === "number"
                ? live.nextAppointment
                : null,
            companionReminder: live?.companionReminder === true,
            week:
              typeof pregnancy?.lmpDate === "number"
                ? getCurrentWeek(pregnancy.lmpDate)
                : null,
            birthDate:
              typeof pregnancy?.birthDate === "number" ? pregnancy.birthDate : null,
          });
        };
        tx.onerror = () => finish(NOTHING);
        tx.onabort = () => finish(NOTHING);
      } catch {
        finish(NOTHING);
      }
    };
  });
}

/**
 * K8 — the control of the pregnancy this device is *accompanying*.
 *
 * Fetched live at push time rather than read from a local copy, and that is
 * the design: K2 keeps no cached companion view precisely so that revoking a
 * companion cuts everything instantly. A revoked companion's phone therefore
 * gets nothing back here and falls through to the generic line, which is the
 * correct outcome. Offline lands in the same place — this is a poke that has
 * to show *something*, not a screen.
 */
async function readCompanionAppointment(): Promise<number | null> {
  try {
    const res = await fetch("/api/v1/sharing", {
      credentials: "include",
      cache: "no-store",
    });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      views?: {
        role?: string;
        snapshot?: { nextAppointmentAt?: number | null } | null;
      }[];
    };
    const companion = (body.views ?? []).find((view) => view.role !== "owner");
    const at = companion?.snapshot?.nextAppointmentAt;
    return typeof at === "number" ? at : null;
  } catch {
    return null;
  }
}

/**
 * PR-5b — the cheer somebody just sent, if there is one.
 *
 * The poke that a cheer produces carries no body, exactly like every other
 * poke in this app, so the device works out what it is for by looking at local
 * state — here, the owner's own view, which already lists her cheers.
 *
 * The freshness window is what makes this unambiguous rather than clever: a
 * `mimos` poke is enqueued the moment a cheer is stored, so the only cheer
 * that can be minutes old when a poke lands is the one it is about. An older
 * unseen cheer is one she has already been poked about and has chosen not to
 * open, and poking her again about it would be nagging.
 */
async function readFreshCheer(now: number): Promise<string | null> {
  try {
    const res = await fetch("/api/v1/sharing", {
      credentials: "include",
      cache: "no-store",
    });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      views?: {
        role?: string;
        cheers?: { cheerId?: string; createdAt?: number; seenAt?: number | null }[];
      }[];
    };
    const owner = (body.views ?? []).find((view) => view.role === "owner");
    const fresh = (owner?.cheers ?? []).find(
      (cheer) =>
        !cheer.seenAt &&
        typeof cheer.createdAt === "number" &&
        now - cheer.createdAt < CHEER_WINDOW_MS &&
        cheer.createdAt <= now,
    );
    return fresh?.cheerId ?? null;
  } catch {
    return null;
  }
}

/**
 * Owner acceptance — a poke she asked for from "Probar avisos".
 *
 * The settings screen leaves a timestamp in its own small cache just before
 * requesting the test; the first push after that is the test. The marker is
 * consumed here either way, so it can never relabel a later real reminder.
 */
async function consumePushTestMarker(now: number): Promise<boolean> {
  try {
    const cache = await caches.open(PUSH_TEST_CACHE);
    const marker = await cache.match(PUSH_TEST_KEY);
    if (!marker) return false;
    await cache.delete(PUSH_TEST_KEY);
    return isFreshPushTest(Number(await marker.text()), now);
  } catch {
    return false;
  }
}

async function composeNotification(): Promise<{ title: string; body: string; url?: string }> {
  const now = Date.now();
  if (await consumePushTestMarker(now)) return { ...PUSH_TEST_NOTICE };
  const categories = await readNotificationPolicy();
  // With no pregnancy-related opt-in, do not even open the health-data
  // stores. Mimos/avisos can compose from their allowed live/generic source.
  const local = categories.includes("recordatorios") || categories.includes("consejos")
    ? await readLocalReminderState()
    : { nextAppointment: null, companionReminder: false, week: null, birthDate: null };
  return composeAllowedNotification(local, categories, now,
    readCompanionAppointment, () => readFreshCheer(now));
}

self.addEventListener("push", (event) => {
  event.waitUntil(
    (async () => {
      const { title, body, url } = await composeNotification();
      await self.registration.showNotification(title, {
        body,
        icon: "/icons/icon-192.png",
        badge: "/icons/icon-192.png",
        // Replace rather than stack: two identical reminders on a lock screen
        // read as a bug. (`renotify` is deliberately not set — it is absent
        // from lib.dom's NotificationOptions, and its default of false is what
        // we want anyway.)
        tag: NOTIFICATION_TAG,
        data: { url: url ?? "/" },
      });
    })(),
  );
});

// ---------------------------------------------------------------------------
// pushsubscriptionchange — the push service replaced our subscription
// ---------------------------------------------------------------------------
//
// Chrome/FCM rotate subscriptions now and then (and invalidate them after a
// long idle). Nothing tells the page — it may not even be open — so without
// this, the server keeps poking an endpoint that is gone and reminders stop
// until she next opens the app and `refreshWeeklyTips` re-posts. The worker is
// the only part that is alive at that moment, so it tells the server which
// endpoint became which (`/api/v1/push/rotate`), and the server carries the
// owner, the opt-ins and the unsent reminders across (`rotateSubscription`).
//
// Everything here is best-effort and silent: no notification (a rotation is
// not news to her), and every failure is swallowed, because the start-up
// refresh remains the fallback. Browsers fire this with `oldSubscription` null
// on some versions; then there is nothing to key the move on, and we do not
// guess.

/**
 * `PushSubscriptionChangeEvent` is not in lib.dom / lib.webworker for the
 * TypeScript version this repo pins, so the narrow shape we use is spelled out
 * here instead of reaching for `any`.
 */
interface PushSubscriptionChangeEventLike extends ExtendableEvent {
  readonly oldSubscription?: PushSubscription | null;
  readonly newSubscription?: PushSubscription | null;
}

async function rotatePushSubscription(
  event: PushSubscriptionChangeEventLike,
): Promise<void> {
  try {
    const oldEndpoint = event.oldSubscription?.endpoint;
    if (!oldEndpoint) return;

    let next = event.newSubscription ?? null;
    if (!next) {
      // Same key the old subscription used, so the server's VAPID identity is
      // unchanged; `userVisibleOnly` is the only mode Chrome accepts.
      const applicationServerKey = event.oldSubscription?.options.applicationServerKey;
      if (!applicationServerKey) return;
      next = await self.registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey,
      });
    }

    const json = next.toJSON();
    const p256dh = json.keys?.p256dh;
    const auth = json.keys?.auth;
    if (!json.endpoint || !p256dh || !auth) return;

    await fetch("/api/v1/push/rotate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        oldEndpoint,
        endpoint: json.endpoint,
        keys: { p256dh, auth },
      }),
    });
  } catch {
    // Offline, throttled or push unconfigured: the app re-posts on its next
    // start, which is the same repair done later.
  }
}

self.addEventListener("pushsubscriptionchange", (event) => {
  (event as PushSubscriptionChangeEventLike).waitUntil(
    rotatePushSubscription(event as PushSubscriptionChangeEventLike),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = (event.notification.data as { url?: string } | undefined)?.url ?? "/";
  event.waitUntil(
    (async () => {
      const clientList = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      // Focus an open tab rather than opening a second one — and take it to
      // the notification's screen, which a bare focus() never did.
      for (const client of clientList) {
        if ("focus" in client) {
          const focused = await client.focus();
          if (target !== "/" && "navigate" in focused) {
            await focused.navigate(target).catch(() => undefined);
          }
          return focused;
        }
      }
      return self.clients.openWindow(target);
    })(),
  );
});
