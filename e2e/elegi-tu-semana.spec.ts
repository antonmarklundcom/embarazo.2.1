import { expect, test, type BrowserContext } from "@playwright/test";
import { completeOnboarding } from "./helpers/onboarding";

async function authStatus(context: BrowserContext) {
  const account = { current: null as string | null };
  await context.route("**/api/v1/auth-status", (route) =>
    route.fulfill({
      json: {
        providers: ["google"], credentialsAvailable: false, accountRequired: true,
        signedIn: account.current !== null, accountId: account.current,
      },
    }),
  );
  return account;
}

const PERSONAL = /Estás en la|de gestación|Tu bebé tiene/;

test("a visitor picks a week from Welcome and ver todas stays public", async ({ page, context }) => {
  await authStatus(context);
  await page.goto("/cuenta");
  await page.getByRole("link", { name: "Elegí tu semana" }).click();
  await expect(page).toHaveURL(/\/semana$/);
  await expect(page.getByRole("heading", { name: "Semana a semana", exact: true })).toBeVisible();
  await page.getByRole("link", { name: "20", exact: true }).click();
  await expect(page).toHaveURL(/\/semana\/20$/);
  const all = page.getByRole("link", { name: /ver todas/ });
  await expect(all).toHaveCount(2);
  for (const link of await all.all()) await expect(link).toHaveAttribute("href", "/semana");
  await all.last().click();
  await expect(page).toHaveURL(/\/semana$/);
  await expect(page.getByRole("heading", { name: "Semana a semana", exact: true })).toBeVisible();
  await expect(page.getByText(PERSONAL)).toHaveCount(0);
});

test("signed in, ver todas opens Tu progreso; signed out again, the public list", async ({ page, context }) => {
  await completeOnboarding(page, { daysAgo: 140 });
  const account = await authStatus(context);
  account.current = "owner";

  await page.goto("/semana/8");
  const all = page.getByRole("link", { name: /ver todas/ }).first();
  await expect(all).toHaveAttribute("href", "/progreso");
  await expect.poll(() => page.evaluate(() => localStorage.getItem("mibebe.auth.offline.v1"))).not.toBeNull();
  await all.click();
  await expect(page).toHaveURL(/\/progreso$/);
  await expect(page.getByRole("heading", { name: "Tu progreso" })).toBeVisible();

  // The phone still holds her pregnancy and the grant from the visit above.
  account.current = null;
  await page.goto("/semana/8");
  for (const link of await page.getByRole("link", { name: /ver todas/ }).all()) {
    await expect(link).toHaveAttribute("href", "/semana");
  }
  await page.getByRole("link", { name: /ver todas/ }).first().click();
  await expect(page).toHaveURL(/\/semana$/);
  await expect(page.getByRole("heading", { name: "Semana a semana", exact: true })).toBeVisible();
  await expect(page.getByText(PERSONAL)).toHaveCount(0);
});
