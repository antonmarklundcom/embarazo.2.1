import { test, expect, type Page } from "@playwright/test";

import { gotoPrecached, keepOnlyInstallPages, waitForPrecache } from "./helpers/offline";
import { completeOnboarding } from "./helpers/onboarding";

// P1.7 (BUILD-PLAN.md): offline navigation to a precached week page. All 42
// /semana/[n] pages are statically generated and land in the Serwist
// precache manifest (app/sw.ts), independent of onboarding/profile state.
test("navigates to a precached week page while offline", async ({ page, context }) => {
  // Settle normal onboarding before cutting the network; a pending home
  // onboarding navigation must not race this public weekly-page check.
  // Account-specific offline ownership is covered by account-entry.spec.ts.
  await completeOnboarding(page, { daysAgo: 98 });
  // Plan item 1.1: pictures are no longer installed; the worker fetches her
  // week's pictures (and the next two weeks') while the app is in use. Here
  // the worker only takes control after onboarding has finished, so open the
  // app once more, as she would, to give it a request to work from.
  await waitForPrecache(page, ["/semana/15"]);
  await page.goto("/");
  // Wait for the worker to control this page AND for the entry to exist
  // before going offline — `serviceWorker.ready` alone proves neither, and
  // both are what this navigation depends on (see helpers/offline.ts).
  // Wait for every format/width the browser may select, not only the document.
  await waitForPrecache(page, [
    "/semana/15",
    "/assets/img/bebe-realista-semana-15-640.avif",
    "/assets/img/bebe-realista-semana-15-1280.avif",
    "/assets/img/bebe-realista-semana-15-640.webp",
    "/assets/img/bebe-realista-semana-15-1280.webp",
  ]);

  await context.setOffline(true);
  await gotoPrecached(page, "/semana/15");

  await expect(page.getByRole("heading", { name: "Para hacer esta semana" })).toBeVisible();
  const baby = page.locator('figure img[data-canonical-src^="/assets/semanas/bebe-15.webp"]');
  await expect(baby).toBeVisible();
  await expect.poll(() => baby.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  await expect.poll(() => baby.evaluate((image: HTMLImageElement) => image.currentSrc)).toMatch(
    /\/assets\/img\/bebe-realista-semana-15-(?:640|1280)\.(?:avif|webp)(?:\?.*)?$/,
  );
});

// docs/IMPROVEMENTS-2026-10-17.md #10: the síntomas, diario, fotos, peso and
// checklist pages joined the cold-install precache (`pageRoutes` in app/sw.ts)
// because the README promises them offline. Nothing exercised that promise.
//
// "Verified owner": offline, the account gate admits only a device whose own
// records belong to an account that was verified online
// (`verifiedOfflineAccountId`). The test signs in as an owner while online (the
// gate writes the verified marker), then cuts the network, and each page must
// render its own H1 — not the `/offline` fallback and not another screen.
const OFFLINE_TOOLS: { path: string; h1: RegExp }[] = [
  { path: "/herramientas/sintomas", h1: /^¿Cómo te sentís hoy\?$/ },
  { path: "/herramientas/diario", h1: /^Diario$/ },
  { path: "/herramientas/fotos", h1: /^Diario de fotos$/ },
  { path: "/herramientas/peso", h1: /^Peso$/ },
  { path: "/herramientas/checklist", h1: /^Checklists$/ },
];

async function verifyOwnerRoute(page: Page) {
  await page.context().route("**/api/v1/auth-status", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        providers: ["google"],
        credentialsAvailable: false,
        accountRequired: true,
        signedIn: true,
        accountId: "offline-owner",
      }),
    }),
  );
}

async function verifyOwner(page: Page, homeText: string) {
  // Online as the account that owns this phone's records: the gate binds the
  // device to it and remembers the verification.
  await verifyOwnerRoute(page);
  await page.goto("/");
  await expect(page.getByText(homeText)).toBeVisible();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("mibebe.auth.offline.v1"))).not.toBeNull();
}

test("the precached tool pages open offline for a verified owner", async ({ page, context }) => {
  test.setTimeout(120_000);
  await completeOnboarding(page, { daysAgo: 70 });
  await verifyOwner(page, "Tip de hoy");

  await waitForPrecache(page, OFFLINE_TOOLS.map((tool) => tool.path));

  await context.route("**/api/v1/auth-status", (route) => route.abort());
  await context.setOffline(true);

  for (const { path, h1 } of OFFLINE_TOOLS) {
    // Offline, the previous tool's link prefetches fail and Next falls back to
    // browser navigations, which can race the next page.goto and win. A blank
    // page between visits leaves nothing in flight (the SW still answers the
    // navigation from the precache).
    await page.goto("about:blank");
    await gotoPrecached(page, path);
    await expect(page.locator("main h1").first(), `${path} renders its own heading offline`).toHaveText(h1);
    await expect(page.getByText("Sin internet: estás viendo los registros guardados de tu cuenta.")).toBeVisible();
  }
});

async function startOffline(page: Page, paths: string[]) {
  const context = page.context();
  await waitForPrecache(page, paths);
  await context.route("**/api/v1/auth-status", route => route.abort());
  await context.setOffline(true);
  await keepOnlyInstallPages(page, paths);
  // Discard Next's in-memory router state along with the online document.
  await gotoPrecached(page, paths[0]!);
}

