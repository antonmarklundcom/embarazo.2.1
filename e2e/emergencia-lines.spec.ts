import { test, expect } from "@playwright/test";

import { completeOnboarding } from "./helpers/onboarding";

// /emergencia — the help lines below the alarm list. Línea 155 (MSPBS, mental
// health) and Línea 137 (Ministerio de la Mujer, SOS Mujer: domestic and family
// violence) are both curated in lib/seed/recomendados.json; this pins that each
// one dials its own number from the screen a woman opens when something is
// already wrong.

test("the emergency screen dials 155 and 137 directly", async ({ page }) => {
  await completeOnboarding(page, { daysAgo: 140 });
  await page.goto("/emergencia");

  await expect(page.getByRole("link", { name: /Línea 155/ })).toHaveAttribute("href", "tel:155");

  const violence = page.getByRole("region", { name: "Si alguien te hace daño" });
  await expect(violence).toBeVisible();
  await expect(violence.getByRole("link", { name: /Línea 137/ })).toHaveAttribute(
    "href",
    "tel:137",
  );
});

test("an unbound account-free preview can edit and reopen a local emergency contact", async ({ page, context }) => {
  await completeOnboarding(page, { daysAgo: 140 });
  await context.route("**/api/v1/auth-status", route => route.fulfill({
    json: { accountRequired: false, signedIn: false, accountId: null, providers: [] },
  }));
  await page.goto("/emergencia");
  const main = page.locator("main");
  await expect(main.getByText(/Estoy embarazada de/)).toBeVisible();
  const editor = main.locator("section").filter({ has: page.getByPlaceholder("Ej. Hospital Regional") });
  await editor.getByPlaceholder("Ej. Hospital Regional").fill("Hospital Demo");
  await editor.locator('input[type="tel"]').fill("0981111222");
  await editor.getByRole("button", { name: /Guardar/ }).click();
  await expect(main.locator('a[href="tel:0981111222"]')).toBeVisible();
  await page.reload();
  await expect(main.getByText(/Hospital Demo/)).toBeVisible();
  await expect(main.getByRole("button", { name: /Editar/ })).toBeVisible();
  await expect(main.getByRole("region", { name: "Señales de alarma después del parto" })).toHaveCount(0);
});

test("without onboarding the emergency guide stays mounted through an offline check", async ({ page, context }) => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const checking = page.waitForRequest(request => request.url().endsWith("/api/v1/auth-status"));
  await context.route("**/api/v1/auth-status", async route => {
    await pending;
    await route.abort();
  });
  await page.goto("/emergencia");
  await checking;
  const main = page.locator("main");
  const lines = main.locator('a[href^="tel:"]');
  await expect(lines.first()).toBeVisible();
  const first = await lines.first().elementHandle();
  await expect(main.locator("ol li").first()).toBeVisible();
  const failed = page.waitForEvent("requestfailed", request => request.url().endsWith("/api/v1/auth-status"));
  try {
    await context.setOffline(true);
    release();
    await failed;
    expect(await first?.evaluate(link => link.isConnected)).toBe(true);
    expect(await lines.count()).toBeGreaterThan(2);
    await expect(main.locator('a[href="tel:155"]')).toBeVisible();
    await expect(main.locator('a[href="tel:137"]')).toBeVisible();
    await expect(main.locator("ol")).toHaveCount(2);
    await expect(main.getByRole("region", { name: "Señales de alarma después del parto" })).toBeVisible();
    await expect(main.getByRole("region", { name: "Señales de alarma en tu bebé" })).toBeVisible();
    await expect(main.locator("ul li").first()).toBeVisible();
    await expect(main.locator('a[href="/guias/senales-de-alarma-embarazo"]')).toBeVisible();
    await expect(main.locator("input")).toHaveCount(0);
  } finally {
    release();
    await context.setOffline(false);
  }
});
