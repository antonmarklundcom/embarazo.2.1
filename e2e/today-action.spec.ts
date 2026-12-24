import { expect, test, type Page } from "@playwright/test";

import { localDateInput } from "./helpers/dates";
import { completeOnboarding, dismissSetupCards } from "./helpers/onboarding";

// Plan 2.11 — Hoy answers "what today". The rule is lib/home/todayAction.ts;
// this checks where its answer lands on the real screen.

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const hero = (page: Page) => page.getByRole("region", { name: "El desarrollo de tu bebé" });
const slot = (page: Page) => page.getByRole("region", { name: "Para hoy" });

async function saveControl(page: Page, daysAhead: number) {
  const card = page.getByRole("region", { name: "Próximo control" });
  await card.getByRole("button", { name: /^(Anotar|Cambiar|Actualizar)$/ }).click();
  await card.getByLabel("Fecha del control").fill(localDateInput(daysAhead));
  await card.getByRole("button", { name: "Guardar" }).click();
  await expect(card.getByRole("button", { name: /^(Cambiar|Actualizar)$/ })).toBeVisible();
}

test("with no control saved, the card keeps its place under «Hoy» and nothing new leads", async ({ page }) => {
  await completeOnboarding(page);
  const card = page.getByRole("region", { name: "Próximo control" });
  await expect(card).toContainText("Todavía no anotaste ninguno");
  await expect(card).toHaveCount(1);
  await expect(hero(page).getByRole("region", { name: "Próximo control" })).toHaveCount(0);
  await expect(slot(page)).toHaveCount(0);
});

test("a control tomorrow leads Hoy; one in ten days goes back to its usual place", async ({ page }) => {
  await completeOnboarding(page);
  await saveControl(page, 1);
  await expect(hero(page).getByRole("region", { name: "Próximo control" })).toContainText("Es mañana");
  await expect(page.getByRole("region", { name: "Próximo control" })).toHaveCount(1);

  await saveControl(page, 10);
  await expect(slot(page)).toHaveCount(0);
  const card = page.getByRole("region", { name: "Próximo control" });
  await expect(card).toHaveCount(1);
  await expect(card).toContainText("En 10 días");
  await expect(hero(page).getByRole("region", { name: "Próximo control" })).toHaveCount(0);
});

test("with a far control and a photo from an earlier week, the next action is this week's photo", async ({ page }) => {
  // 140 days: week 21. The photo is saved now, so it is this week's: nothing yet.
  await completeOnboarding(page, { daysAgo: 140 });
  await saveControl(page, 10);
  await page.goto("/herramientas/fotos");
  await page.setInputFiles('input[type="file"]', { name: "f.png", mimeType: "image/png", buffer: PNG });
  await expect(page.getByRole("button", { name: "Ver foto de la semana 21" })).toBeVisible();
  // Move that photo to week 20 on the phone, as if she had taken it last week.
  await page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("mibebe");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const store = database.transaction("photoEntries", "readwrite").objectStore("photoEntries");
      const cursor = store.openCursor();
      cursor.onsuccess = () => {
        const c = cursor.result;
        if (!c) return resolve();
        c.update({ ...c.value, week: 20 });
        c.continue();
      };
      cursor.onerror = () => reject(cursor.error);
    });
    database.close();
  });

  // Hoy shows one optional card (lib/home/optionalCard.ts): the photo comes
  // after the setup questions and this trimester's to-dos, so clear both.
  await page.goto("/herramientas/checklist");
  const section = page.locator("section", { has: page.getByRole("heading", { name: "Por trimestre" }) });
  await expect(section.getByRole("button", { name: /^Hecha: semana/ }).first()).toBeVisible();
  const open = section.getByRole("button", { name: /^Hecha: semana/, pressed: false });
  while ((await open.count()) > 0) {
    const before = await open.count();
    await open.first().click();
    await expect(open).toHaveCount(before - 1);
  }
  await page.goto("/");
  await dismissSetupCards(page);
  await expect(page.getByRole("region", { name: "Para hacer" })).toHaveCount(0);
  const action = hero(page).getByRole("region", { name: "Para hoy" });
  await expect(action).toContainText("¿Sacás la foto de tu semana 21?");
  await action.getByRole("link", { name: "Ir a Fotos" }).click();
  await expect(page).toHaveURL(/\/herramientas\/fotos$/);
});

test("with a far control and no photos, Hoy shows nothing new", async ({ page }) => {
  await completeOnboarding(page, { daysAgo: 140 });
  await saveControl(page, 10);
  await page.reload();
  await expect(page.getByRole("region", { name: "Próximo control" })).toContainText("En 10 días");
  await expect(slot(page)).toHaveCount(0);
});
