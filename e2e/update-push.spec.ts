import { test, expect, type Page } from "@playwright/test";

import { waitForPrecache } from "./helpers/offline";

// Plan item 1.4 — pushes keep working through the hand-over. A waiting worker
// receives no push events; the active one answers them until her tap, the new
// one after it. Same way of making a "new version" as e2e/update.spec.ts (the
// installed copy carries a marker; the update check finds the real file).
//
// Full Chromium, like e2e/push-test-sw.spec.ts: the headless shell refuses
// showNotification. The channel has to be set for the whole file.
test.use({ channel: "chromium" });

const workerState = (page: Page) => page.evaluate(async () => {
  const registration = await navigator.serviceWorker.getRegistration();
  return { waiting: !!registration?.waiting, controlled: !!navigator.serviceWorker.controller };
});
const loads = (page: Page) => page.evaluate(() => Number(sessionStorage.getItem("loads")));

test("the active worker answers a push while the new one waits, and the new one after the tap", async ({ page, context, baseURL }) => {
  test.setTimeout(120_000);
  await context.grantPermissions(["notifications"], { origin: new URL(baseURL!).origin });
  await context.route("**/sw.js", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, body: `${await response.text()}\n// installed version (e2e)\n` });
  });
  await page.addInitScript(() => {
    sessionStorage.setItem("loads", String(Number(sessionStorage.getItem("loads") ?? "0") + 1));
  });
  await page.goto("/emergencia");
  await waitForPrecache(page, ["/emergencia"]);

  const cdp = await context.newCDPSession(page);
  const registrationId = await new Promise<string>((resolve) => {
    cdp.on("ServiceWorker.workerRegistrationUpdated", ({ registrations }) => {
      const live = registrations.find((r: { isDeleted: boolean }) => !r.isDeleted);
      if (live) resolve(live.registrationId);
    });
    void cdp.send("ServiceWorker.enable");
  });
  const origin = new URL(page.url()).origin;
  const shown = () => page.evaluate(async () =>
    (await (await navigator.serviceWorker.ready).getNotifications()).length);
  const clear = () => page.evaluate(async () => {
    for (const n of await (await navigator.serviceWorker.ready).getNotifications()) n.close();
  });

  await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.update());
  await expect.poll(() => workerState(page), { timeout: 30_000 }).toEqual({ waiting: true, controlled: true });

  await cdp.send("ServiceWorker.deliverPushMessage", { origin, registrationId, data: "" });
  await expect.poll(shown).toBeGreaterThan(0);
  expect(await workerState(page)).toEqual({ waiting: true, controlled: true });
  expect(await loads(page)).toBe(1);

  await clear();
  await expect.poll(shown).toBe(0);
  await page.getByRole("button", { name: "Actualizar" }).click();
  await expect.poll(() => loads(page).catch(() => 0), { timeout: 30_000 }).toBe(2);
  expect(await workerState(page)).toEqual({ waiting: false, controlled: true });
  await cdp.send("ServiceWorker.deliverPushMessage", { origin, registrationId, data: "" });
  await expect.poll(shown).toBeGreaterThan(0);
});
