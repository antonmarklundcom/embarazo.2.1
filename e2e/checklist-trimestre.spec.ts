import AxeBuilder from "@axe-core/playwright";
import { test, expect, type Page } from "@playwright/test";

import { completeOnboarding, dismissSetupCards } from "./helpers/onboarding";

async function seriousViolations(page: Page, selector: string): Promise<string[]> {
  const results = await new AxeBuilder({ page })
    .include(selector)
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  return results.violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .map((v) => `${v.id} (${v.nodes.length})`);
}

// The checklist's view by trimester: the week tips that are to-dos, grouped,
// opening on her trimester, each a link to the week it comes from.

test("the checklist opens on her trimester and each to-do links to its week", async ({ page }) => {
  // 70 days since the last period: week 11, first trimester.
  await completeOnboarding(page, { daysAgo: 70 });
  await page.goto("/herramientas/checklist");

  const section = page.locator("section", { has: page.getByRole("heading", { name: "Por trimestre" }) });
  await expect(section).toBeVisible();
  await expect(section.getByRole("button", { name: "Primero" })).toHaveAttribute("aria-pressed", "true");
  expect(await section.locator('a[href^="/semana/"]').count()).toBeGreaterThanOrEqual(5);

  await section.getByRole("button", { name: "Tercero" }).click();
  await expect(section.getByText("Tercer trimestre")).toBeVisible();
  const bag = section.locator('a[href="/semana/32"]');
  await expect(bag).toContainText("bolso del parto");
  await bag.click();
  await expect(page).toHaveURL(/\/semana\/32$/);
  await expect(page.getByText("Dejá listo el bolso del parto").first()).toBeVisible();
});

// Wave 3 item 3.5: the to-dos are tickable, the tick is kept on her phone, and
// Hoy shows one open to-do from her trimester.

test("a trimester to-do can be ticked, stays ticked after a reload, and can be unticked", async ({ page }) => {
  await completeOnboarding(page, { daysAgo: 70 });
  await page.goto("/herramientas/checklist");

  const section = page.locator("section", { has: page.getByRole("heading", { name: "Por trimestre" }) });
  const tick = section.getByRole("button", { name: "Hecha: semana 8" });
  await expect(tick).toHaveAttribute("aria-pressed", "false");
  await expect(section.getByText("0 de 5 hechas")).toBeVisible();

  await tick.click();
  await expect(tick).toHaveAttribute("aria-pressed", "true");
  await expect(section.getByText("1 de 5 hechas")).toBeVisible();
  // Ticking is not following the link.
  await expect(page).toHaveURL(/\/herramientas\/checklist$/);

  await page.reload();
  await expect(section.getByRole("button", { name: "Hecha: semana 8" })).toHaveAttribute("aria-pressed", "true");
  // The other to-dos and the bag list are untouched.
  await expect(section.getByRole("button", { name: "Hecha: semana 11" })).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByRole("button", { name: "Cédula de identidad" })).toHaveAttribute("aria-pressed", "false");

  await section.getByRole("button", { name: "Hecha: semana 8" }).click();
  await expect(section.getByRole("button", { name: "Hecha: semana 8" })).toHaveAttribute("aria-pressed", "false");
  await expect(section.getByText("0 de 5 hechas")).toBeVisible();

  expect(await seriousViolations(page, "section[aria-labelledby='checklist-trimestre']")).toEqual([]);
});

test("Hoy shows one open to-do; ticking it there brings the next and ticks the list", async ({ page }) => {
  // Week 11: the first-trimester to-dos are weeks 3, 4, 8, 11 and 13.
  await completeOnboarding(page, { daysAgo: 70 });
  // Plan 2.1: Hoy shows one optional card; the setup questions come first.
  await dismissSetupCards(page);

  const card = page.getByRole("region", { name: "Para hacer" });
  await expect(card).toBeVisible();
  await expect(card.getByRole("link", { name: "Semana 11", exact: true })).toBeVisible();
  expect(await seriousViolations(page, "section[aria-labelledby='para-hacer']")).toEqual([]);

  await card.getByRole("button", { name: "Ya lo hice" }).click();
  await expect(card.getByRole("link", { name: "Semana 8", exact: true })).toBeVisible();

  await card.getByRole("link", { name: "Ver la lista" }).click();
  await expect(page).toHaveURL(/\/herramientas\/checklist$/);
  const section = page.locator("section", { has: page.getByRole("heading", { name: "Por trimestre" }) });
  await expect(section.getByRole("button", { name: "Hecha: semana 11" })).toHaveAttribute("aria-pressed", "true");
  await expect(section.getByRole("button", { name: "Hecha: semana 8" })).toHaveAttribute("aria-pressed", "false");
});

test("Hoy shows no to-do once every one of her trimester is done", async ({ page }) => {
  await completeOnboarding(page, { daysAgo: 70 });
  await page.goto("/herramientas/checklist");
  const section = page.locator("section", { has: page.getByRole("heading", { name: "Por trimestre" }) });
  for (const week of [3, 4, 8, 11, 13]) {
    await section.getByRole("button", { name: `Hecha: semana ${week}` }).click();
    await expect(section.getByRole("button", { name: `Hecha: semana ${week}` })).toHaveAttribute("aria-pressed", "true");
  }

  await page.goto("/");
  // The rest of "Hoy" has rendered, and the card is not among it.
  await expect(page.getByRole("heading", { name: "Hoy", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Tip de hoy" })).toBeVisible();
  // The card's chunk and her ticks load after the tip; let them land first.
  await page.waitForTimeout(1500);
  await expect(page.getByRole("region", { name: "Para hacer" })).toHaveCount(0);
});
