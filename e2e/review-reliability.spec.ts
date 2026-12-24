import { test, expect, type BrowserContext } from "@playwright/test";
import { completeOnboarding } from "./helpers/onboarding";

const owner = { providers: [], credentialsAvailable: false, accountRequired: true, signedIn: true, accountId: "review-owner" };
async function signedIn(context: BrowserContext) {
  await context.route("**/api/v1/auth-status", route => route.fulfill({ json: owner }));
  await context.route("**/api/v1/sync**", route => route.fulfill({ json: route.request().method() === "POST"
    ? { results: [], serverTime: Date.now(), accountId: owner.accountId }
    : { records: [], serverTime: Date.now(), accountId: owner.accountId } }));
}
// Plan 1.3: a same-owner recheck runs in the background (at most every 5
// minutes on focus; the clock makes it due) and never hides the screen.
test("same-owner focus recheck keeps the diary draft visible, usable and focused", async ({ page, context }) => {
  await page.clock.install();
  await completeOnboarding(page);
  await signedIn(context);
  await page.goto("/herramientas/diario");
  const note = page.locator("#entrada");
  await note.fill("Synthetic draft remains private");
  let release!: () => void;
  let asked = 0;
  const delay = new Promise<void>(resolve => { release = resolve; });
  await context.route("**/api/v1/auth-status", async route => { asked += 1; await delay; await route.fulfill({ json: owner }).catch(() => {}); });
  await page.clock.fastForward("05:01");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => asked).toBeGreaterThan(0);
  await expect(page.getByText("Comprobando tu cuenta…", { exact: true })).toHaveCount(0);
  await expect(note).toBeVisible();
  await note.pressSequentially(" más");
  release();
  await expect(note).toBeVisible();
  await expect(note).toHaveValue("Synthetic draft remains private más");
  await expect(note).toBeFocused();
});
test("connected-but-unreachable verification admits only a valid owner grant; explicit 401 revokes", async ({ page, context }) => {
  await page.clock.install();
  await completeOnboarding(page);
  await signedIn(context);
  await page.goto("/herramientas/diario");
  await page.locator("#entrada").fill("Keep during network failure");
  expect(await page.evaluate(() => navigator.onLine)).toBe(true);
  await context.route("**/api/v1/auth-status", route => route.abort());
  await page.clock.fastForward("05:01");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByText("Sin internet: estás viendo los registros guardados de tu cuenta.")).toBeVisible();
  await expect(page.locator("#entrada")).toHaveValue("Keep during network failure");
  await context.route("**/api/v1/auth-status", route => route.fulfill({ status: 401, json: { error: "signed out" } }));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page).toHaveURL(/\/cuenta/);
  await expect(page.locator("#entrada")).toHaveCount(0);
});
test("failed sync requires an explicit local-only backup and never claims remote completeness", async ({ page, context }) => {
  await completeOnboarding(page);
  await signedIn(context);
  await page.goto("/ajustes");
  await expect(page.getByRole("button", { name: "Descargar mis datos", exact: true })).toBeVisible();
  // Let the page's own start-up sync finish against the healthy server first.
  // A backup that joins that run reports what it found, a complete copy, and
  // the outage below would never be seen (0.9: an edit made during a run gets
  // one more pass, so wait until `lastSyncAt` stops moving).
  const lastSyncAt = () => page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("mibebe");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const row = await new Promise<{ lastSyncAt?: number } | undefined>((resolve, reject) => {
      const request = database.transaction("syncState").objectStore("syncState").get("default");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    database.close();
    return row?.lastSyncAt ?? 0;
  });
  let settled = 0;
  await expect.poll(async () => {
    const seen = await lastSyncAt();
    const steady = seen > 0 && seen === settled;
    settled = seen;
    return steady;
  }, { intervals: [500] }).toBe(true);
  await context.route("**/api/v1/sync**", route => route.fulfill({ status: 503, json: { error: "synthetic outage" } }));
  let downloads = 0;
  page.on("download", () => { downloads += 1; });
  await page.getByRole("button", { name: "Descargar mis datos", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "No pudimos confirmar" })).toBeVisible();
  expect(downloads).toBe(0);
  const downloaded = page.waitForEvent("download");
  await page.getByRole("button", { name: "Descargar solo la copia de este teléfono" }).click();
  await downloaded;
  await expect(page.getByText("Copia local descargada. Puede faltar lo cargado desde otros aparatos.")).toBeVisible();
});
