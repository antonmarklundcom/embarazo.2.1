import { expect, type Page } from "@playwright/test";

import { localDateInput } from "./dates";

// BUILD-PLAN K1 — one onboarding walk-through, shared by every spec that needs
// an onboarded app to test something else.
//
// It lived inline in fourteen spec files before K1 added steps to the flow, at
// which point fourteen copies had to learn the same three new clicks. The flow
// is the app's front door and it will change again; it belongs in one place.
//
// **CI runs with no auth configured** (no AUTH_SECRET, no AUTH_GOOGLE_*, no
// DATABASE_URL) — the local-only mode ARCHITECTURE.md §4.2 protects. So the
// account step here always renders its "por ahora, sin cuenta" face and the
// walk-through takes "Seguir sin cuenta". The signed-in half of the flow needs
// a real Google client and is verified against a configured deployment.

export interface OnboardOptions {
  mode?: "embarazada" | "planeando";
  /**
   * The role button's label, e.g. "Mamá" (default) or "Papá". Also decides
   * whether K9-F5's "tu situación" step appears — it is only asked of the
   * pregnant woman herself.
   */
  role?: string;
  /** How many days ago the LMP was. Ignored unless `method` is "lmp". */
  daysAgo?: number;
  method?: "lmp" | "ecografia" | "fiv";
  /** Typed into the baby-name step. Left blank when absent — it is optional. */
  babyName?: string;
  /**
   * K2: a signed-in companion lands on the pregnancy they are accompanying,
   * not on "Hoy", so the default readiness check does not apply to them. Set
   * false and assert the companion screen instead.
   */
  landsOnHome?: boolean;
  /** Growth plan item 8: stop on "¿Te aviso…?" so a spec can answer it itself. */
  stopBeforeAvisos?: boolean;
}

/**
 * Plan 2.1 — answer "Ahora no" to every setup card on Hoy, so a spec about
 * another optional card (Hoy shows one at a time) can reach it.
 */
export async function dismissSetupCards(page: Page): Promise<void> {
  const cards = page.getByRole("region", { name: "Para completar cuando quieras" });
  const title = cards.getByRole("heading", { level: 3 });
  for (let i = 0; i < 6; i += 1) {
    // The cards load after Hoy (next/dynamic) and the next one after the
    // last tap: give each one time to appear before deciding none is left.
    await cards.waitFor({ timeout: 3_000 }).catch(() => undefined);
    if ((await cards.count()) === 0) return;
    const current = await title.textContent();
    await cards.getByRole("button", { name: "Ahora no" }).click();
    await expect(title.filter({ hasText: current ?? "" })).toHaveCount(0);
  }
  await expect(cards).toHaveCount(0);
}

export async function completeOnboarding(
  page: Page,
  options: OnboardOptions = {},
): Promise<void> {
  const {
    mode = "embarazada",
    role = "Mamá",
    daysAgo = 70,
    method = "lmp",
    babyName,
    landsOnHome = true,
    stopBeforeAvisos = false,
  } = options;

  await page.goto("/");
  // Plan 2.1 — three screens: the account (here, the local preview's "Seguir
  // sin cuenta"; stepped over by somebody already signed in), the date, Hoy.
  const previewSkip = page.getByRole("button", { name: "Seguir sin cuenta", exact: true });
  const dateScreen = page.getByRole("heading", { name: "Tu fecha" });
  // The first screen depends on /api/v1/auth-status (signed in or not), which
  // a loaded test server can take a few seconds to answer.
  await expect(previewSkip.or(dateScreen)).toBeVisible({ timeout: 15_000 });
  if (await previewSkip.isVisible()) await previewSkip.click();
  await expect(dateScreen).toBeVisible();

  // The planning entrance lives on the date screen; planning then asks the
  // role and lands on its own home.
  if (mode === "planeando") {
    await page.getByRole("button", { name: "Estoy planeando / buscando" }).click();
    await page.getByRole("button", { name: role }).click();
    await expect(page.getByRole("heading", { name: "Estás planeando tu embarazo" })).toBeVisible();
    return;
  }

  // Night run item 10 — mamá is preselected; any other role goes through the
  // date screen's "Cambiar".
  if (role !== "Mamá") {
    await page.getByRole("button", { name: "Cambiar cómo te describís" }).click();
    await page.getByRole("button", { name: role }).click();
    await expect(dateScreen).toBeVisible();
  }

  if (method === "lmp") {
    await page.locator("#lmp").fill(localDateInput(-daysAgo));
  } else if (method === "ecografia") {
    await page.getByRole("button", { name: "Fecha probable de parto" }).click();
    await page.locator("#due").fill(localDateInput(150));
  } else {
    // "No sé" opens the other ways to work the date out.
    await page.getByRole("button", { name: "No sé" }).click();
    await page.locator("#method").selectOption(method);
    await page.locator("#fivDate").fill(localDateInput(-30));
  }
  await page.getByRole("button", { name: "Empezar", exact: true }).click();

  if (!landsOnHome) {
    await expect(dateScreen).toHaveCount(0);
    return;
  }
  await expect(page.getByText("Tip de hoy")).toBeVisible();

  // Plan 2.1 — what onboarding no longer asks is a card on Hoy, one at a
  // time. A spec that needs one of them steps past the others with "Ahora no".
  if (babyName || stopBeforeAvisos) {
    const cards = page.getByRole("region", { name: "Para completar cuando quieras" });
    const target = babyName ? "¿Cómo le decís a tu bebé?" : "¿Querés recibir avisos?";
    for (let i = 0; i < 5; i += 1) {
      const title = cards.getByRole("heading", { level: 3 });
      await expect(title).toBeVisible();
      const current = await title.textContent();
      if (current === target) break;
      await cards.getByRole("button", { name: "Ahora no" }).click();
      await expect(title.filter({ hasText: current ?? "" })).toHaveCount(0);
    }
    await cards.getByRole("button", { name: "Responder" }).click();
    if (babyName) {
      await page.locator("#babyName").fill(babyName);
      await page.getByRole("button", { name: "Continuar", exact: true }).click();
      await expect(page.locator("#babyName")).toHaveCount(0);
    }
    if (stopBeforeAvisos) {
      await expect(
        page.getByRole("heading", { name: "¿Te aviso cuando empieza tu semana nueva?" }),
      ).toBeVisible();
    }
  }
}
