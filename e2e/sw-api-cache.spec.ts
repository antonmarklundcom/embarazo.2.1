import { test, expect, type Page } from "@playwright/test";

import { waitForPrecache } from "./helpers/offline";

// Plan item 1.5 — the service worker is private by default for the API: only
// the public list (flags, placements, directory, preguntas, poll results) may
// be kept. Before this item an API route that was not on the session list
// fell through to `defaultCache`, whose NetworkFirst rule wrote it to `apis`.

async function cachedApiPaths(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const found: string[] = [];
    for (const name of await caches.keys()) {
      if (name.includes("precache")) continue;
      for (const key of await (await caches.open(name)).keys()) {
        const url = new URL(key.url);
        if (url.pathname.startsWith("/api/")) found.push(`${name} ${url.pathname}`);
      }
    }
    return found.sort();
  });
}

test("an API route off the public list is never cached; public answers still are", async ({ page }) => {
  await page.goto("/emergencia");
  await waitForPrecache(page, ["/emergencia"]);

  const statuses = await page.evaluate(async () => {
    const paths = ["/api/v1/health", "/api/v1/poll/nombre-pensado", "/api/v1/flags"];
    return Promise.all(paths.map(async (path) => (await fetch(path)).status));
  });
  expect(statuses).toEqual([200, 200, 200]);

  // Writes from a NetworkFirst strategy finish after the response is handed
  // back; poll until the public answers are in.
  await expect.poll(() => cachedApiPaths(page)).toEqual([
    "mibebe-api /api/v1/flags",
    "mibebe-api /api/v1/poll/nombre-pensado",
  ]);
  // `/api/v1/health` reads no session and is not public: private by default.
  expect((await cachedApiPaths(page)).some((entry) => entry.endsWith("/api/v1/health"))).toBe(false);

  // The opposite failure: offline, the public answers still come back.
  await page.context().setOffline(true);
  const offline = await page.evaluate(async () => {
    const poll = await fetch("/api/v1/poll/nombre-pensado").then((r) => r.status, () => "failed");
    const health = await fetch("/api/v1/health").then((r) => r.status, () => "failed");
    return { poll, health };
  });
  expect(offline).toEqual({ poll: 200, health: "failed" });
});
