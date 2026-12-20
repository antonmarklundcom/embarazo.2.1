import { expect, test } from "@playwright/test";

import { localDateInput } from "./helpers/dates";
import { completeOnboarding } from "./helpers/onboarding";
import { openHomeSection } from "./helpers/homeSections";

// Growth plan item 9 ("Ya nació", G1): the birth date on the pregnancy record.

const localInput = (daysAgo: number) => localDateInput(-daysAgo);

test("before week 37 Hoy does not ask, it only shows a quiet link", async ({ page }) => {
  // 245 days: 35+0, week 36.
  await completeOnboarding(page, { daysAgo: 245 });
  await expect(page.getByText("Tip de hoy")).toBeVisible();
  await expect(page.getByRole("region", { name: "¿Ya nació tu bebé?" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "¿Ya nació tu bebé?" })).toBeVisible();
});

test("before 22+0 there is no link, because no birth date could be accepted", async ({ page }) => {
  // 150 days: 21+3, week 22.
  await completeOnboarding(page, { daysAgo: 150 });
  await expect(page.getByText("Tip de hoy")).toBeVisible();
  await expect(page.getByRole("button", { name: "¿Ya nació tu bebé?" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "¿Ya nació tu bebé?" })).toHaveCount(0);
});

test("from 22+0 the quiet link on Hoy opens the form and records an early birth", async ({ page }) => {
  // 210 days: 30+0, week 31.
  await completeOnboarding(page, { daysAgo: 210 });
  const link = page.getByRole("button", { name: "¿Ya nació tu bebé?" });
  await link.click();
  const card = page.getByRole("region", { name: "¿Ya nació tu bebé?" });
  await expect(card).toBeVisible();
  // "Todavía no" goes back to the quiet link, nothing saved.
  await card.getByRole("button", { name: "Todavía no" }).click();
  await expect(card).toHaveCount(0);
  await link.click();
  await card.getByLabel("¿Qué día nació?").fill(localInput(1));
  await card.getByRole("button", { name: "Guardar la fecha" }).click();
  await expect(page.getByRole("heading", { name: "Tu bebé tiene 1 día" })).toBeVisible();
  await expect(page.getByRole("button", { name: "¿Ya nació tu bebé?" })).toHaveCount(0);
});

test("from week 37 the card shows and the quiet link does not", async ({ page }) => {
  await completeOnboarding(page, { daysAgo: 262 });
  await expect(page.getByRole("region", { name: "¿Ya nació tu bebé?" })).toBeVisible();
  await expect(page.getByRole("button", { name: "¿Ya nació tu bebé?" })).toHaveCount(0);
});

test("from week 37 she records the birth date, and can undo it from Ajustes", async ({ page }) => {
  // 262 days: 37+3, week 38.
  await completeOnboarding(page, { daysAgo: 262 });

  const card = page.getByRole("region", { name: "¿Ya nació tu bebé?" });
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "Sí, ya nació" }).click();

  // Never in the future.
  const date = card.getByLabel("¿Qué día nació?");
  await expect(date).toHaveAttribute("max", localInput(0));
  await date.fill(localInput(2));
  await card.getByRole("button", { name: "Guardar la fecha" }).click();

  // G2: Hoy is now about the baby.
  await expect(page.getByRole("heading", { name: "Tu bebé tiene 2 días" })).toBeVisible();
  await expect(card).toHaveCount(0);

  // It survives a reload: it is on the pregnancy record, not in component state.
  await page.reload();
  await expect(page.getByRole("heading", { name: "Tu bebé tiene 2 días" })).toBeVisible();

  await page.goto("/ajustes");
  const settings = page.getByRole("region", { name: "Fecha de nacimiento" });
  await expect(settings.getByLabel("Fecha de nacimiento")).toHaveValue(localInput(2));
  await settings.getByRole("button", { name: "Deshacer «Ya nació»" }).click();
  await expect(settings.getByRole("button", { name: "Registrar el nacimiento" })).toBeVisible();

  await page.goto("/");
  await expect(page.getByRole("region", { name: "¿Ya nació tu bebé?" })).toBeVisible();
  await expect(page.getByRole("heading", { name: /Tu bebé tiene/ })).toHaveCount(0);
});

