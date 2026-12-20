import { expect, test } from "@playwright/test";

import { completeOnboarding } from "./helpers/onboarding";

// Plan item 4.5 — "tus datos viven en este teléfono" in Ajustes, above the
// backup card, while the app is not installed (a plain browser tab is not
// standalone). Dismissed once, it stays dismissed on this phone.

test("the notice shows in a browser tab, points at the backup card, and stays dismissed", async ({ page }) => {
  await completeOnboarding(page);
  await page.goto("/ajustes");
  const notice = page.getByTestId("data-on-phone-notice");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("Tus datos viven en este teléfono");

  await notice.getByRole("link", { name: "Descargar una copia" }).click();
  await expect(page).toHaveURL(/#copia-de-seguridad$/);
  await expect(page.getByRole("heading", { name: "Copia de seguridad" })).toBeInViewport();

  await notice.getByRole("button", { name: "Entendido" }).click();
  await expect(notice).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Copia de seguridad" })).toBeVisible();
  await expect(page.getByTestId("data-on-phone-notice")).toHaveCount(0);
});

test("opposite: an installed app with persistent storage shows no notice", async ({ page }) => {
  await page.addInitScript(() => {
    const original = window.matchMedia.bind(window);
    window.matchMedia = (query: string) =>
      query.includes("display-mode: standalone")
        ? ({ matches: true, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false } as MediaQueryList)
        : original(query);
    Object.defineProperty(navigator, "storage", {
      configurable: true,
      value: { ...navigator.storage, persisted: async () => true, persist: async () => true, estimate: navigator.storage?.estimate?.bind(navigator.storage) },
    });
  });
  await completeOnboarding(page);
  await page.goto("/ajustes");
  await expect(page.getByRole("heading", { name: "Copia de seguridad" })).toBeVisible();
  await expect(page.getByTestId("data-on-phone-notice")).toHaveCount(0);
});
