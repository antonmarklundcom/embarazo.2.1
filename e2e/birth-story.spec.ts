import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Request } from "@playwright/test";

import { localDateInput } from "./helpers/dates";
import { completeOnboarding } from "./helpers/onboarding";

// Plan item 4.3 — "La historia del nacimiento".
// Only after a birth date; one calm way in from the baby home; her own words,
// kept like a diary note; a share card made of what she picks, nothing else.

const STORY = "Fue largo y fue difícil. Llegaste de madrugada.";

async function recordBirth(page: Page) {
  const card = page.getByRole("region", { name: "¿Ya nació tu bebé?" });
  await card.getByRole("button", { name: "Sí, ya nació" }).click();
  await card.getByLabel("¿Qué día nació?").fill(localDateInput(-3));
  await card.getByRole("button", { name: "Guardar la fecha" }).click();
  await expect(page.getByRole("heading", { name: /Tu bebé tiene/ })).toBeVisible();
}

const editor = (page: Page) => page.getByLabel("Tu historia", { exact: true });

async function audit(page: Page, label: string) {
  const report = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const blocking = report.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(blocking.map((v) => `${v.id} (${v.nodes.length})`), label).toEqual([]);
}

test("before a birth date is recorded there is no way in, and the page says so calmly", async ({ page }) => {
  await completeOnboarding(page, { daysAgo: 262 });
  await expect(page.getByRole("link", { name: /Abrir tu historia/ })).toHaveCount(0);
  await page.goto("/herramientas/historia");
  await expect(page.getByText("Esta página se abre cuando registres el nacimiento.")).toBeVisible();
  await expect(editor(page)).toHaveCount(0);
});

test("after the birth: write, leave, come back, keep it out of the diary, delete", async ({ page }) => {
  await completeOnboarding(page, { daysAgo: 262 });
  await recordBirth(page);
  const card = page.getByRole("region", { name: "Tu historia del nacimiento" });
  await expect(card).toContainText("Un lugar para escribir cómo fue, con tus palabras y cuando quieras.");
  await card.getByRole("link", { name: /Abrir tu historia/ }).click();
  await expect(page).toHaveURL(/\/herramientas\/historia$/);
  await expect(page.getByRole("heading", { name: "Tu historia del nacimiento", level: 1 })).toBeVisible();

  // Nothing is asked and nothing is filled in for her.
  await expect(editor(page)).toHaveValue("");
  await expect(page.getByRole("button", { name: "Guardar" })).toBeDisabled();
  const words = (await page.locator("main").innerText()).toLowerCase();
  for (const cheer of ["felicitaciones", "felicidades", "bienvenid", "🎉", "hermoso", "milagro"]) expect(words).not.toContain(cheer);

  await audit(page, "empty story");
  await editor(page).fill(STORY);
  await page.getByRole("button", { name: "Guardar" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Guardado." })).toBeVisible();

  // Leave and come back: still there.
  await page.goto("/");
  await page.goto("/herramientas/historia");
  await expect(editor(page)).toHaveValue(STORY);

  // It is not one of the diary notes.
  await page.goto("/herramientas/diario");
  await expect(page.getByText(STORY)).toHaveCount(0);

  // Easy to delete, with one confirmation.
  await page.goto("/herramientas/historia");
  await page.getByRole("button", { name: "Borrar mi historia" }).click();
  await expect(page.getByText("¿Borrar tu historia? Se borra en este teléfono y en tu cuenta.")).toBeVisible();
  await page.getByRole("button", { name: "Sí, borrar" }).click();
  await expect(page.getByText("Tu historia se borró.")).toBeVisible();
  await expect(editor(page)).toHaveValue("");
  await page.reload();
  await expect(editor(page)).toHaveValue("");
});

test("the share card carries only what she picks, and nothing goes to the app's server", async ({ page, context }) => {
  await page.addInitScript(() => {
    (window as unknown as { shared: unknown[] }).shared = [];
    Object.defineProperty(navigator, "share", {
      configurable: true,
      value: async (data: unknown) => { (window as unknown as { shared: unknown[] }).shared.push(data); },
    });
  });
  await completeOnboarding(page, { daysAgo: 262 });
  await recordBirth(page);
  await page.goto("/herramientas/historia");
  await editor(page).fill(STORY);
  await page.getByRole("button", { name: "Guardar" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Guardado." })).toBeVisible();

  const share = page.getByRole("region", { name: "Compartir una parte" });
  // Default: nothing but an editable title.
  await expect(share.getByLabel("Título")).toHaveValue("Mi historia");
  await expect(share.getByLabel("Lo que querés compartir (opcional)")).toHaveValue("");
  const whatsapp = share.getByRole("link", { name: "Enviar por WhatsApp" });
  await expect(whatsapp).toHaveAttribute("href", "https://wa.me/?text=Mi%20historia");
  expect(await whatsapp.getAttribute("href")).not.toContain("madrugada");

  const ours: string[] = [];
  // Requests that could carry her text. The app's own build files under
  // /_next/static/ are fixed URLs fetched with GET and no body (Next loads
  // `_buildManifest.js` late, which failed this test 1 run in 393 under load);
  // a GET of one is counted only if its URL carries a query string.
  const watch = (request: Request) => {
    const url = new URL(request.url());
    if (url.origin !== new URL(page.url()).origin) return;
    const buildFile = url.pathname.startsWith("/_next/static/") && request.method() === "GET" && url.search === "";
    if (!buildFile) ours.push(request.url());
  };
  context.on("request", watch);
  await share.getByLabel("Título").fill("Cómo llegó Ana");
  await share.getByLabel("Lo que querés compartir (opcional)").fill("Llegaste de madrugada.");
  await expect(whatsapp).toHaveAttribute("href", `https://wa.me/?text=${encodeURIComponent("Cómo llegó Ana\n\nLlegaste de madrugada.")}`);
  await share.getByRole("button", { name: "Compartir…" }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { shared: unknown[] }).shared)).toEqual([{ text: "Cómo llegó Ana\n\nLlegaste de madrugada." }]);
  await share.getByRole("button", { name: "Compartir como imagen" }).click();
  await expect(share.getByRole("link", { name: "Guardar la imagen" })).toHaveAttribute("href", /^blob:/);
  context.off("request", watch);
  expect(ours, "requests to the app while sharing").toEqual([]);

  await audit(page, "story with share card");
});
