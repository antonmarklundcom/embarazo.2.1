import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import { localDateInput } from "./helpers/dates";
import { completeOnboarding } from "./helpers/onboarding";

// Plan 2.6 — Ajustes in four groups, with the próximo control first, and the
// ways into Ajustes from other screens still landing where they did.

const GROUPS = ["Tu embarazo", "Avisos", "Cuenta y familia", "Privacidad y datos"];

async function pushConfigured(context: BrowserContext) {
  await context.route("**/api/v1/push", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ publicKey: "BNtestkey" }) })
      : route.continue(),
  );
}

const index = (page: Page) => page.getByRole("navigation", { name: "Secciones de Ajustes" });
const groupHeading = (page: Page, name: string) => page.getByRole("heading", { name, level: 2, exact: true });

test("four groups in order, each one tap away from the top", async ({ page, context }) => {
  await pushConfigured(context);
  await completeOnboarding(page);
  await page.goto("/ajustes");

  await expect(index(page).getByRole("link")).toHaveText(GROUPS);
  const tops: number[] = [];
  for (const name of GROUPS) {
    const box = await groupHeading(page, name).boundingBox();
    tops.push(box!.y);
  }
  expect([...tops].sort((a, b) => a - b)).toEqual(tops);

  await index(page).getByRole("link", { name: "Privacidad y datos" }).click();
  await expect(page).toHaveURL(/\/ajustes#ajustes-datos$/);
  await expect(groupHeading(page, "Privacidad y datos")).toBeInViewport();
  await expect(page.getByRole("button", { name: "Descargar mis datos" })).toBeAttached();

  // The old group names are gone; their sections are not.
  for (const old of ["Cuenta", "Familia", "Embarazo", "Privacidad", "Datos", "Fondo de la semana", "Tus fotos"]) {
    await expect(groupHeading(page, old)).toHaveCount(0);
  }
  await expect(page.getByRole("button", { name: /Fondo de la semana/ })).toBeVisible();
});

test("the próximo control is the first thing in «Tu embarazo», and Hoy's «Anotar» writes the same date", async ({ page }) => {
  await completeOnboarding(page);
  // On Hoy: the card's own "Anotar".
  const card = page.getByRole("region", { name: "Próximo control" });
  await card.getByRole("button", { name: "Anotar" }).click();
  await card.getByLabel("Fecha del control").fill(localDateInput(12));
  await card.getByRole("button", { name: "Guardar" }).click();
  await expect(card).toContainText("En 12 días");

  await page.goto("/ajustes");
  const group = page.locator("#ajustes-embarazo");
  const first = group.locator("section").first();
  await expect(first.getByRole("heading", { name: "Próximo control prenatal" })).toBeVisible();
  await expect(first.getByLabel("Fecha del próximo control")).toHaveValue(localDateInput(12));
});

test("without push in this deployment the index does not offer «Avisos»", async ({ page }) => {
  await completeOnboarding(page);
  await page.goto("/ajustes");
  await expect(index(page).getByRole("link")).toHaveText(["Tu embarazo", "Cuenta y familia", "Privacidad y datos"]);
  await expect(page.locator("#avisos")).toHaveCount(0);
});

test("arriving at /ajustes#ajustes-cuenta (back from the email screens) lands on the account group", async ({ page }) => {
  await completeOnboarding(page);
  await page.goto("/ajustes#ajustes-cuenta");
  await expect(groupHeading(page, "Cuenta y familia")).toBeInViewport();
});

test("the deep links into Ajustes still land: the push test, the deleted-account redirect, the header", async ({ page, context }) => {
  await pushConfigured(context);
  await completeOnboarding(page);
  await page.goto("/ajustes?avisos=prueba");
  await expect(page.getByText("¡Funciona! Llegaste acá tocando el aviso de prueba.")).toBeVisible();
  await expect(page.locator("#avisos")).toBeInViewport();

  await page.goto("/");
  await page.getByRole("link", { name: "Ajustes", exact: true }).click();
  await expect(page).toHaveURL(/\/ajustes$/);
  await expect(groupHeading(page, "Tu embarazo")).toBeVisible();

  await page.goto("/ajustes?cuenta=borrada");
  await expect(page).toHaveURL(/\/cuenta\?cuenta=borrada$/);
});
