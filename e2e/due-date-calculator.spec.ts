import AxeBuilder from "@axe-core/playwright";
import { expect, test, type BrowserContext, type Page, type Request } from "@playwright/test";

import { localDateInput } from "./helpers/dates";

// Plan item 4.2 — the public due-date calculator, /semana/calculadora.
//
// Public for a signed-out visitor; ends on her week's public page; gives the
// same week as onboarding for the same date; and keeps the date in the tab.

const PATH = "/semana/calculadora";

async function signedOut(context: BrowserContext) {
  await context.route("**/api/v1/auth-status", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ providers: ["google"], credentialsAvailable: false, accountRequired: true, signedIn: false, accountId: null }),
  }));
}

const dateField = (page: Page) => page.locator('input[type="date"]');
const result = (page: Page) => page.getByRole("region", { name: "Tu semana y tu fecha probable de parto" });

async function calculatorText(page: Page, method: "lmp" | "ecografia", value: string): Promise<string> {
  await page.goto(PATH);
  if (method === "ecografia") await page.getByRole("radio", { name: "Ecografía (fecha probable de parto)" }).check();
  await dateField(page).fill(value);
  await expect(result(page)).toBeVisible();
  return (await result(page).locator("p").first().innerText()).replace(/\s+/g, " ");
}

async function onboardingPreview(page: Page, method: "lmp" | "ecografia", value: string): Promise<string> {
  // Plan 2.1: past the account screen (this preview's "Seguir sin cuenta"),
  // the date screen offers the due date as a button.
  await page.goto("/");
  await page.getByRole("button", { name: "Seguir sin cuenta", exact: true }).click();
  if (method === "ecografia") await page.getByRole("button", { name: "Fecha probable de parto" }).click();
  await page.locator(method === "lmp" ? "#lmp" : "#due").fill(value);
  const preview = page.getByText(/^Estás de /);
  await expect(preview).toBeVisible();
  return (await preview.innerText()).replace(/\s+/g, " ");
}

test("a signed-out visitor gets her week and due date, and lands on that week's public page", async ({ page, context }) => {
  await signedOut(context);
  await page.goto(PATH);
  await expect(page).toHaveURL(new RegExp(`${PATH}$`));
  await expect(page.getByRole("heading", { name: "¿De cuántas semanas estás?", level: 1 })).toBeVisible();
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", new RegExp(`${PATH}$`));
  await expect(page).toHaveTitle(/Calculadora de semanas de embarazo/);
  // Shared on WhatsApp it still has a picture (its openGraph block replaces the root's).
  await expect(page.locator('meta[property="og:image"]')).toHaveAttribute("content", /\/og\.png$/);

  // 70 days since her last period: 10 weeks and 0 days, week 11.
  await dateField(page).fill(localDateInput(-70));
  await expect(result(page)).toContainText("Estás de 10 semanas y 0 días (semana 11). Fecha probable de parto:");
  await expect(result(page).getByRole("link", { name: "Empezar en Mi Bebé" })).toHaveAttribute("href", "/");
  await result(page).getByRole("link", { name: "Ver la semana 11" }).click();
  await expect(page).toHaveURL(/\/semana\/11$/);
  await expect(page.getByRole("heading", { name: "Para hacer esta semana" })).toBeVisible();
});

test("a due date from the ecografía gives the week it implies", async ({ page, context }) => {
  await signedOut(context);
  await page.goto(PATH);
  await page.getByRole("radio", { name: "Ecografía (fecha probable de parto)" }).check();
  await expect(page.getByText("La que te dio tu médico/a en la ecografía. Calculamos tu semana a partir de ahí.")).toBeVisible();
  // Due in 280 - 70 = 210 days: same as a last period 70 days ago.
  await dateField(page).fill(localDateInput(210));
  await expect(result(page)).toContainText("(semana 11)");
  await expect(result(page).getByRole("link", { name: "Ver la semana 11" })).toHaveAttribute("href", "/semana/11");
});

