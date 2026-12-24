import { test, expect, type Page } from "@playwright/test";

import { completeOnboarding } from "./helpers/onboarding";

// Growth plan item 8 — "¿Te aviso cuando empieza tu semana nueva?" closes
// onboarding. The property that matters is WHEN the browser is asked: only
// after "Sí", never on a page load and never on "Ahora no". A browser lets an
// app ask once; a prompt nobody asked for gets a permanent "no".

async function countPermissionAsks(page: Page): Promise<void> {
  // Counted in sessionStorage, not on `window`: this script re-runs on every
  // page load, and a load after onboarding would reset a window counter.
  await page.addInitScript(() => {
    if ("Notification" in window) {
      Notification.requestPermission = async () => {
        sessionStorage.setItem("asks", String(Number(sessionStorage.getItem("asks") ?? "0") + 1));
        return "denied";
      };
    }
  });
  // A configured server key, so "Sí" really reaches the permission request.
  // Stubbed at the page's own fetch rather than with page.route: once the
  // app's service worker controls the page, its requests bypass page.route.
  await page.addInitScript(() => {
    const realFetch = window.fetch.bind(window);
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      if (method === "GET" && new URL(url, location.href).pathname === "/api/v1/push") {
        return Promise.resolve(
          new Response(JSON.stringify({ publicKey: "BNtestkey" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return realFetch(input, init);
    };
  });
}

const asks = (page: Page) => page.evaluate(() => Number(sessionStorage.getItem("asks") ?? "0"));

// Plan 2.1: the question is a card on Hoy now, not onboarding's last screen,
// so its messages are read inside that card (Hoy has other live regions).
const setupCard = (page: Page) => page.getByRole("region", { name: "Para completar cuando quieras" });
const avisosStatus = (page: Page) => setupCard(page).getByRole("status");

test("'Ahora no' finishes onboarding without asking the browser", async ({ page }) => {
  await countPermissionAsks(page);
  await completeOnboarding(page); // the shared walk-through answers "Ahora no"
  expect(await asks(page)).toBe(0);
});

test("'Ahora no' is tappable at 360x740, clear of the bottom bar", async ({ page }) => {
  await countPermissionAsks(page);
  await page.setViewportSize({ width: 360, height: 740 });
  await completeOnboarding(page, { stopBeforeAvisos: true });
  await expect(page.getByRole("heading", { name: "¿Te aviso cuando empieza tu semana nueva?" })).toBeVisible();
  // Plan 2.1: on Hoy, inside the card, so it is scrolled to rather than
  // being on the first screen.
  const later = setupCard(page).getByRole("button", { name: "Ahora no" });
  await later.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await expect(later).toBeInViewport();

  const box = (await later.boundingBox())!;
  // Fully inside the viewport...
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(740);
  // ...and nothing (the fixed bottom bar) is on top of it.
  const covered = await later.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return hit === el || el.contains(hit) ? false : true;
  });
  expect(covered).toBe(false);
  const nav = (await page.getByRole("navigation", { name: "Navegación principal" }).boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(nav.y);
});

test("'Sí' asks once and explains denial before she chooses to continue", async ({ page }) => {
  await countPermissionAsks(page);
  await completeOnboarding(page, { stopBeforeAvisos: true });

  const heading = page.getByRole("heading", { name: "¿Te aviso cuando empieza tu semana nueva?" });
  await expect(heading).toBeVisible();
  // Reaching the question is not asking it.
  expect(await asks(page)).toBe(0);

  await page.getByRole("button", { name: "Sí, avisame" }).click();
  await expect(avisosStatus(page)).toContainText("Tu navegador bloqueó");
  await expect(heading).toBeVisible();
  await page.getByRole("button", { name: "Continuar", exact: true }).click();
  await expect(page.getByText("Tip de hoy")).toBeVisible({ timeout: 15_000 });
  expect(await asks(page)).toBe(1);
});

test("'Tu semana nueva' is pre-selected, unticking is respected, and nothing asks before 'Sí'", async ({ page }) => {
  await countPermissionAsks(page);
  await page.addInitScript(() => {
    const subscription = { endpoint: "https://fcm.googleapis.com/fixture-only", toJSON: () => ({ keys: { p256dh: "fixture", auth: "fixture" } }) };
    Notification.requestPermission = async () => {
      sessionStorage.setItem("asks", String(Number(sessionStorage.getItem("asks") ?? "0") + 1));
      Object.defineProperty(Notification, "permission", { get: () => "granted", configurable: true });
      return "granted";
    };
    PushManager.prototype.getSubscription = async () => null;
    PushManager.prototype.subscribe = async () => subscription as unknown as PushSubscription;
    const original = window.fetch.bind(window);
    window.fetch = (input, init) => {
      // This test gets past the permission prompt, so the key is decoded:
      // it must be valid base64url (the shared stub's "BNtestkey" is not).
      if (String(input).endsWith("/api/v1/push") && (init?.method ?? "GET") === "GET") {
        return Promise.resolve(new Response(JSON.stringify({ publicKey: "BNtestkeyA" }), { status: 200, headers: { "Content-Type": "application/json" } }));
      }
      if (String(input).endsWith("/api/v1/push") && init?.method === "POST") {
        sessionStorage.setItem("onboardingCategories", JSON.stringify(JSON.parse(String(init.body)).categories));
        return Promise.resolve(new Response("{}", { status: 200 }));
      }
      return original(input, init);
    };
  });
  await completeOnboarding(page, { stopBeforeAvisos: true });

  const weekly = page.getByRole("checkbox", { name: /Tu semana nueva/ });
  await expect(weekly).toBeChecked();
  await expect(page.getByRole("checkbox", { name: /Recordatorios de control/ })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: /Mimos de tu familia/ })).toBeChecked();
  // No sender exists for the broadcast category, so it is not offered.
  await expect(page.getByRole("checkbox", { name: /Avisos de Mi Bebé/ })).toHaveCount(0);

  await page.getByRole("checkbox", { name: /Mimos de tu familia/ }).uncheck();
  // Rendering and ticking are not asking.
  expect(await asks(page)).toBe(0);

  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await page.getByRole("button", { name: "Sí, avisame" }).click();
  await expect(avisosStatus(page)).toContainText("Listo: activaste", { timeout: 15_000 });
  expect(await asks(page)).toBe(1);
  expect(await page.evaluate(() => sessionStorage.getItem("onboardingCategories"))).toBe('["recordatorios","consejos"]');
});

test("an unconfigured service never offers the avisos card, and never asks permission", async ({ page }) => {
  await page.addInitScript(() => {
    const original = window.fetch.bind(window);
    window.fetch = (input, init) => String(input).endsWith("/api/v1/push")
      ? Promise.resolve(new Response("{}", { status: 404 })) : original(input, init);
    Notification.requestPermission = async () => { throw new Error("Must not ask without configuration"); };
  });
  await completeOnboarding(page);
  // Plan 2.1: step past the other cards; no avisos card follows them.
  for (const title of ["Contanos un poco más", "¿En qué departamento vivís?", "¿Cómo le decís a tu bebé?"]) {
    await expect(setupCard(page).getByRole("heading", { name: title })).toBeVisible();
    await setupCard(page).getByRole("button", { name: "Ahora no" }).click();
  }
  await expect(setupCard(page)).toHaveCount(0);
  await expect(page.getByText("Tip de hoy")).toBeVisible();
});

for (const saved of [true, false]) {
  test(`weekly opt-in reports ${saved ? "confirmed activation" : "pending server save"}`, async ({ page }) => {
    await page.addInitScript(({ saved }) => {
      const subscription = { endpoint: "https://fcm.googleapis.com/fixture-only", toJSON: () => ({ keys: { p256dh: "fixture", auth: "fixture" } }) };
      Object.defineProperty(Notification, "permission", { get: () => "granted", configurable: true });
      Notification.requestPermission = async () => "granted";
      PushManager.prototype.getSubscription = async () => null;
      PushManager.prototype.subscribe = async () => subscription as unknown as PushSubscription;
      const original = window.fetch.bind(window);
      window.fetch = (input, init) => {
        if (String(input).endsWith("/api/v1/push")) {
          if (init?.method === "POST") {
            const body = JSON.parse(String(init.body));
            sessionStorage.setItem("weeklyCategories", JSON.stringify(body.categories));
            return Promise.resolve(new Response("{}", { status: saved ? 200 : 503 }));
          }
          return Promise.resolve(new Response(JSON.stringify({ publicKey: "BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }), { status: 200 }));
        }
        return original(input, init);
      };
    }, { saved });
    await completeOnboarding(page, { stopBeforeAvisos: true });
    // This fixture supplies a working subscription and tests the server-save
    // outcome. Complete cold installation first; the explicit readiness deadline
    // is 25 s and has separate unit coverage.
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
    await page.getByRole("button", { name: "Sí, avisame" }).click();
    await expect(avisosStatus(page)).toContainText(saved ? "Listo: activaste" : "Todavía no pudimos confirmar", { timeout: 15_000 });
    // "Tu semana nueva" is pre-selected here next to the two Ajustes defaults;
    // "Sí" sends exactly what was left ticked.
    expect(await page.evaluate(() => sessionStorage.getItem("weeklyCategories"))).toBe('["recordatorios","consejos","mimos"]');
    await page.getByRole("button", { name: "Continuar", exact: true }).click();
    await expect(page.getByText("Tip de hoy")).toBeVisible();
  });
}

test.describe("on an iPhone without the app installed", () => {
  test.use({
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
  });

  test("'Sí' explains the install instead of asking, and she can still finish", async ({ page }) => {
    await countPermissionAsks(page);
    await completeOnboarding(page, { stopBeforeAvisos: true });
    await page.getByRole("button", { name: "Sí, avisame" }).click();
    await expect(page.getByText(/solo si instalás/)).toBeVisible();
    expect(await asks(page)).toBe(0);
    await page.getByRole("button", { name: "Entendido, empezar" }).click();
    await expect(page.getByText("Tip de hoy")).toBeVisible();
  });
});