test("the baby home: age, the four cards, alarm signs to /emergencia, and no missing picture", async ({ page }) => {
  await completeOnboarding(page, { daysAgo: 262 });
  const card = page.getByRole("region", { name: "¿Ya nació tu bebé?" });
  await card.getByRole("button", { name: "Sí, ya nació" }).click();
  await card.getByLabel("¿Qué día nació?").fill(localInput(10));
  await card.getByRole("button", { name: "Guardar la fecha" }).click();

  await expect(page.getByRole("heading", { name: "Tu bebé tiene 1 semana" })).toBeVisible();
  for (const name of ["Vacunas", "Trámites", "Alimentación y sueño", "Señales de alarma en tu bebé"]) {
    await expect(page.getByRole("region", { name })).toBeVisible();
  }
  // The vaccine card lists no calendar until a sourced one exists.
  await expect(page.getByRole("region", { name: "Vacunas" })).toContainText("libreta de vacunación");
  await expect(page.getByRole("region", { name: "Trámites" }).getByRole("link")).toHaveAttribute(
    "href",
    "/guias/despues-del-nacimiento-tramites",
  );
  // The age-band picture (0–2 months) loads; the drawn face is only the fallback.
  const hero = page.getByRole("region", { name: "Tu bebé" });
  const picture = hero.locator('img[data-canonical-src="/assets/bebe/bebe-0-2-meses.webp"]');
  await expect(picture).toBeVisible();
  await expect(picture).toHaveAttribute("alt", /\S/);
  await expect(picture).not.toHaveAttribute("aria-hidden", "true");
  await expect.poll(() => picture.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
  // The pregnancy hero is gone, the mood check-in stays.
  await expect(page.getByText("Tip de hoy")).toHaveCount(0);

  const alarm = page.getByRole("region", { name: "Señales de alarma en tu bebé" }).getByRole("link");
  expect(await alarm.count()).toBeGreaterThan(4);
  await alarm.first().click();
  await expect(page).toHaveURL(/\/emergencia$/);
  await expect(page.getByRole("region", { name: "Señales de alarma después del parto" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Señales de alarma en tu bebé" })).toBeVisible();
  await expect(page.getByText("Estoy embarazada de", { exact: false })).toHaveCount(0);
  await expect(page.getByText("Mi bebé tiene 10 días.", { exact: false })).toBeVisible();
});

test("a mother can record a premature birth in Settings before the Hoy prompt appears", async ({ page }) => {
  await completeOnboarding(page, { daysAgo: 210 });
  await expect(page.getByRole("region", { name: "¿Ya nació tu bebé?" })).toHaveCount(0);
  await page.goto("/ajustes");
  const settings = page.getByRole("region", { name: "Fecha de nacimiento" });
  await settings.getByRole("button", { name: "Registrar el nacimiento" }).click();
  await settings.getByLabel("Fecha de nacimiento").fill(localInput(2));
  await settings.getByRole("button", { name: "Guardar fecha de nacimiento" }).click();
  await expect(settings.getByText("Fecha de nacimiento guardada.")).toBeVisible();
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Tu bebé tiene 2 días" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Tu bebé tiene 2 días" })).toBeVisible();
});

async function recordBirth(page: import("@playwright/test").Page, daysAgo: number) {
  await completeOnboarding(page, { daysAgo: 262 });
  const card = page.getByRole("region", { name: "¿Ya nació tu bebé?" });
  await card.getByRole("button", { name: "Sí, ya nació" }).click();
  await card.getByLabel("¿Qué día nació?").fill(localInput(daysAgo));
  await card.getByRole("button", { name: "Guardar la fecha" }).click();
  await expect(page.getByRole("heading", { name: /Tu bebé tiene/ })).toBeVisible();
}

test("in baby mode the tools offer neither Pataditas nor Contracciones, but the routes still open", async ({ page }) => {
  await completeOnboarding(page, { daysAgo: 262 });
  // While pregnant both are offered, on Hoy (in its "Herramientas" row) and in Herramientas.
  await openHomeSection(page, "Herramientas");
  await expect(page.getByRole("link", { name: /^Pataditas/ })).toBeVisible();
  await page.goto("/herramientas");
  await expect(page.getByRole("link", { name: /^Pataditas/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /^Contracciones/ })).toBeVisible();

  await page.goto("/");
  const card = page.getByRole("region", { name: "¿Ya nació tu bebé?" });
  await card.getByRole("button", { name: "Sí, ya nació" }).click();
  await card.getByLabel("¿Qué día nació?").fill(localInput(3));
  await card.getByRole("button", { name: "Guardar la fecha" }).click();
  await expect(page.getByRole("heading", { name: /Tu bebé tiene/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /Pataditas/ })).toHaveCount(0);
  await expect(page.getByRole("link", { name: /Contracciones/ })).toHaveCount(0);
  await expect(page.getByRole("link", { name: /^Peso/ })).toBeVisible();

  await page.goto("/herramientas");
  await expect(page.getByRole("link", { name: /^Peso/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /Pataditas/ })).toHaveCount(0);
  await expect(page.getByRole("link", { name: /Contracciones/ })).toHaveCount(0);
  // Only those two went; the rest of the grid is where it was.
  await expect(page.getByRole("link", { name: /^Emergencia/ })).toBeVisible();

  await page.goto("/herramientas/pataditas");
  await expect(page.getByRole("heading", { name: "Pataditas" })).toBeVisible();
});

test("in baby mode /semana opens on the baby's age and offers the weeks only as a look-back", async ({ page }) => {
  await recordBirth(page, 10);
  await page.goto("/semana");

  await expect(page.getByRole("heading", { name: "Tu bebé tiene 1 semana", level: 1 })).toBeVisible();
  await expect(page.getByRole("link", { name: "Volver a Hoy" })).toHaveAttribute("href", "/");
  await expect(page.getByRole("heading", { name: "Tu embarazo, semana a semana" })).toBeVisible();
  // No redirect to a "current" pregnancy week, no current-week claim.
  await expect(page).toHaveURL(/\/semana$/);
  await expect(page.getByText(/estás en la semana/i)).toHaveCount(0);
  await expect(page.getByRole("link", { name: "38", exact: true })).toBeVisible();

  await page.getByRole("link", { name: "Volver a Hoy" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("heading", { name: "Tu bebé tiene 1 semana" })).toBeVisible();
});
