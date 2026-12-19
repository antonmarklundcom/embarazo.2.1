import { test, expect } from "@playwright/test";

// Plan item 1.2 — the service worker is registered once the first screen is
// usable: after the window's `load` event, never while the page is still
// loading. Registering starts the precache download, which competed with the
// first screen on a slow phone. Before this item two registrations ran during
// load: Serwist's injected script and ServiceWorkerRegistration's mount effect.

test("the worker is registered after load, once, and still installs", async ({ page }) => {
  await page.addInitScript(() => {
    const calls: { readyState: string; loaded: boolean }[] = [];
    let loaded = false;
    window.addEventListener("load", () => { loaded = true; });
    const container = navigator.serviceWorker;
    const original = container.register.bind(container);
    container.register = (...args: Parameters<ServiceWorkerContainer["register"]>) => {
      calls.push({ readyState: document.readyState, loaded });
      return original(...args);
    };
    (window as unknown as { __swRegisterCalls: typeof calls }).__swRegisterCalls = calls;
  });

  await page.goto("/");
  // The opposite failure: deferring must not mean never. The worker still
  // installs and takes control of the page.
  await page.evaluate(() => navigator.serviceWorker.ready);
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller), { timeout: 30_000 }).toBe(true);

  const calls = await page.evaluate(() => (window as unknown as { __swRegisterCalls: { readyState: string; loaded: boolean }[] }).__swRegisterCalls);
  expect(calls.length, "register() calls").toBe(1);
  expect(calls[0]).toEqual({ readyState: "complete", loaded: true });
});
