import { expect, test } from "@playwright/test";

import { completeOnboarding, dismissSetupCards } from "./helpers/onboarding";

// Plan 2.1 follow-up — Hoy shows at most ONE optional card: a setup question
// first, then this trimester's to-do ("Para hacer"), then the photo of the
// week. The rule is lib/home/optionalCard.ts; this checks it on the screen.

const setup = (page: import("@playwright/test").Page) =>
  page.getByRole("region", { name: "Para completar cuando quieras" });
const todo = (page: import("@playwright/test").Page) => page.getByRole("region", { name: "Para hacer" });

test("a setup question and a to-do never show together; the to-do waits its turn", async ({ page }) => {
  // Week 11: there is an open first-trimester to-do.
  await completeOnboarding(page, { daysAgo: 70 });
  await expect(setup(page)).toBeVisible();
  // Give the to-do's chunk and her ticks time to land: it must stay hidden.
  await page.waitForTimeout(1500);
  await expect(todo(page)).toHaveCount(0);

  await dismissSetupCards(page);
  await expect(todo(page)).toBeVisible();
  await expect(setup(page)).toHaveCount(0);

  // Still one card after a reload: the dismissals are remembered.
  await page.reload();
  await expect(todo(page)).toBeVisible();
  await expect(setup(page)).toHaveCount(0);
});
