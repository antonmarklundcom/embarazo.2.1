import { test, expect, type Page } from "@playwright/test";

import { localDateInput } from "./helpers/dates";

// F12 — the calculator on embarazo.com.py hands its date to the app in the URL
// fragment, which the browser never sends anywhere, under the key that says
// which date she typed. Old `?fpp=` links keep working.

const isoDaysFromToday = (days: number) => localDateInput(days);

async function reachDateStep(page: Page): Promise<void> {
  // Plan 2.1: past the account screen (the local preview's "Seguir sin
  // cuenta"), the date is the next screen, mamá preselected.
  await page.getByRole("button", { name: "Seguir sin cuenta", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Tu fecha" })).toBeVisible();
}

test("a FUM from the calculator arrives as a FUM, and never in a request", async ({ page }) => {
  const fum = isoDaysFromToday(-70);
  const requested: string[] = [];
  page.on("request", (request) => requested.push(request.url()));

  await page.goto(`/#fum=${fum}`);
  await reachDateStep(page);

  await expect(page.getByRole("button", { name: "Primer día de tu última regla" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#lmp")).toHaveValue(fum);
  expect(await page.evaluate(() => location.hash)).toBe("");
  expect(requested.filter((url) => url.includes(fum))).toEqual([]);
});

test("a due date from the calculator prefills the due-date step", async ({ page }) => {
  const fpp = isoDaysFromToday(150);
  await page.goto(`/#fpp=${fpp}`);
  await reachDateStep(page);

  await expect(page.getByRole("button", { name: "Fecha probable de parto" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#due")).toHaveValue(fpp);
});

test("an old query link still works and is dropped from the address bar", async ({ page }) => {
  const fpp = isoDaysFromToday(150);
  await page.goto(`/?fpp=${fpp}&w=20`);
  await reachDateStep(page);

  await expect(page.locator("#due")).toHaveValue(fpp);
  expect(await page.evaluate(() => location.search)).toBe("");
});
