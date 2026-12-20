import { test, expect } from "@playwright/test";

import { completeOnboarding } from "./helpers/onboarding";

// Plan item 4.1 — "Para conversar" on the public site: every published card,
// read-only, each with a plain wa.me link. Public without an account, and it
// shows nothing of whoever opens it, signed in or not.

test("opens for a stranger with no onboarding, no account and no cookie", async ({ page }) => {
  const response = await page.goto("/conversar");
  expect(response?.status()).toBe(200);
  // The page itself sets no cookie.
  expect(response?.headers()["set-cookie"]).toBeUndefined();
  expect(await page.context().cookies()).toEqual([]);

  await expect(page.getByRole("heading", { name: "Para conversar", level: 1 })).toBeVisible();
  await expect(page.locator("li[data-card-id]")).toHaveCount(36);
  // Not the app: no bottom nav, no SOS pill, no sign-in redirect.
  await expect(page).toHaveURL(/\/conversar$/);
  await expect(page.getByRole("navigation", { name: /Navegación/ })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "SOS" })).toHaveCount(0);
});

test("every card has a plain WhatsApp link carrying its question and no tracking", async ({ page }) => {
  await page.goto("/conversar");
  const cards = page.locator("li[data-card-id]");
  const count = await cards.count();
  expect(count).toBe(36);
  for (let i = 0; i < count; i++) {
    const card = cards.nth(i);
    const question = (await card.locator("p").first().textContent())!.trim();
    const href = (await card.locator('a[href^="https://wa.me/"]').getAttribute("href"))!;
    const url = new URL(href);
    expect(url.pathname).toBe("/");
    expect([...url.searchParams.keys()]).toEqual(["text"]);
    const text = url.searchParams.get("text")!;
    expect(text.startsWith(question)).toBe(true);
    expect(text).not.toMatch(/[?&](src|utm_[a-z]+|fbclid|gclid)=/);
  }
});

test("ends on a link into the app", async ({ page }) => {
  await page.goto("/conversar");
  await expect(page.getByRole("heading", { name: "Seguí en la app" })).toBeVisible();
  await expect(page.getByRole("link", { name: /^Abrir / })).toHaveAttribute("href", "/");
});

test("never shows her own marks or data, even on a phone that has them", async ({ page }) => {
  await completeOnboarding(page, { babyName: "Valentina" });
  // Mark a card in the private tool, as she would.
  await page.goto("/herramientas/conversar");
  const id = await page.locator("#conversar-pregunta").getAttribute("data-card-id");
  await page.getByRole("button", { name: "Ya lo hablamos" }).click();
  await expect(page.getByText("1 hablada")).toBeVisible();

  await page.goto("/conversar");
  await expect(page.locator("li[data-card-id]")).toHaveCount(36);
  // The card she marked is there like every other, with no mark.
  await expect(page.locator(`li[data-card-id="${id}"]`)).toBeVisible();
  await expect(page.getByText("Ya lo hablamos")).toHaveCount(0);
  await expect(page.getByText(/hablada/)).toHaveCount(0);
  await expect(page.locator("[aria-pressed]")).toHaveCount(0);
  await expect(page.getByText("Valentina")).toHaveCount(0);
  // The links carry only the fixed question.
  const hrefs = await page.locator('a[href^="https://wa.me/"]').evaluateAll((links) =>
    links.map((link) => link.getAttribute("href") ?? ""),
  );
  for (const href of hrefs) expect(decodeURIComponent(href)).not.toContain("Valentina");
});
