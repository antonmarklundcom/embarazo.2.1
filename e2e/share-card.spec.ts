import { test, expect } from "@playwright/test";

import familyLines from "../lib/seed/py/familyLines.json";
import { completeOnboarding } from "./helpers/onboarding";
import { openHomeSection } from "./helpers/homeSections";

// BUILD-PLAN E2 (feature map #30). Chromium's headless build does not offer
// `navigator.share`, which is the *fallback* path and therefore the one worth
// testing: the image must still be produced and handed over as a download,
// with no request leaving the page.

test("sharing the week card produces a PNG without touching the network", async ({
  page,
}) => {
  // Anything that could carry an image out of the page: a POST/PUT, or a
  // request whose body is not empty. GETs for placements and the directory are
  // the home screen doing its normal work and are not what this guards. Nor is
  // the install-funnel counter onboarding sends (growth plan 17): a
  // `{metric, key}` body under 100 bytes to its own endpoint cannot carry an
  // image, and anything larger, or anywhere else, still fails here.
  const uploads: string[] = [];
  page.on("request", (request) => {
    const method = request.method();
    if (method === "GET" || method === "HEAD") return;
    const isFunnelCount =
      method === "POST" &&
      new URL(request.url()).pathname === "/api/v1/stats/funnel" &&
      (request.postData() ?? "").length < 100;
    if (!isFunnelCount) uploads.push(`${method} ${request.url()}`);
  });

  await completeOnboarding(page, { daysAgo: 140 });
  await openHomeSection(page, "Acompañada");

  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Compartir mi semana" }).click();

  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^mi-bebe-semana-\d+\.png$/);

  // The card is drawn from a canvas in the page: nothing was posted anywhere,
  // which is the property that matters for a feature whose other half
  // composites somebody's bump photo.
  expect(uploads, uploads.join("\n")).toEqual([]);
});

// Share card v2 — "Contale a tu pareja": the week's partner paragraph as a
// wa.me link. Checked by its href rather than by clicking, which would leave
// the test for WhatsApp.
test("the mamá can send this week's partner paragraph to WhatsApp", async ({ page }) => {
  await completeOnboarding(page, { daysAgo: 140 });
  await openHomeSection(page, "Acompañada");

  // Worded so it is true for a mamá without a pareja too: the profile stores
  // no answer that says whether she has one (lib/roleCopy.ts partnerPrompt).
  const link = page.getByRole("link", { name: "Contale a tu pareja o a quien te acompañe", exact: true });
  await expect(link).toBeVisible();
  const href = await link.getAttribute("href");
  expect(href).toMatch(/^https:\/\/wa\.me\/\?text=/);
  const text = decodeURIComponent(href!.slice("https://wa.me/?text=".length));
  expect(text).toMatch(/^Semana \d+ — /);

  // Plan 2.12: the family's own message, with that week's line in it.
  const family = page.getByRole("link", { name: "Mandale la semana a tu familia", exact: true });
  await expect(family).toBeVisible();
  const familyText = decodeURIComponent((await family.getAttribute("href"))!.slice("https://wa.me/?text=".length));
  const week = Number(/^Semana (\d+) — /.exec(familyText)![1]);
  expect(familyText).toContain(familyLines.items.find((item) => item.week === week)!.text);
});

test("a papá is not offered the partner message", async ({ page }) => {
  await completeOnboarding(page, { daysAgo: 140, role: "Papá" });
  await openHomeSection(page, "Acompañada");

  await expect(page.getByRole("button", { name: "Compartir mi semana" })).toBeVisible();
  await expect(page.getByRole("link", { name: /Contale a tu pareja/ })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Mandale la semana a tu familia" })).toHaveCount(0);
});

test("the copy tells the truth about where the image is made", async ({ page }) => {
  await completeOnboarding(page, { daysAgo: 140 });
  await openHomeSection(page, "Acompañada");

  await expect(page.getByText(/se arma en tu teléfono y solo lleva la semana/)).toBeVisible();
});

// Growth plan item 11 — the baby's nickname is offered, ticked, and honest.
test("the nickname is offered on the card, and the note says so", async ({ page }) => {
  await completeOnboarding(page, { daysAgo: 140, babyName: "Mateo" });
  await openHomeSection(page, "Acompañada");

  const box = page.getByRole("checkbox", { name: "Con el apodo «Mateo»" });
  await expect(box).toBeChecked();
  await expect(page.getByText(/solo lleva la semana y el apodo/)).toBeVisible();

  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Compartir mi semana" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^mi-bebe-semana-\d+\.png$/);
  if (process.env.SHARE_CARD_OUT) await file.saveAs(process.env.SHARE_CARD_OUT);

  await box.uncheck();
  await expect(page.getByText(/solo lleva la semana\. La foto/)).toBeVisible();
});