test("offline pregnancy tools tab, back and control reminder from install", async ({ page }) => {
  test.setTimeout(120_000);
  await completeOnboarding(page);
  await verifyOwner(page, "Tip de hoy");
  await startOffline(page, ["/", "/herramientas", "/herramientas/peso", "/herramientas/resumen"]);
  await page.locator('nav[aria-label="Navegación principal"] a[href="/herramientas"]').click();
  const tools = page.locator("main h1");
  await expect(page).toHaveURL(/\/herramientas$/);
  await expect(tools).toHaveText("Herramientas");
  await page.locator('main a[href="/herramientas/peso"]').first().click();
  await expect(page.locator("main h1").first()).toHaveText("Peso");
  await page.goBack();
  await expect(page).toHaveURL(/\/herramientas$/);
  await expect(tools).toHaveText("Herramientas");
  await gotoPrecached(page, "/herramientas/resumen");
  await expect(page.getByRole("heading", { name: "Resumen para mi control", level: 1 })).toBeVisible();
});

test("offline planning home and checklist tab from install", async ({ page }) => {
  test.setTimeout(120_000);
  const home = "Estás planeando tu embarazo";
  await completeOnboarding(page, { mode: "planeando" });
  await expect(page.getByRole("heading", { name: home, exact: true })).toBeVisible();
  await verifyOwner(page, home);
  await startOffline(page, ["/planeando", "/planeando/checklist"]);
  await expect(page.getByRole("heading", { name: home, exact: true })).toBeVisible();
  await page.locator('nav[aria-label="Navegación principal"] a[href="/planeando/checklist"]').click();
  await expect(page).toHaveURL(/\/planeando\/checklist$/);
  await expect(page.getByRole("heading", { name: "Checklist preconcepción", level: 1 })).toBeVisible();
});

// A23, the cause. Serwist's injected client script used to reload the page on
// every `online` event. Offline, a tab tap is a browser navigation (Next's RSC
// fetch fails and it falls back), and Chromium fires `online` then `offline`
// on the old document while that navigation commits: the reload cancelled the
// tap, so the two tab journeys above stayed on Hoy about half the time. The
// event is dispatched by hand here so the check does not depend on that race.
async function markDocument(page: Page) {
  await page.evaluate(() => { (window as unknown as { __sameDocument?: boolean }).__sameDocument = true; });
}
async function isSameDocument(page: Page) {
  return page.evaluate(() => (window as unknown as { __sameDocument?: boolean }).__sameDocument === true);
}

test("an online event does not reload the screen she is on", async ({ page }) => {
  test.setTimeout(120_000);
  await completeOnboarding(page);
  await verifyOwner(page, "Tip de hoy");
  await startOffline(page, ["/", "/herramientas"]);
  await expect(page.getByText("Tip de hoy")).toBeVisible();
  await markDocument(page);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  // A reload is asynchronous; give it the time it would take to start.
  await page.waitForTimeout(1_500);
  expect(await isSameDocument(page), "the page reloaded on `online`").toBe(true);
  await expect(page).toHaveURL(/\/$/);
});

// The opposite failure: without the reload, coming back online must still
// leave a working app, and a tab tap must reach its screen.
test("back online, the tabs still navigate without a reload", async ({ page, context }) => {
  test.setTimeout(120_000);
  await completeOnboarding(page);
  await verifyOwner(page, "Tip de hoy");
  await startOffline(page, ["/", "/herramientas"]);
  await expect(page.getByText("Tip de hoy")).toBeVisible();
  await markDocument(page);
  await context.unroute("**/api/v1/auth-status");
  await verifyOwnerRoute(page);
  await context.setOffline(false);
  await page.waitForTimeout(1_500);
  expect(await isSameDocument(page), "the page reloaded when the network came back").toBe(true);
  await page.locator('nav[aria-label="Navegación principal"] a[href="/herramientas"]').click();
  await expect(page).toHaveURL(/\/herramientas$/);
  await expect(page.locator("main h1")).toHaveText("Herramientas");
});

// Plan item 1.1: pictures left the install precache (it was ~18 MB). Airplane
// mode right after install must still open Hoy, her week, pataditas and
// /emergencia, and her week's picture and the next two weeks' must already be
// on the phone without her having opened those weeks.
test("airplane mode after install: Hoy, her week, pataditas, emergencia and three weeks of pictures", async ({ page }) => {
  test.setTimeout(120_000);
  await completeOnboarding(page, { daysAgo: 98 });
  await verifyOwner(page, "Tip de hoy");
  const pages = ["/", "/semana/15", "/herramientas/pataditas", "/emergencia"];
  const pictures = [15, 16, 17].flatMap((week) => [
    `/assets/semanas/bebe-${week}.webp`,
    `/assets/img/bebe-realista-semana-${week}-640.webp`,
    `/assets/img/bebe-realista-semana-${week}-1280.avif`,
  ]);
  await waitForPrecache(page, [...pages, ...pictures]);
  // What was cached under a picture's URL must be the picture.
  const types = await page.evaluate(async (urls) => Promise.all(urls.map(async (url) =>
    (await caches.match(url))?.headers.get("content-type") ?? "missing")), pictures);
  for (const type of types) expect(type).toMatch(/^image\//);
  await startOffline(page, pages);

  await expect(page.getByText("Tip de hoy")).toBeVisible();
  await gotoPrecached(page, "/semana/15");
  await expect(page.getByRole("heading", { name: "Para hacer esta semana" })).toBeVisible();
  const baby = page.locator('figure img[data-canonical-src^="/assets/semanas/bebe-15.webp"]');
  await expect.poll(() => baby.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  await gotoPrecached(page, "/herramientas/pataditas");
  await expect(page.locator("main h1").first()).toHaveText("Pataditas");
  await gotoPrecached(page, "/emergencia");
  await expect(page.locator("main h1").first()).toBeVisible();
});
