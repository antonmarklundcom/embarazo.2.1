import { test, expect } from "@playwright/test";

// Plan item 4.7 — a plain link to the public week page, not an invitation.
// Desktop Chromium on Linux has no navigator.share, so the button copies.

test.use({ permissions: ["clipboard-read", "clipboard-write"] });

test("copies the public week link for a stranger, with no account", async ({ page, baseURL }) => {
  await page.goto("/semana/20");
  const button = page.getByRole("button", { name: "Compartir el enlace de la semana 20" });
  await expect(button).toBeVisible();
  await expect(page.getByText("No es una invitación: no da acceso a tu embarazo.")).toBeVisible();
  await button.click();
  await expect(page.getByRole("status").filter({ hasText: "Enlace copiado" })).toBeVisible();

  const copied = await page.evaluate(() => navigator.clipboard.readText());
  // NEXT_PUBLIC_APP_URL when the build has one, this origin otherwise.
  const url = new URL(copied);
  expect(url.pathname).toBe("/semana/20");
  expect([...url.searchParams.entries()]).toEqual([["src", "semana"]]);
  if (!process.env.NEXT_PUBLIC_APP_URL) expect(url.origin).toBe(new URL(baseURL!).origin);
});

test("the copied link never carries an invitation code, and opens the week", async ({ page, browser, baseURL }) => {
  await page.goto("/semana/33");
  await page.getByRole("button", { name: "Compartir el enlace de la semana 33" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Enlace copiado" })).toBeVisible();
  const copied = new URL(await page.evaluate(() => navigator.clipboard.readText()));
  expect(copied.href).not.toMatch(/codigo|invitacion|familia|cuenta/);

  // Opened by someone else, in a fresh browser: the public week, not the
  // sign-in or family screen.
  const other = await browser.newContext({ baseURL });
  const visitor = await other.newPage();
  await visitor.goto(`${copied.pathname}${copied.search}`);
  await expect(visitor).toHaveURL(/\/semana\/33\?src=semana$/);
  // The week page itself rendered (its own link button for week 33), no sign-in.
  await expect(visitor.getByRole("button", { name: "Compartir el enlace de la semana 33" })).toBeVisible();
  await expect(visitor).toHaveURL(/\/semana\/33\?src=semana$/);
  await other.close();
});
