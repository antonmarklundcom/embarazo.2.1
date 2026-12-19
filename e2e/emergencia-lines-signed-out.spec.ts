import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { completeOnboarding } from "./helpers/onboarding";

async function prepare(page: Page, context: BrowserContext, born: boolean, consent: boolean) {
  await completeOnboarding(page, { daysAgo: born ? 276 : 140 });
  const account = { current: "owner" as string | null };
  await context.route("**/api/v1/auth-status", route => route.fulfill({
    json: {
      providers: ["google"], credentialsAvailable: false, accountRequired: true,
      signedIn: account.current !== null, accountId: account.current,
    },
  }));
  await page.goto("/ajustes");
  await expect.poll(() => page.evaluate(() => localStorage.getItem("mibebe.auth.offline.v1"))).not.toBeNull();
  if (consent) {
    const toggle = page.getByRole("switch", { name: /Mostrar mis datos de emergencia/ });
    await expect(toggle).toBeVisible();
    await expect(toggle).not.toBeChecked();
    await toggle.click();
    await expect(toggle).toBeChecked();
  }
  await page.evaluate(async afterBirth => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open("mibebe");
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = database.transaction(["profile", "pregnancy", "clinical"], "readwrite");
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      const profiles = tx.objectStore("profile");
      const first = profiles.openCursor();
      first.onsuccess = () => {
        const cursor = first.result!;
        cursor.update({ ...cursor.value, sanatorioName: "Hospital Demo", sanatorioPhone: "0981111222" });
      };
      tx.objectStore("clinical").add({ bloodType: "AB+", allergies: "Alergia Demo", notes: "Nota privada Demo" });
      if (afterBirth) {
        const pregnancy = tx.objectStore("pregnancy").openCursor();
        pregnancy.onsuccess = () => {
          const cursor = pregnancy.result!;
          cursor.update({ ...cursor.value, birthDate: Date.now() - 3 * 86400000, birthRecordedAt: Date.now() });
        };
      }
    });
    database.close();
  }, born);
  await page.goto("/emergencia");
  await expect(page.getByText("Hospital Demo", { exact: false })).toBeVisible();
  await expect(page.getByText("Alergia Demo", { exact: true })).toBeVisible();
  await expect(page.getByText(born ? /Explicá a quién le pasa/ : /Estoy embarazada de/)).toBeVisible();
  const main = page.locator("main");
  await expect(main.locator("ol")).toHaveCount(1);
  await expect(main.locator('a[href="/guias/senales-de-alarma-embarazo"]')).toHaveCount(born ? 0 : 1);
  for (const name of ["Señales de alarma después del parto", "Señales de alarma en tu bebé"]) {
    const section = main.getByRole("region", { name });
    if (born) await expect(section).toBeVisible();
    else await expect(section).toHaveCount(0);
  }
  if (born) await expect(main.getByText(/Mi bebé tiene/)).toBeVisible();
  await expect(page.locator('main input[type="tel"]')).toHaveCount(1);
  const headings = page.locator("main section").filter({ has: page.locator('input, a[href="tel:0981111222"]') })
    .locator("h2");
  await expect(headings).toHaveCount(2);
  const cards = await headings.allTextContents();
  return { account, cards };
}

async function checkDetails(page: Page, cards: string[], readOnly: boolean) {
  const main = page.locator("main");
  if (readOnly) {
    await expect(main.getByText(/Hospital Demo/)).toBeVisible();
    await expect(main.locator('a[href="tel:0981111222"]')).toBeVisible();
    await expect(main.getByText("AB+", { exact: true })).toBeVisible();
    await expect(main.getByText("Alergia Demo", { exact: true })).toBeVisible();
  } else {
    await expect(main.locator("input, textarea")).toHaveCount(0);
    await expect(main.getByText(/Hospital Demo|0981111222|AB\+|Alergia Demo|Grupo sanguíneo:|Alergias:/)).toHaveCount(0);
    await expect(main.locator('a[href*="981111222"]')).toHaveCount(0);
    await expect(main.getByText(cards[0]!, { exact: true })).toHaveCount(0);
    await expect(main.getByText("Tus datos de emergencia aparecen cuando iniciás sesión.")).toBeVisible();
  }
  await expect(main.getByText(cards[1]!, { exact: true })).toHaveCount(0);
  await expect(main.locator("input, textarea")).toHaveCount(0);
  await expect(main.getByText(/^(Editar|Guardar)$/)).toHaveCount(0);
  await expect(main.locator('a[href="/guias/senales-de-alarma-embarazo"]')).toBeVisible();
  await expect(main.getByRole("region", { name: "Señales de alarma después del parto" })).toBeVisible();
  await expect(main.getByRole("region", { name: "Señales de alarma en tu bebé" })).toBeVisible();
  await expect(main.locator("ol")).toHaveCount(2);
  for (const name of ["Durante el embarazo", "Después del parto"]) {
    await expect(main.getByRole("heading", { name, exact: true })).toBeVisible();
  }
  await expect(main.locator("section").filter({ has: page.locator("ol") }).locator(":scope > div, :scope > p")
    .filter({ hasNotText: /Grupo sanguíneo:|Alergias:/ })).toHaveCount(0);
  await expect(main.getByText(/Nota privada Demo|Estoy embarazada de|Explicá a quién le pasa|Si necesitás atención para|Mi bebé tiene|Tu bebé tiene|di a luz|nació hace/i)).toHaveCount(0);
  await expect(main.locator('a[href="tel:155"]')).toBeVisible();
}

