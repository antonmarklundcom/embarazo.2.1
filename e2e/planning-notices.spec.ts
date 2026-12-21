import { test, expect } from "@playwright/test";

import { completeOnboarding } from "./helpers/onboarding";

// S11 / S01: "Planeando" stops pregnancy notices.

test("switching to Planeando says that pregnancy notices stop", async ({ page }) => {
  await completeOnboarding(page, { daysAgo: 150 });
  await page.goto("/ajustes");
  const line = page.getByText("En este modo no te mandamos avisos del embarazo.");
  await expect(line).toHaveCount(0);
  await page.getByRole("button", { name: "Planeando / buscando" }).click();
  await expect(line).toBeVisible();
});