test("refuses the dates onboarding refuses, in the same words", async ({ page }) => {
  await page.goto(PATH);
  // A year still being typed is not judged: no refusal flashes.
  await dateField(page).fill("0002-05-10");
  await expect(dateField(page)).not.toHaveAttribute("aria-invalid", "true");
  await dateField(page).fill(localDateInput(1));
  const refusal = page.getByText("Esa fecha no puede estar en el futuro.");
  await expect(refusal).toBeVisible();
  // Announced as it appears, since she has not pressed any button.
  await expect(refusal).toHaveAttribute("aria-live", "polite");
  await expect(dateField(page)).toHaveAttribute("aria-invalid", "true");
  await expect(result(page)).toHaveCount(0);
  await dateField(page).fill(localDateInput(-294));
  await expect(page.getByText("Según esta fecha, el embarazo ya habría llegado a término. Revisá la fecha.")).toBeVisible();
  await dateField(page).fill(localDateInput(-293));
  await expect(result(page)).toContainText("(semana 42)");
});

for (const [method, value, label] of [
  ["lmp", localDateInput(0), "her last period today"],
  ["lmp", localDateInput(-6), "day 6"],
  ["lmp", localDateInput(-7), "day 7"],
  ["lmp", localDateInput(-200), "day 200"],
  ["lmp", localDateInput(-293), "the last day of week 42"],
  ["ecografia", localDateInput(100), "a due date in 100 days"],
] as const) {
  test(`shows exactly what onboarding's date step shows for ${label}`, async ({ page }) => {
    const fromOnboarding = await onboardingPreview(page, method, value);
    const fromCalculator = await calculatorText(page, method, value);
    expect(fromCalculator).toBe(fromOnboarding);
  });
}

test("what she types is never sent, stored or put in the address", async ({ page, context }) => {
  const all: Request[] = [];
  context.on("request", (request) => all.push(request));
  await page.goto(PATH);
  await expect(dateField(page)).toBeVisible();
  // Let the first visit's background traffic (worker install) settle.
  await page.evaluate(() => navigator.serviceWorker?.ready);
  for (let quiet = 0, seen = all.length, i = 0; quiet < 2 && i < 60; i += 1) {
    await page.waitForTimeout(500);
    quiet = all.length === seen ? quiet + 1 : 0;
    seen = all.length;
  }
  const storage = () => page.evaluate(async () => ({
    local: JSON.stringify(Object.entries(localStorage)),
    session: JSON.stringify(Object.entries(sessionStorage)),
    databases: JSON.stringify((await indexedDB.databases?.()) ?? []),
    cookie: document.cookie,
  }));
  const before = await storage();

  const typed: string[] = [];
  const watch = (request: Request) => typed.push(request.url());
  context.on("request", watch);
  const lmp = localDateInput(-123);
  const due = localDateInput(45);
  await dateField(page).fill(lmp);
  await expect(result(page)).toBeVisible();
  await dateField(page).press("Enter");
  await page.getByRole("radio", { name: "Ecografía (fecha probable de parto)" }).check();
  await dateField(page).fill(due);
  await expect(result(page)).toBeVisible();
  await dateField(page).press("Enter");
  await page.waitForTimeout(800);
  context.off("request", watch);

  expect(typed, "requests while entering dates").toEqual([]);
  expect(new URL(page.url()).pathname).toBe(PATH);
  expect(new URL(page.url()).search).toBe("");
  expect(new URL(page.url()).hash).toBe("");
  const after = await storage();
  expect(after).toEqual(before);
  for (const value of Object.values(after)) {
    expect(value).not.toContain(lmp);
    expect(value).not.toContain(due);
  }
  for (const request of all) {
    expect(request.url()).not.toContain(lmp);
    expect(request.url()).not.toContain(due);
    expect(request.postData() ?? "").not.toContain(lmp);
  }
  // The result links carry the week only.
  for (const href of await result(page).getByRole("link").evaluateAll((links) => links.map((a) => a.getAttribute("href")))) {
    expect(href).toMatch(/^\/(semana\/\d+)?$/);
  }
});

test("the calculator passes axe, empty and with a result", async ({ page }) => {
  await page.goto(PATH);
  const scan = async () => {
    const report = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    return report.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id} (${v.nodes.length})`);
  };
  expect(await scan()).toEqual([]);
  await dateField(page).fill(localDateInput(-70));
  await expect(result(page)).toBeVisible();
  expect(await scan()).toEqual([]);
  const inMain = await new AxeBuilder({ page }).include("main").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(inMain.violations.map((v) => `${v.id} (${v.nodes.length})`)).toEqual([]);
});
