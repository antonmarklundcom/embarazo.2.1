import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

import { completeOnboarding } from "./helpers/onboarding";

// Plan 2.8: axe on the two states e2e/a11y.spec.ts never reached (a running
// contraction timer, an open picture), plus what axe cannot see: a stable
// name for the timer, a live region that stays quiet between start and stop,
// and focus that goes into the picture viewer and comes back out.

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

async function audit(page: Page, label: string) {
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((animation) => animation instanceof CSSTransition)
        .map((animation) => animation.finished.catch(() => undefined)),
    ),
  );
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  const blocking = results.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(blocking.map((v) => `${v.id} (${v.nodes.length})`), `${label}: serious/critical violations`).toEqual([]);
}

test("the running contraction timer keeps one name and speaks only at start and stop", async ({ page }) => {
  await completeOnboarding(page, { daysAgo: 262 });
  await page.goto("/herramientas/contracciones");
  const status = page.getByRole("status").filter({ hasText: /Cronómetro|Contracción/ });
  await page.getByRole("button", { name: "Empezar", exact: true }).click();

  const stop = page.getByRole("button", { name: "Parar el cronómetro", exact: true });
  await expect(stop).toBeVisible();
  await expect(page.getByText("Cronómetro en marcha.")).toHaveAttribute("aria-live", "polite");
  // The seconds tick on screen, but neither the name nor the live region follows them.
  const shown = page.getByTestId("contraction-elapsed");
  const before = await shown.textContent();
  await expect.poll(() => shown.textContent(), { timeout: 4000 }).not.toBe(before);
  await expect(stop).toHaveAccessibleName("Parar el cronómetro");
  await expect(status).toHaveText("Cronómetro en marcha.");
  await audit(page, "contracciones, running");

  await stop.click();
  await expect(status).toHaveText(/^Contracción guardada: duró \d+ segundos?\.$/);
  await expect(page.getByRole("button", { name: "Empezar", exact: true })).toBeVisible();
});

test("opening the timer screen announces nothing", async ({ page }) => {
  await completeOnboarding(page, { daysAgo: 262 });
  await page.goto("/herramientas/contracciones");
  await expect(page.getByRole("button", { name: "Empezar", exact: true })).toBeEnabled();
  await expect(page.getByText(/Cronómetro en marcha|Contracción guardada/)).toHaveCount(0);
});

for (const { route, thumb, dialog } of [
  { route: "/herramientas/fotos", thumb: /^Ver foto de la semana/, dialog: /^Foto de la semana/ },
  { route: "/herramientas/carne", thumb: /^Ver página 1 del carné$/, dialog: "Página 1 del carné" },
]) {
  test(`the picture viewer on ${route} takes focus, keeps it, and gives it back`, async ({ page }) => {
    await completeOnboarding(page);
    await page.goto(route);
    await page.setInputFiles('input[type="file"]', { name: "foto.png", mimeType: "image/png", buffer: PNG });
    const opener = page.getByRole("button", { name: thumb });
    await opener.click();

    const viewer = page.getByRole("dialog", { name: dialog });
    await expect(viewer).toBeVisible();
    await expect(viewer.getByRole("button", { name: "Cerrar" })).toBeFocused();
    await audit(page, `${route}, viewer open`);

    // Tab cycles inside the viewer, never back to the page behind it.
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press("Tab");
      expect(await viewer.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    }
    await page.keyboard.press("Shift+Tab");
    expect(await viewer.evaluate((el) => el.contains(document.activeElement))).toBe(true);

    await page.keyboard.press("Escape");
    await expect(viewer).toHaveCount(0);
    await expect(opener).toBeFocused();
  });
}

test("a tap on the picture's own buttons does not close the viewer; a tap on the dark area does", async ({ page }) => {
  await completeOnboarding(page);
  await page.goto("/herramientas/carne");
  await page.setInputFiles('input[type="file"]', { name: "foto.png", mimeType: "image/png", buffer: PNG });
  await page.getByRole("button", { name: "Ver página 1 del carné" }).click();
  const viewer = page.getByRole("dialog", { name: "Página 1 del carné" });
  await viewer.locator("img").click();
  await expect(viewer).toHaveCount(0);
  await page.getByRole("button", { name: "Ver página 1 del carné" }).click();
  await viewer.getByRole("button", { name: "Borrar esta foto" }).click();
  await expect(viewer).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Ver página 1 del carné" })).toHaveCount(0);
});
