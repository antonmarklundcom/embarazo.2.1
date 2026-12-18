import AxeBuilder from "@axe-core/playwright";
import { test, expect, type BrowserContext, type Page } from "@playwright/test";

import { completeOnboarding } from "./helpers/onboarding";
import { serveIdentity } from "./helpers/identity";

// Piece 0.13 — "Pausar el seguimiento".
//
// The owner pauses from Ajustes; Hoy goes calm (one line, the resume action,
// her tools), the pause survives a reload, and "Reanudar" brings Hoy back.
// The family half uses the in-memory `/api/v1/sharing` stand-in pattern from
// companion.spec.ts: the server's enforcement itself is asserted in
// lib/server/sharing.test.ts; here the client sends the paused publish and a
// companion shown the neutral snapshot sees one line and nothing week-by-week.

const PAUSED_LINE = "El seguimiento está en pausa.";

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
  expect(blocking.map((v) => `${v.id} (${v.nodes.length})`), `${label}: serious/critical`).toEqual([]);
}

async function expectNoPlaceholder(page: Page) {
  expect(await page.content()).not.toContain("[COMPLETAR");
}

async function pauseFromAjustes(page: Page) {
  await page.goto("/ajustes");
  const row = page.getByRole("button", { name: "Pausar el seguimiento" });
  await expect(row).toBeVisible();
  await row.click();

  const confirm = page.getByRole("group", { name: "¿Pausar el seguimiento?" });
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText("Todo lo que anotaste queda guardado.");
  // Focus moved into the confirm, so it is announced and Tab reaches its buttons.
  await expect(page.locator("#pausa-confirm-title")).toBeFocused();
  // No reason is asked for: there is nothing to type or choose.
  await expect(confirm.locator("input, textarea, select")).toHaveCount(0);
  for (const name of ["Pausar", "Ahora no"]) {
    const box = await confirm.getByRole("button", { name, exact: true }).boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
  }
  await audit(page, "pause confirm");
  await confirm.getByRole("button", { name: "Pausar", exact: true }).click();
  await expect(page.getByRole("button", { name: "Reanudar el seguimiento" })).toBeVisible();
}

test("pause from Ajustes: Hoy goes calm, tools still open, reload keeps it, resume restores Hoy", async ({ page }) => {
  await completeOnboarding(page, { daysAgo: 70 });
  await expect(page.getByRole("region", { name: "Tu semana", exact: true })).toBeVisible();

  // "Ahora no" changes nothing and gives focus back to the row.
  await page.goto("/ajustes");
  await page.getByRole("button", { name: "Pausar el seguimiento" }).click();
  await page.getByRole("button", { name: "Ahora no" }).click();
  await expect(page.getByRole("button", { name: "Pausar el seguimiento" })).toBeFocused();

  await pauseFromAjustes(page);

  await page.goto("/");
  await expect(page.getByRole("heading", { name: PAUSED_LINE })).toBeVisible();
  await expect(page.getByRole("button", { name: "Reanudar", exact: true })).toBeVisible();
  // Nothing week-by-week or celebratory.
  await expect(page.getByRole("region", { name: "Tu semana", exact: true })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "El desarrollo de tu bebé" })).toHaveCount(0);
  await expect(page.getByText("Pregunta del día")).toHaveCount(0);
  await expect(page.getByText("Compartir mi semana")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Tu semana", exact: true })).toHaveCount(0);
  // The SOS entry is where it always is.
  await expect(page.locator('a[href="/emergencia"]').first()).toBeVisible();
  await expectNoPlaceholder(page);
  await audit(page, "paused Hoy");

  // Reload keeps it.
  await page.reload();
  await expect(page.getByRole("heading", { name: PAUSED_LINE })).toBeVisible();

  // Her tools still open.
  await page.locator('a[href="/herramientas/peso"]').first().click();
  await expect(page).toHaveURL(/\/herramientas\/peso/);

  // One tap to resume.
  await page.goto("/");
  await page.getByRole("button", { name: "Reanudar", exact: true }).click();
  await expect(page.getByRole("region", { name: "Tu semana", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: PAUSED_LINE })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("region", { name: "Tu semana", exact: true })).toBeVisible();
});

