import { expect, test, type Page } from "@playwright/test";

import { localDateInput } from "./helpers/dates";
import { completeOnboarding } from "./helpers/onboarding";
import { openHomeSection } from "./helpers/homeSections";

// Plan 2.7, one name per thing: "Avisos" (never "Notificaciones"), "Fotos",
// and no bump wording on the photo tool once the baby is born. Screen text
// only; the route stays /herramientas/fotos.

async function recordBirth(page: Page) {
  const card = page.getByRole("region", { name: "¿Ya nació tu bebé?" });
  await card.getByRole("button", { name: "Sí, ya nació" }).click();
  await card.getByLabel("¿Qué día nació?").fill(localDateInput(-3));
  await card.getByRole("button", { name: "Guardar la fecha" }).click();
  await expect(page.getByRole("heading", { name: /Tu bebé tiene/ })).toBeVisible();
}

test("Ajustes names the push group «Avisos», not «Notificaciones»", async ({ page, context }) => {
  // A deployment with push configured, so the group renders at all.
  await context.route("**/api/v1/push", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ publicKey: "BNtestkey" }) })
      : route.continue(),
  );
  await completeOnboarding(page);
  await page.goto("/ajustes");
  await expect(page.locator("#avisos")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Avisos", level: 2 })).toBeVisible();
  await expect(page.getByText(/notificaciones/i)).toHaveCount(0);
});

test("while pregnant the photo tool is «Fotos» and still speaks of the bump", async ({ page }) => {
  await completeOnboarding(page, { daysAgo: 262 });
  await openHomeSection(page, "Herramientas");
  await expect(page.getByRole("link", { name: /^Fotos Diario de tu panza$/ })).toBeVisible();

  await page.goto("/herramientas");
  await expect(page.getByRole("link", { name: /^Fotos.*tu panza/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /Diario de fotos/ })).toHaveCount(0);

  await page.goto("/herramientas/fotos");
  await expect(page.getByRole("heading", { name: "Fotos", level: 1 })).toBeVisible();
  await expect(page.getByText("Seguí el crecimiento de tu panza semana a semana.")).toBeVisible();
});

test("in baby mode the photo tool no longer says «panza»", async ({ page }) => {
  await completeOnboarding(page, { daysAgo: 262 });
  await recordBirth(page);

  await expect(page.getByRole("link", { name: /^Fotos Recuerdos de tu bebé$/ })).toBeVisible();
  await expect(page.getByText("Diario de tu panza")).toHaveCount(0);

  await page.goto("/herramientas");
  const tile = page.getByRole("link", { name: /^Fotos/ });
  await expect(tile).toContainText("Guardá los recuerdos de tu bebé.");
  await expect(tile).not.toContainText("panza");

  await page.goto("/herramientas/fotos");
  await expect(page.getByRole("heading", { name: "Fotos", level: 1 })).toBeVisible();
  await expect(page.getByText("Guardá los recuerdos de tu bebé.")).toBeVisible();
  await expect(page.getByText(/panza/)).toHaveCount(0);
});
