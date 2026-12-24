import { expect, test } from "@playwright/test";

import { localDateInput } from "./helpers/dates";

// First use — each screen says how much is left, the welcome heading steps
// back after the first one, and the account note appears only where it is
// relevant. Plan 2.1: the walk is the account screen, then the date, then Hoy
// (planning: account, role; an invitation: account, role, code).

const bar = (page: import("@playwright/test").Page) =>
  page.getByRole("progressbar", { name: "Avance de la configuración" });

test("onboarding counts two screens before Hoy: the account and the date", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByText(/Tu cuenta permite recuperar tus registros/)).toBeVisible();
  await expect(page.getByText("Paso 1 de 2")).toBeVisible();
  await expect(bar(page)).toHaveAttribute("aria-valuenow", "1");

  await page.getByRole("button", { name: "Seguir sin cuenta", exact: true }).click();
  await expect(page.getByText("Paso 2 de 2")).toBeVisible();
  await expect(bar(page)).toHaveAttribute("aria-valuenow", "2");
  // Not repeated under every question.
  await expect(page.getByText(/Tu cuenta permite recuperar tus registros/)).toHaveCount(0);

  await page.locator("#lmp").fill(localDateInput(-70));
  await page.getByRole("button", { name: "Empezar", exact: true }).click();
  await expect(page.getByText("Tip de hoy")).toBeVisible();
});

test("planeando counts its role question as step 2 of 2", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Seguir sin cuenta", exact: true }).click();
  await page.getByRole("button", { name: "Estoy planeando / buscando" }).click();
  await expect(bar(page)).toHaveAttribute("aria-valuenow", "2");
  await expect(page.getByText("Paso 2 de 2")).toBeVisible();
});

test("a papá's count is the same two screens: nothing is only the mamá's any more", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Seguir sin cuenta", exact: true }).click();
  await page.getByRole("button", { name: "Cambiar cómo te describís" }).click();
  // The role opened through "Cambiar" is outside the count.
  await expect(bar(page)).toHaveCount(0);
  await page.getByRole("button", { name: /^Papá/ }).click();
  await expect(page.getByText("Paso 2 de 2")).toBeVisible();
});

test("the invited path counts three: account, role, code", async ({ page }) => {
  await page.goto("/?codigo=abc123");
  await expect(page.getByText("Paso 1 de 3")).toBeVisible();
  await page.getByRole("button", { name: /^Seguir sin cuenta/ }).click();
  await expect(page.getByText("Paso 2 de 3")).toBeVisible();
  await page.getByRole("button", { name: /^Papá/ }).click();
  await expect(page.getByText("Paso 3 de 3")).toBeVisible();
});
