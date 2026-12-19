import { test, expect, type BrowserContext, type Page } from "@playwright/test";

import { waitForPrecache } from "./helpers/offline";

// Plan item 1.4 — calm updates. A new service worker waits while the old one
// controls the open tab, the toast offers it, and only her tap switches.
//
// How a "new version" is made here: Playwright routes the FIRST fetch of
// /sw.js (the registration) but not the browser's later update checks (seen:
// the route handler never ran for `registration.update()`). So the installed
// worker is served with a marker comment through the route, and the real
// file from the server, a few bytes different, is what the update check finds.

const TOAST = "Hay una versión nueva";
const INSTALLED_MARKER = "\n// installed version (e2e)\n";

async function installWorker(context: BrowserContext, rewrite: (source: string) => string = (source) => source) {
  await context.route("**/sw.js", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, body: rewrite(await response.text()) + INSTALLED_MARKER });
  });
}

async function trackLoads(page: Page) {
  // Per tab: sessionStorage survives a reload of the same tab, nothing else.
  await page.addInitScript(() => {
    const count = Number(sessionStorage.getItem("loads") ?? "0") + 1;
    sessionStorage.setItem("loads", String(count));
  });
}
const loads = (page: Page) => page.evaluate(() => Number(sessionStorage.getItem("loads")));

async function newVersionArrives(page: Page) {
  await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    await registration?.update();
  });
  await expect.poll(() => page.evaluate(async () =>
    !!(await navigator.serviceWorker.getRegistration())?.waiting), { timeout: 30_000 }).toBe(true);
}

const workerState = (page: Page) => page.evaluate(async () => {
  const registration = await navigator.serviceWorker.getRegistration();
  return { waiting: !!registration?.waiting, controlled: !!navigator.serviceWorker.controller };
});

test("a new version waits, is offered, and switches only on her tap", async ({ page, context }) => {
  test.setTimeout(120_000);
  await installWorker(context);
  await trackLoads(page);
  await page.goto("/emergencia");
  await waitForPrecache(page, ["/emergencia"]);
  expect(await loads(page)).toBe(1);
  await expect(page.getByText(TOAST)).toHaveCount(0);

  // She is typing something when the new version arrives.
  await page.evaluate(() => {
    const input = document.createElement("textarea");
    input.id = "typing";
    document.body.appendChild(input);
  });
  await page.locator("#typing").fill("Preguntar por el hierro");

  await newVersionArrives(page);

  // Offered, not forced: the old worker still controls the page, nothing
  // reloaded, and what she typed is still there.
  await expect(page.getByText(TOAST)).toBeVisible();
  await page.waitForTimeout(2_000);
  expect(await loads(page)).toBe(1);
  expect(await workerState(page)).toEqual({ waiting: true, controlled: true });
  await expect(page.locator("#typing")).toHaveValue("Preguntar por el hierro");

  await page.getByRole("button", { name: "Actualizar" }).click();
  await expect.poll(() => loads(page).catch(() => 0), { timeout: 30_000 }).toBe(2);
  await expect(page.locator("main h1").first()).toBeVisible();
  expect(await workerState(page)).toEqual({ waiting: false, controlled: true });
  // No reload loop, and no second offer for the version she now has.
  await page.waitForTimeout(3_000);
  expect(await loads(page)).toBe(2);
  await expect(page.getByText(TOAST)).toHaveCount(0);
});

test("two tabs: the tap reloads its own tab; the other is offered a reload, never forced", async ({ page, context }) => {
  test.setTimeout(120_000);
  await installWorker(context);
  await trackLoads(page);
  await page.goto("/emergencia");
  await waitForPrecache(page, ["/emergencia"]);
  const other = await context.newPage();
  await trackLoads(other);
  await other.goto("/derechos");
  await expect.poll(() => other.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);

  await newVersionArrives(page);
  await expect(page.getByText(TOAST)).toBeVisible();
  await expect(other.getByText(TOAST)).toBeVisible();

  await page.getByRole("button", { name: "Actualizar" }).click();
  await expect.poll(() => loads(page).catch(() => 0), { timeout: 30_000 }).toBe(2);

  // The other tab moved to the new worker but did not reload by itself.
  await other.waitForTimeout(2_000);
  expect(await loads(other)).toBe(1);
  expect(await workerState(other)).toEqual({ waiting: false, controlled: true });
  await expect(other.getByText(TOAST)).toBeVisible();
  await other.getByRole("button", { name: "Actualizar" }).click();
  await expect.poll(() => loads(other).catch(() => 0), { timeout: 30_000 }).toBe(2);
  await other.waitForTimeout(2_000);
  expect(await loads(other)).toBe(2);
});

test("a phone whose old worker still calls skipWaiting: the new one waits all the same", async ({ page, context }) => {
  test.setTimeout(120_000);
  // The installed worker is the previous kind, built with skipWaiting.
  await installWorker(context, (source) => {
    expect(source).toContain("skipWaiting:!1");
    return source.replace("skipWaiting:!1", "skipWaiting:!0");
  });
  await trackLoads(page);
  await page.goto("/emergencia");
  await waitForPrecache(page, ["/emergencia"]);

  // skipWaiting is called by the INSTALLING worker on itself, so the old
  // worker's setting has no say over the new one.
  await newVersionArrives(page);
  await page.waitForTimeout(2_000);
  expect(await workerState(page)).toEqual({ waiting: true, controlled: true });
  expect(await loads(page)).toBe(1);
  await expect(page.getByText(TOAST)).toBeVisible();
});

test("never tapped: the waiting version takes over at the next cold start", async ({ page, context }) => {
  test.setTimeout(120_000);
  await installWorker(context);
  await page.goto("/emergencia");
  await waitForPrecache(page, ["/emergencia"]);
  await newVersionArrives(page);
  await expect(page.getByText(TOAST)).toBeVisible();

  // Close every tab of the app, then open it again.
  await page.close();
  const reopened = await context.newPage();
  await reopened.goto("/emergencia");
  await expect.poll(() => workerState(reopened), { timeout: 30_000 }).toEqual({ waiting: false, controlled: true });
  await expect(reopened.getByText(TOAST)).toHaveCount(0);
});
