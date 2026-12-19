import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Request } from "@playwright/test";

import { gotoPrecached, waitForPrecache } from "./helpers/offline";

// Plan item 4.4 — offline search over guides, weeks and the FAQ, on Guías.
//
// What she types must never leave the phone, hidden content must never be
// findable, and the search must keep working without signal once the index
// has been opened once.

const open = (page: Page) => page.getByRole("button", { name: "Buscar en guías, semanas y preguntas" });
const box = (page: Page) => page.getByRole("searchbox", { name: "¿Qué querés buscar?" });
const results = (page: Page) => page.getByRole("search").getByRole("link");

async function openSearch(page: Page) {
  await open(page).click();
  await expect(box(page)).toBeFocused();
  await expect(page.getByText("Preparando la búsqueda…")).toHaveCount(0);
  await expect(page.getByText("No pudimos abrir la búsqueda", { exact: false })).toHaveCount(0);
}

test("search finds guides, weeks and questions, forgiving accents and plurals", async ({ page }) => {
  await page.goto("/guias");
  await expect(open(page)).toHaveAttribute("aria-expanded", "false");
  await openSearch(page);
  await expect(open(page)).toHaveAttribute("aria-expanded", "true");

  await box(page).fill("nauseas");
  await expect(results(page).first()).toBeVisible();
  await expect(page.getByRole("search").getByRole("status")).toHaveText(/^\d+ resultados?(\. Te mostramos los 20 primeros\.)?$/);

  // A broad word: every match is counted, the first 20 are listed.
  await box(page).fill("semana");
  await expect(page.getByRole("search").getByRole("status")).toHaveText(/^\d+ resultados\. Te mostramos los 20 primeros\.$/);
  await expect(results(page)).toHaveCount(20);
  await expect(results(page).filter({ hasText: /Semana \d+/ }).first()).toBeVisible();

  await box(page).fill("VACUNA");
  const vaccine = results(page).filter({ hasText: "Vacunas en el embarazo" });
  await expect(vaccine).toBeVisible();

  // An empty result is plain, not a scolding.
  await box(page).fill("dinosaurio");
  await expect(page.getByText("No encontramos nada con «dinosaurio». Probá con otra palabra o con menos palabras.")).toBeVisible();
  await expect(results(page)).toHaveCount(0);

  // Escape closes and returns focus to the control.
  await box(page).press("Escape");
  await expect(box(page)).toHaveCount(0);
  await expect(open(page)).toBeFocused();

  await openSearch(page);
  await box(page).fill("vacunas");
  await results(page).filter({ hasText: "Vacunas en el embarazo" }).click();
  await expect(page).toHaveURL(/\/guias\/[a-z0-9-]+$/);
  await expect(page.locator("main h1")).toContainText("Vacunas");
});

test("typing makes no network request, and the query never appears in any request", async ({ page, context }) => {
  const all: Request[] = [];
  context.on("request", (request) => all.push(request));
  await page.goto("/guias");
  await openSearch(page);
  await box(page).fill("na");
  await expect(results(page).first()).toBeVisible();
  // A first visit installs the service worker, which downloads the app shell
  // in the background. Let that finish so the window below measures typing.
  await page.evaluate(() => navigator.serviceWorker.ready);
  for (let quiet = 0, seen = all.length, i = 0; quiet < 2 && i < 60; i += 1) {
    await page.waitForTimeout(500);
    quiet = all.length === seen ? quiet + 1 : 0;
    seen = all.length;
  }

  const whileTyping: string[] = [];
  const watch = (request: Request) => whileTyping.push(request.url());
  context.on("request", watch);
  for (const query of ["nauseas", "control prenatal", "licencia", "translucencia", "sangrado", "zqxjprivado"]) {
    await box(page).fill("");
    await box(page).pressSequentially(query, { delay: 20 });
    await page.waitForTimeout(200);
  }
  await page.waitForTimeout(500);
  context.off("request", watch);
  expect(whileTyping, "requests made while typing").toEqual([]);
  // Over the whole visit: no URL carries what she typed (a made-up word and
  // the phrases as typed; page asset names may contain ordinary words).
  for (const request of all) {
    const url = decodeURIComponent(request.url()).toLowerCase();
    for (const typed of ["zqxjprivado", "control prenatal", "control+prenatal", "q=", "query="]) expect(url).not.toContain(typed);
    expect(request.postData() ?? "").not.toContain("zqxjprivado");
  }
  // The index is the only thing the search fetched, and it carries no query.
  expect(all.filter((r) => new URL(r.url()).pathname === "/search-index.json").every((r) => new URL(r.url()).search === "")).toBe(true);
});

test("content hidden until a reviewer signs it is not findable", async ({ page }) => {
  await page.goto("/guias");
  await openSearch(page);
  // Only week 11's obstetra note uses this word; no reviewer has signed it
  // (lib/seed/approvals.json is empty), so no page shows it.
  await box(page).fill("translucencia");
  await expect(page.getByText("No encontramos nada con «translucencia».", { exact: false })).toBeVisible();
  await expect(results(page)).toHaveCount(0);
});

test("search works offline once opened, and a page that is not on the phone says so", async ({ page, context }) => {
  await page.goto("/guias");
  await waitForPrecache(page, ["/guias", "/guias/vacunas-en-el-embarazo-pai", "/semana/8"]);
  // Not part of the install download: no cache holds it before first use.
  const cachedIndex = () => page.evaluate(async () => {
    const found: string[] = [];
    for (const name of await caches.keys()) {
      for (const key of await (await caches.open(name)).keys()) {
        if (new URL(key.url).pathname === "/search-index.json") found.push(name);
      }
    }
    return found;
  });
  expect(await cachedIndex()).toEqual([]);
  await openSearch(page);
  await box(page).fill("vacunas");
  await expect(results(page).first()).toBeVisible();
  // The index is kept on first use (not at install).
  await expect.poll(cachedIndex).toEqual(["mibebe-busqueda"]);

  await context.setOffline(true);
  await gotoPrecached(page, "/guias");
  await openSearch(page);
  await box(page).fill("náuseas");
  await expect(results(page).filter({ hasText: /Semana \d+/ }).first()).toBeVisible();
  await expect(page.getByText("Necesita conexión para abrirse")).toHaveCount(0);

  // Take one guide off the phone: its result must not dead-end silently.
  await page.evaluate(async () => {
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const key of await cache.keys()) {
        if (new URL(key.url).pathname === "/guias/vacunas-en-el-embarazo-pai") await cache.delete(key);
      }
    }
  });
  await box(page).fill("vacunas");
  const vaccine = results(page).filter({ hasText: "Vacunas en el embarazo" });
  await expect(vaccine).toContainText("Necesita conexión para abrirse");

  // A page that is on the phone opens offline from a result.
  await box(page).fill("semana 8");
  await results(page).filter({ hasText: "Semana 8" }).first().click();
  await expect(page).toHaveURL(/\/semana\/8$/);
  await expect(page.getByRole("heading", { name: "Para hacer esta semana" })).toBeVisible();
  await context.setOffline(false);
});

test("the search screen passes axe with results showing", async ({ page }) => {
  await page.goto("/guias");
  await openSearch(page);
  await box(page).fill("control");
  await expect(results(page).first()).toBeVisible();
  const scan = await new AxeBuilder({ page })
    .include('[role="search"]')
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(scan.violations.map((v) => `${v.id} (${v.nodes.length})`)).toEqual([]);
  const page_ = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const blocking = page_.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(blocking.map((v) => `${v.id} (${v.nodes.length})`)).toEqual([]);
});
