// Current-app screenshots for the design comparison: 360x740, six key screens.
// Usage: node shoot-current.mjs  (needs a production build in the repo)
import { mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = "/home/user/embarazo.2.1";
const { launchBrowser, onboardAsMama, pickPort, settle, startServer } = await import(
  join(REPO, "scripts", "screenshot-session.mjs")
);
const OUT = join(dirname(fileURLToPath(import.meta.url)), "current");
mkdirSync(OUT, { recursive: true });

const WEEK = 24;
const { baseURL, stop } = await startServer(await pickPort([3211, 3212, 3213]));
const browser = await launchBrowser();
const ctxOpts = {
  baseURL,
  viewport: { width: 360, height: 740 },
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true,
  locale: "es-PY",
  timezoneId: "America/Asuncion",
  colorScheme: "light",
  reducedMotion: "reduce",
};
async function shoot(page, name) {
  await settle(page);
  await page.screenshot({ path: join(OUT, `${name}.png`), animations: "disabled", caret: "hide" });
  await page.screenshot({ path: join(OUT, `${name}-full.png`), fullPage: true, animations: "disabled", caret: "hide" });
  const h = await page.evaluate(() => document.documentElement.scrollHeight);
  console.log(`${name}: page height ${h}px`);
}
try {
  // Onboarding step 1: a fresh phone.
  const fresh = await browser.newContext(ctxOpts);
  const p0 = await fresh.newPage();
  await p0.goto("/");
  await p0.getByRole("button", { name: "Estoy embarazada" }).waitFor();
  await shoot(p0, "6-onboarding");
  await fresh.close();

  const context = await browser.newContext(ctxOpts);
  const page = await context.newPage();
  await onboardAsMama(page, { daysAgo: (WEEK - 1) * 7 + 3 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await shoot(page, "1-hoy");

  await page.goto(`/semana/${WEEK}`);
  await page.getByText("Para tu pareja y tu familia").waitFor();
  await shoot(page, "2-semana");

  await page.goto("/herramientas");
  await page.getByRole("heading", { name: "Herramientas", level: 1 }).waitFor();
  await shoot(page, "3-herramientas");

  await page.goto("/herramientas/contracciones");
  await page.getByRole("heading", { level: 1 }).first().waitFor();
  await shoot(page, "4-contracciones");

  await page.goto("/familia");
  await page.getByRole("heading", { level: 1 }).first().waitFor();
  await shoot(page, "5-familia");
} finally {
  await browser.close();
  stop();
}
