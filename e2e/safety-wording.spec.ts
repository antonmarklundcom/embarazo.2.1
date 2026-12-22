import { test, expect } from "@playwright/test";

import { completeOnboarding } from "./helpers/onboarding";

// 2026-12-21 content review, S2 to S4 and U14.

test("ending a kick session below the goal shows the call message", async ({ page }) => {
  await completeOnboarding(page, { daysAgo: 210 });
  await page.goto("/herramientas/pataditas");
  await page.getByRole("button", { name: "Empezar una sesión" }).click();
  await page.getByRole("button", { name: "Registrar una patadita" }).click();
  await page.getByRole("button", { name: "Terminar sesión" }).click();

  const alert = page.getByRole("alert").filter({ hasText: "Consultá ahora" });
  await expect(alert).toBeVisible();
  await expect(alert.getByRole("link", { name: "Llamar al 141" })).toHaveAttribute("href", "tel:141");
});

test("before 37 weeks the contractions screen always says when to call", async ({ page }) => {
  await completeOnboarding(page, { daysAgo: 210 });
  await page.goto("/herramientas/contracciones");
  await expect(page.getByText("Antes de las 37 semanas: si tenés contracciones regulares")).toBeVisible();
});

test("at term the preterm line is gone", async ({ page }) => {
  await completeOnboarding(page, { daysAgo: 266 });
  await page.goto("/herramientas/contracciones");
  await expect(page.getByRole("button", { name: "Empezar" })).toBeEnabled();
  await expect(page.getByText("Antes de las 37 semanas")).toHaveCount(0);
});

test("danger signs come right after the call buttons, above the contact forms", async ({ page }) => {
  await completeOnboarding(page, { daysAgo: 210 });
  await page.goto("/emergencia");
  const top = async (text: string) => (await page.getByText(text, { exact: false }).first().boundingBox())!.y;
  const call = (await page.locator('a[href="tel:911"]').boundingBox())!.y;
  const sign = await top("Falta de aire o dificultad para respirar");
  const form = (await page.locator('input[type="tel"]').first().boundingBox())!.y;
  expect(sign).toBeGreaterThan(call);
  expect(sign).toBeLessThan(form);
});

test("ten movements that took more than 2 hours still show the call message", async ({ page }) => {
  await completeOnboarding(page, { daysAgo: 210 });
  await page.goto("/herramientas/pataditas");
  await page.getByRole("button", { name: "Empezar una sesión" }).click();
  const kick = page.getByRole("button", { name: "Registrar una patadita" });
  for (let n = 1; n <= 9; n++) {
    await kick.click();
    await expect(kick).toContainText(String(n));
  }
  // Three hours later, on the page's own clock.
  await page.clock.setFixedTime(Date.now() + 3 * 60 * 60 * 1000);
  await kick.click();
  await expect(kick).toContainText("10");
  await expect(page.getByRole("alert").filter({ hasText: "Tardaste más de 2 horas" })).toBeVisible();
});
