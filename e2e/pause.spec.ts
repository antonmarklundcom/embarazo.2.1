import AxeBuilder from "@axe-core/playwright";
import { test, expect, type BrowserContext, type Page } from "@playwright/test";

import { completeOnboarding } from "./helpers/onboarding";
import { serveIdentity } from "./helpers/identity";

// Piece 0.13 — "Pausar el seguimiento", rebuilt with the server holding the
// pause (replaces PR 186's phone-only pause).
//
// Signed out, the pause is this phone's alone: Hoy goes calm, it survives a
// reload, "Reanudar" brings Hoy back. Signed in, the stand-in below keeps the
// real route's contract (`pause {pauseId, revision}`, `resume {revision}`, 409
// `pause-conflict`): the pause applies at once and never waits for the server;
// resuming needs the server's yes; while paused this phone publishes nothing;
// a companion is shown one neutral line. The server's own rules are asserted
// in lib/server/sharing.test.ts and the phone's in test/db/pause.test.ts.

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
  await expect(page.locator('a[href="/emergencia"]').first()).toBeVisible();
  await expectNoPlaceholder(page);
  await audit(page, "paused Hoy");

  await page.reload();
  await expect(page.getByRole("heading", { name: PAUSED_LINE })).toBeVisible();

  await page.locator('a[href="/herramientas/peso"]').first().click();
  await expect(page).toHaveURL(/\/herramientas\/peso/);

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
// Signed in: the server holds the pause
// ---------------------------------------------------------------------------

interface StandIn {
  views: unknown[];
  posts: Record<string, unknown>[];
  pause: { paused: boolean; revision: number; pausedAt: number | null };
  lastPauseId: string | null;
  /** While true every POST fails, as when the phone has no connection. */
  down: boolean;
}

function standIn(views: unknown[] = []): StandIn {
  return { views, posts: [], pause: { paused: false, revision: 0, pausedAt: null }, lastPauseId: null, down: false };
}

async function serveSharing(context: BrowserContext, server: StandIn) {
  await context.route("**/api/v1/sharing**", async (route) => {
    const request = route.request();
    const reply = (body: unknown, status = 200) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    const sharing = { revision: 0, levels: { peso: false, pataditas: false, fotos: false } };
    if (request.method() === "POST") {
      if (server.down) return route.abort("internetdisconnected");
      const body = request.postDataJSON() as Record<string, unknown>;
      server.posts.push(body);
      const answer = (ok: boolean) =>
        reply(ok ? { ok, pause: server.pause, pregnancyId: "preg-1" } : { ok, reason: "pause-conflict", pause: server.pause, pregnancyId: "preg-1" }, ok ? 200 : 409);
      if (body.action === "pause") {
        if (server.pause.paused || body.pauseId === server.lastPauseId) return answer(true);
        // Fix round 1 (finding 10): a revision is required, as in the route.
        if (typeof body.revision !== "number") return reply({ error: "pedido inválido" }, 400);
        if ((body.revision as number) < server.pause.revision) return answer(false);
        server.pause = { paused: true, revision: server.pause.revision + 1, pausedAt: Date.now() };
        server.lastPauseId = body.pauseId as string;
        return answer(true);
      }
      if (body.action === "resume") {
        if (!server.pause.paused) return answer(true);
        if (body.revision !== server.pause.revision) return answer(false);
        server.pause = { paused: false, revision: server.pause.revision + 1, pausedAt: null };
        return answer(true);
      }
      if (body.action === "publish") {
        return reply({ ok: true, sharing, pregnancyId: "preg-1", ...(server.pause.paused ? { paused: true, pause: server.pause } : {}) });
      }
      return reply({ ok: true });
    }
    return reply({
      views: server.views.length
        ? server.views
        : [{ pregnancyId: "preg-1", role: "owner", snapshot: null, tasks: [], members: [], sharing, pause: server.pause }],
    });
  });
}

/** Installed after onboarding: the helper takes the signed-out path. */
async function signIn(page: Page, context: BrowserContext) {
  await serveIdentity(context, "owner-1");
  // The link is made on the next screen load.
  await page.goto("/familia");
  await expect.poll(() =>
    page.evaluate(() => new Promise<string | null>((resolve) => {
      const open = indexedDB.open("mibebe");
      open.onsuccess = () => {
        try {
          const get = open.result.transaction("syncState").objectStore("syncState").get("default");
          get.onsuccess = () => resolve((get.result as { accountId?: string } | undefined)?.accountId ?? null);
          get.onerror = () => resolve(null);
        } catch { resolve(null); }
      };
      open.onerror = () => resolve(null);
    })),
  ).toBe("owner-1");
}