async function checkPublic(page: Page, cards: string[], readOnly: boolean) {
  await page.goto("/emergencia");
  await checkDetails(page, cards, readOnly);
  // Repeat after the fresh account decision so an initial public render
  // cannot mask a disclosure once hydration finishes.
  await expect.poll(() => page.evaluate(() => localStorage.getItem("mibebe.auth.offline.v1"))).toBeNull();
  await checkDetails(page, cards, readOnly);

  // Simulate a stale offline grant again so the week assertion also waits
  // for the fresh account decision before inspecting the public index.
  await page.evaluate(() => localStorage.setItem("mibebe.auth.offline.v1", JSON.stringify({ accountId: "owner", at: Date.now() })));
  await page.goto("/semana");
  await expect.poll(() => page.evaluate(() => localStorage.getItem("mibebe.auth.offline.v1"))).toBeNull();
  await expect(page.getByRole("heading", { name: "Semana a semana", exact: true })).toBeVisible();
  await expect(page.getByText(/Tu bebé tiene|Tu embarazo, semana a semana/)).toHaveCount(0);
  await expect(page).toHaveURL(/\/semana$/);
}

for (const born of [false, true]) {
  for (const consent of [false, true]) {
    test(`${born ? "postpartum" : "pregnancy"} signed out with consent ${consent}`, async ({ page, context }) => {
      const { account, cards } = await prepare(page, context, born, consent);
      account.current = null;
      await checkPublic(page, cards, consent);
    });
  }
}

for (const consent of [false, true]) {
  test(`another account cannot see this phone's details with consent ${consent}`, async ({ page, context }) => {
    const { account, cards } = await prepare(page, context, true, consent);
    account.current = "other";
    await checkPublic(page, cards, false);
  });
}

test("a signed-out phone opens consented details read-only without a signal", async ({ page, context }) => {
  const { account, cards } = await prepare(page, context, true, true);
  account.current = null;
  await page.evaluate(() => localStorage.removeItem("mibebe.auth.offline.v1"));
  let release!: () => void;
  const offline = new Promise<void>(resolve => { release = resolve; });
  await context.route("**/api/v1/auth-status", async route => {
    await offline;
    await route.abort();
  });
  const checking = page.waitForRequest(request => request.url().endsWith("/api/v1/auth-status"));
  try {
    await page.goto("/emergencia");
    await checking;
    await context.setOffline(true);
    release();
    await checkDetails(page, cards, true);
  } finally {
    release();
    await context.setOffline(false);
  }
});

test("verified owner sees and edits emergency contacts offline", async ({ page, context }) => {
  await prepare(page, context, false, false);
  const hospital = page.locator("main section").filter({ has: page.locator('a[href="tel:0981111222"]') });
  await hospital.getByRole("button", { name: /Editar/ }).click();
  const editor = page.locator("main section").filter({ has: page.getByPlaceholder("Ej. Hospital Regional") });
  await editor.getByPlaceholder("Ej. Hospital Regional").fill("Hospital sin señal");
  await context.route("**/api/v1/auth-status", route => route.abort());
  await context.setOffline(true);
  try {
    const failed = page.waitForEvent("requestfailed", request => request.url().endsWith("/api/v1/auth-status"));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await failed;
    await expect(editor.getByPlaceholder("Ej. Hospital Regional")).toHaveValue("Hospital sin señal");
    await expect(page.getByText("Alergia Demo", { exact: true })).toBeVisible();
    await editor.getByRole("button", { name: /Guardar/ }).click();
    await expect(hospital.getByText(/Hospital sin señal/)).toBeVisible();
  } finally {
    await context.setOffline(false);
  }
});
