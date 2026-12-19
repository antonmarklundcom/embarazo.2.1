import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

import { completeOnboarding } from "./helpers/onboarding";
import { openAllHomeSections } from "./helpers/homeSections";

// Automated accessibility check (WCAG 2.x A/AA rules in axe-core) on the
// screens a new or returning user actually meets. It fails on "serious" and
// "critical" findings; "moderate"/"minor" ones are printed so they stay
// visible without blocking. axe catches roughly a third of real problems —
// this complements the keyboard, target-size and contrast checks elsewhere in
// e2e/, it does not replace a person using a screen reader.

const BLOCKING = new Set(["serious", "critical"]);

async function audit(page: Page, label: string) {
  // Let running CSS transitions finish first. A control fading from its
  // disabled opacity to full (the contraction timer's "Empezar") was measured
  // mid-fade on a busy machine and reported as a contrast failure, so the
  // result changed with machine speed. The settled screen is what she reads.
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        // Transitions only: a looping animation (a loading skeleton) never finishes.
        .filter((animation) => animation instanceof CSSTransition)
        .map((animation) => animation.finished.catch(() => undefined)),
    ),
  );
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  const blocking = results.violations.filter((v) => BLOCKING.has(v.impact ?? ""));
  for (const v of results.violations) {
    console.log(
      `[a11y ${label}] ${v.impact} ${v.id}: ${v.help} — ${v.nodes.length} node(s): ` +
        v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | "),
    );
  }
  // Soft, so one screen's finding does not hide the next screen's; the test
  // still fails at the end.
  expect.soft(
    blocking.map((v) => `${v.id} (${v.nodes.length})`),
    `${label}: serious/critical accessibility violations`,
  ).toEqual([]);
}

const PUBLIC_ROUTES = [
  "/cuenta",
  "/cuenta?ingreso=1",
  "/cuenta?ingreso=1&vuelvo=1",
  "/cuenta?cuenta=borrada",
  "/guias",
  "/guias/control-prenatal-ips-vs-privado",
  "/semana/1",
  "/semana/15",
  "/semana/40",
  "/emergencia",
  "/derechos",
  "/preguntas",
  "/borrar-cuenta",
  "/conversar",
  "/privacidad",
  "/terminos",
];

// Personal screens, audited after onboarding (2026-10-17: widened from Hoy,
// Ajustes and Herramientas to every tool and the family/progress screens).
const PERSONAL_ROUTES = [
  "/ajustes",
  "/herramientas",
  "/herramientas/carne",
  "/herramientas/checklist",
  "/herramientas/comer",
  "/herramientas/contracciones",
  "/herramientas/conversar",
  "/herramientas/dental",
  "/herramientas/diario",
  "/herramientas/ejercicios",
  "/herramientas/fotos",
  "/herramientas/kegel",
  "/herramientas/nombres",
  "/herramientas/pataditas",
  "/herramientas/peso",
  "/herramientas/resumen",
  "/herramientas/sintomas",
  "/herramientas/sueno",
  "/familia",
  "/progreso",
  "/recomendados",
];

for (const path of PUBLIC_ROUTES) {
  test(`public page ${path} has no serious accessibility violations`, async ({ page }) => {
    await page.goto(path);
    await expect(page.locator("main").first()).toBeVisible();
    await audit(page, path);
  });
}

test("the first onboarding questions have no serious accessibility violations", async ({ page }) => {
  // Plan 2.1: the first screen is the account (the local preview's "Seguir
  // sin cuenta" here), then the date, with its "No sé" and its role "Cambiar".
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Seguir sin cuenta", exact: true })).toBeVisible();
  await audit(page, "onboarding start");
  await page.getByRole("button", { name: "Seguir sin cuenta", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Tu fecha" })).toBeVisible();
  await expect(page.getByRole("progressbar")).toBeVisible();
  await audit(page, "onboarding date");
  await page.getByRole("button", { name: "No sé" }).click();
  await audit(page, "onboarding date, other methods");
  await page.getByRole("button", { name: "Cambiar cómo te describís" }).click();
  await audit(page, "onboarding role");
});

test("Hoy and every personal screen have no serious accessibility violations", async ({ page }) => {
  test.setTimeout(180_000);
  await completeOnboarding(page);
  // "Hoy corto": once with every row closed (how she meets it), once with
  // every row open (everything the rows hold).
  await audit(page, "Hoy");
  await openAllHomeSections(page);
  await audit(page, "Hoy, every row open");
  for (const path of PERSONAL_ROUTES) {
    await page.goto(path);
    await expect(page.locator("main").first()).toBeVisible();
    if (path === "/ajustes") {
      await expect(page.getByRole("spinbutton", { name: "Duración del embarazo, en días" })).toBeVisible();
    }
    if (path === "/herramientas/contracciones") {
      // The start button is disabled (and dimmed) until the saved session is
      // read; audit it once it is usable, then audit() waits out the fade.
      await expect(page.getByRole("button", { name: "Empezar" })).toBeEnabled();
    }
    await audit(page, path);
  }
});