test("signed in: the pause is sent once with its own id; nothing is published while paused; resume names the revision", async ({ browser }) => {
  const server = standIn();
  const context = await browser.newContext();
  await serveSharing(context, server);
  const page = await context.newPage();
  await completeOnboarding(page, { daysAgo: 70 });
  await signIn(page, context);

  await pauseFromAjustes(page);
  await expect.poll(() => server.pause.paused).toBe(true);
  const pauses = server.posts.filter((p) => p.action === "pause");
  expect(pauses).toHaveLength(1);
  // Revision 0: this phone saw the server's pause on /familia before tapping.
  expect(pauses[0]).toEqual({ action: "pause", pauseId: expect.stringMatching(/^[0-9a-f-]{36}$/), revision: 0 });
  // Confirmed: no "pending" line.
  await expect(page.getByText("Todavía no pudimos avisarle al servidor", { exact: false })).toHaveCount(0);

  // While paused, nothing week-by-week leaves this phone.
  const publishedBefore = server.posts.filter((p) => p.action === "publish").length;
  await page.goto("/");
  await page.goto("/familia");
  await page.waitForTimeout(500);
  expect(server.posts.filter((p) => p.action === "publish")).toHaveLength(publishedBefore);

  await page.goto("/ajustes");
  await page.getByRole("button", { name: "Reanudar el seguimiento" }).click();
  await expect(page.getByRole("button", { name: "Pausar el seguimiento" })).toBeVisible();
  expect(server.posts.filter((p) => p.action === "resume")).toEqual([{ action: "resume", revision: 1 }]);
  expect(server.pause.paused).toBe(false);
  // After the resume her week is published again.
  await expect.poll(() => server.posts.filter((p) => p.action === "publish").length).toBeGreaterThan(publishedBefore);

  await context.close();
});

test("signed in, no connection: the pause applies at once and is sent later; resume waits for the server", async ({ browser }) => {
  const server = standIn();
  const context = await browser.newContext();
  await serveSharing(context, server);
  const page = await context.newPage();
  await completeOnboarding(page, { daysAgo: 70 });
  await signIn(page, context);

  server.down = true;
  await pauseFromAjustes(page);
  await expect(page.getByText("Todavía no pudimos avisarle al servidor", { exact: false })).toBeVisible();
  await page.goto("/");
  await expect(page.getByRole("heading", { name: PAUSED_LINE })).toBeVisible();
  expect(server.pause.paused).toBe(false);

  // Resuming needs the server's yes: she stays paused and is told why.
  await page.getByRole("button", { name: "Reanudar", exact: true }).click();
  await expect(page.getByText("Para reanudar necesitás internet.", { exact: false })).toBeVisible();
  await expect(page.getByRole("heading", { name: PAUSED_LINE })).toBeVisible();

  // Back online: the next start sends the pending pause.
  server.down = false;
  await page.reload();
  await expect.poll(() => server.pause.paused).toBe(true);
  await expect(page.getByRole("heading", { name: PAUSED_LINE })).toBeVisible();

  await context.close();
});

test("signed in: a pause made on another phone reaches this one from the server", async ({ browser }) => {
  const server = standIn();
  const context = await browser.newContext();
  await serveSharing(context, server);
  const page = await context.newPage();
  await completeOnboarding(page, { daysAgo: 70 });
  await signIn(page, context);

  server.pause = { paused: true, revision: 1, pausedAt: Date.now() };
  await page.goto("/");
  await expect(page.getByRole("heading", { name: PAUSED_LINE })).toBeVisible();
  await expect(page.getByRole("region", { name: "Tu semana", exact: true })).toHaveCount(0);

  await context.close();
});

test("a companion whose owner paused sees one neutral line and nothing else", async ({ browser }) => {
  const server = standIn([
    { pregnancyId: "preg-1", role: "partner", snapshot: null, extras: null, tasks: [], paused: true },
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
  await expect(page.getByRole("link", { name: "Emergencia" })).toBeVisible();
  await expectNoPlaceholder(page);
  await audit(page, "companion paused");

  await context.close();
});