test("resume is also one tap from Ajustes", async ({ page }) => {
  await completeOnboarding(page, { daysAgo: 70 });
  await pauseFromAjustes(page);
  await expectNoPlaceholder(page);
  await page.getByRole("button", { name: "Reanudar el seguimiento" }).click();
  await expect(page.getByRole("button", { name: "Pausar el seguimiento" })).toBeVisible();
  await page.goto("/");
  await expect(page.getByRole("region", { name: "Tu semana", exact: true })).toBeVisible();
});

test("planning mode does not offer the pause", async ({ page }) => {
  await completeOnboarding(page, { daysAgo: 70 });
  await page.goto("/ajustes");
  await page.getByRole("button", { name: "Planeando / buscando" }).click();
  await expect(page.getByRole("button", { name: "Pausar el seguimiento" })).toHaveCount(0);
});

// ---------------------------------------------------------------------------
// Family
// ---------------------------------------------------------------------------

function sharingStandIn(views: unknown[]) {
  return { views, posts: [] as Record<string, unknown>[] };
}

async function serveSharing(context: BrowserContext, server: ReturnType<typeof sharingStandIn>) {
  await context.route("**/api/v1/sharing**", async (route) => {
    const request = route.request();
    if (request.method() === "POST") {
      server.posts.push(request.postDataJSON() as Record<string, unknown>);
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
    }
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ views: server.views }) });
  });
}

test("pausing publishes the neutral snapshot and nothing week-by-week", async ({ browser }) => {
  const server = sharingStandIn([]);
  const context = await browser.newContext();
  await serveSharing(context, server);
  const page = await context.newPage();
  await completeOnboarding(page, { daysAgo: 70 });
  await serveIdentity(context, "owner-1");

  await pauseFromAjustes(page);
  await expect.poll(() => server.posts.filter((p) => p.action === "publish" && p.paused === true).length).toBeGreaterThan(0);
  expect(server.posts.find((p) => p.action === "publish" && p.paused === true)).toEqual({
    action: "publish",
    week: null,
    dueDate: null,
    nextAppointmentAt: null,
    babyName: null,
    paused: true,
    pausedAt: expect.any(Number),
  });
  // No message of any kind is sent to the family.
  expect(server.posts.filter((p) => p.action !== "publish")).toEqual([]);

  await page.getByRole("button", { name: "Reanudar el seguimiento" }).click();
  await expect.poll(() => server.posts.filter((p) => p.action === "publish" && p.paused === false).length).toBeGreaterThan(0);
  const resumed = server.posts.find((p) => p.action === "publish" && p.paused === false)!;
  expect(typeof resumed.week).toBe("number");
  // The resume names the pause it ends, so a stale one cannot lift a later pause.
  expect(resumed.pausedAt).toBe(server.posts.find((p) => p.action === "publish" && p.paused === true)!.pausedAt);

  await context.close();
});

test("a companion whose owner paused sees one neutral line and nothing else", async ({ browser }) => {
  const server = sharingStandIn([
    {
      pregnancyId: "preg-1",
      role: "partner",
      snapshot: { paused: true, week: null, dueDate: null, nextAppointmentAt: null, babyName: null, updatedAt: Date.now() },
      tasks: [],
    },
  ]);
  const context = await browser.newContext();
  await serveSharing(context, server);
  const page = await context.newPage();

  await completeOnboarding(page, { role: "Papá", landsOnHome: false });
  await page.goto("/");

  await expect(page.getByRole("heading", { name: PAUSED_LINE })).toBeVisible();
  await expect(page.getByText(/Semana \d/)).toHaveCount(0);
  await expect(page.getByText("Fecha probable de parto")).toHaveCount(0);
  await expect(page.getByText("Próximo control")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Mandale ánimo" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Esta semana, para vos" })).toHaveCount(0);
  // Emergency numbers stay reachable for him too.
  await expect(page.getByRole("link", { name: "Emergencia" })).toBeVisible();
  await expectNoPlaceholder(page);

  await context.close();
});
