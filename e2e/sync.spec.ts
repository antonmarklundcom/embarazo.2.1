import { test, expect, type BrowserContext, type Page } from "@playwright/test";

import { completeOnboarding } from "./helpers/onboarding";

// BUILD-PLAN A3 — "airplane-mode edits sync on reconnect; two profiles signed
// into the same account converge."
//
// CI has no MySQL and no OAuth, so the server is stood up here instead: a
// ~40-line in-memory implementation of the /api/v1/sync wire contract, shared
// by both browser contexts through `page.route`. What that leaves under test is
// exactly the half that cannot be unit-tested — the real client engine, the
// real Dexie v5 stores, the real stamping hooks and the real merge, driven by a
// real browser going offline and back. The server's own last-write-wins logic
// is covered separately in `lib/server/sync.test.ts`.

interface StoredRecord {
  store: string;
  recordId: string;
  updatedAt: number;
  deletedAt: number | null;
  serverUpdatedAt: number;
  payload: unknown;
}

function fakeServer() {
  const rows = new Map<string, StoredRecord>();
  let clock = 1;

  return {
    rows,
    // A6: which account this session belongs to. Reassigning it stands in for
    // signing out and back in as somebody else.
    accountId: "user-a",
    push(records: StoredRecord[]) {
      const results = [];
      for (const record of records) {
        const key = `${record.store}|${record.recordId}`;
        const existing = rows.get(key);
        if (!existing || record.updatedAt > existing.updatedAt) {
          clock += 1;
          rows.set(key, { ...record, serverUpdatedAt: clock });
          results.push({
            store: record.store,
            recordId: record.recordId,
            outcome: "accepted",
          });
        } else {
          results.push({
            store: record.store,
            recordId: record.recordId,
            outcome: "stale",
          });
        }
      }
      return { results, serverTime: Date.now(), accountId: this.accountId };
    },
    pull(since: number) {
      const records = [...rows.values()]
        .filter((r) => r.serverUpdatedAt >= since)
        .sort((a, b) => a.serverUpdatedAt - b.serverUpdatedAt);
      return { records, serverTime: Date.now(), accountId: this.accountId };
    },
  };
}

async function serve(
  context: BrowserContext,
  server: ReturnType<typeof fakeServer>,
) {
  await context.route("**/api/v1/auth-status", route => route.fulfill({
    json: {providers:["google"],signedIn:true,accountId:server.accountId,accountRequired:true},
  }));
  // 0.13: a linked phone asks the owner view on start (her other phones learn
  // a pause from it). CI has no database, where the real route would hang;
  // answer as a server without sharing does.
  await context.route("**/api/v1/sharing**", (route) => route.fulfill({ status: 404, json: { error: "no disponible" } }));
  await context.route("**/api/v1/sync**", async (route) => {
    const request = route.request();
    if (request.method() === "POST") {
      const body = request.postDataJSON() as { records: StoredRecord[] };
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(server.push(body.records)),
      });
    }
    const since = Number(new URL(request.url()).searchParams.get("since") ?? 0);
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(server.pull(since)),
    });
  });
}


/**
 * Force an immediate sync instead of waiting out the three-second debounce.
 * Retries once: coming back online can let a navigation that was queued while
 * offline finish, which tears down the execution context mid-evaluate.
 */
async function reconnect(page: Page) {
  await page.waitForLoadState("domcontentloaded");
  try {
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
  } catch {
    await page.waitForLoadState("domcontentloaded");
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
  }
}

test("an offline edit reaches a second device on reconnect", async ({
  browser,
}) => {
  const server = fakeServer();

  const contextA = await browser.newContext();
  await serve(contextA, server);
  const a = await contextA.newPage();
  await completeOnboarding(a);

  // Airplane mode. Navigate first: /herramientas/peso is not in the service
  // worker's precache list, and this test is about writing offline, not about
  // the precache manifest (e2e/offline.spec.ts covers that).
  await a.goto("/herramientas/peso");
  await expect(a.locator("#kg")).toBeVisible();
  await contextA.setOffline(true);
  await a.locator("#kg").fill("61.5");
  await a.getByRole("button", { name: /Guardar/ }).click();
  await expect(a.getByText("61,5 kg").or(a.getByText("61.5 kg"))).toBeVisible();

  // Nothing left the device while offline.
  expect(
    [...server.rows.values()].some((r) => r.store === "weightEntries"),
  ).toBe(false);

  // Reconnect.
  await contextA.setOffline(false);
  await reconnect(a);
  await expect
    .poll(() => [...server.rows.values()].filter((r) => r.store === "weightEntries").length)
    .toBe(1);

  // A second device on the same account, with an empty IndexedDB. It is NOT
  // onboarded here: the pull is expected to bring the profile and pregnancy
  // across, which is the whole "new phone, sign in, everything is there"
  // promise. If sync were broken, this device would show the onboarding gate.
  const contextB = await browser.newContext();
  await serve(contextB, server);
  const b = await contextB.newPage();
  await b.goto("/");
  await expect(b.getByText("Tip de hoy")).toBeVisible({ timeout: 15_000 });

  await b.goto("/herramientas/peso");
  await reconnect(b);

  await expect(b.getByText("61,5 kg").or(b.getByText("61.5 kg"))).toBeVisible({
    timeout: 15_000,
  });

  await contextA.close();
  await contextB.close();
});

test("a deletion propagates instead of coming back", async ({ browser }) => {
  const server = fakeServer();

  const contextA = await browser.newContext();
  await serve(contextA, server);
  const a = await contextA.newPage();
  await completeOnboarding(a);
  await a.goto("/herramientas/peso");
  await a.locator("#kg").fill("62");
  await a.getByRole("button", { name: /Guardar/ }).click();
  await reconnect(a);
  await expect
    .poll(() => [...server.rows.values()].filter((r) => r.store === "weightEntries").length)
    .toBe(1);

  // Delete it, sync, and confirm the tombstone — not the row — is what the
  // server holds. A hard delete would be undone by the very next pull.
  await a.getByRole("button", { name: /Borrar|Eliminar/ }).first().click();
  await reconnect(a);
  await expect
    .poll(
      () =>
        [...server.rows.values()].find((r) => r.store === "weightEntries")
          ?.deletedAt !== null,
    )
    .toBe(true);
  expect(
    [...server.rows.values()].find((r) => r.store === "weightEntries")?.payload,
  ).toBeNull();

  await contextA.close();
});

test("the app works with no account and no sync server at all", async ({
  page,
  context,
}) => {
  // The non-negotiable (BUILD-PLAN standing rule 3): with /api/v1/sync 404ing
  // — which is exactly what a deployment with no database does — nothing about
  // the app changes. This is the "seguir sin cuenta" path.
  await context.route("**/api/v1/sync**", (route) =>
    route.fulfill({ status: 404, body: "sync no disponible" }),
  );

  await completeOnboarding(page);
  await page.goto("/herramientas/peso");
  await page.locator("#kg").fill("60");
  await page.getByRole("button", { name: /Guardar/ }).click();
  await expect(page.getByText("60 kg").first()).toBeVisible();

  // Still there after a reload, with no error surfaced anywhere.
  await page.reload();
  await expect(page.getByText("60 kg").first()).toBeVisible();
});


test("a local-only user's data uploads once when they sign in", async ({
  browser,
}) => {
  // BUILD-PLAN A6: "local-only → sign-in results in exactly one copy of every
  // record on both sides."
  const server = fakeServer();
  const context = await browser.newContext();

  // Before signing in: /api/v1/sync does not exist for this visitor, and
  // auth-status says so — the sync engine asks it first (2026-10-17) so a
  // signed-out visitor never probes /api/v1/sync. Both flip together on
  // sign-in, as they do on the real server (one session behind both).
  let signedIn = false;
  await context.route("**/api/v1/auth-status", route => route.fulfill({
    json: signedIn
      ? { providers: ["google"], signedIn: true, accountId: server.accountId, accountRequired: true }
      : { providers: ["google"], signedIn: false, accountId: null, accountRequired: false },
  }));
  await context.route("**/api/v1/sync**", async (route) => {
    if (!signedIn) {
      return route.fulfill({ status: 401, body: "sesión requerida" });
    }
    const request = route.request();
    if (request.method() === "POST") {
      const body = request.postDataJSON() as { records: StoredRecord[] };
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(server.push(body.records)),
      });
    }
    const since = Number(new URL(request.url()).searchParams.get("since") ?? 0);
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(server.pull(since)),
    });
  });

  const page = await context.newPage();
  await completeOnboarding(page);
  await page.goto("/herramientas/peso");
  await page.locator("#kg").fill("58");
  await page.getByRole("button", { name: /Guardar/ }).click();
  await expect(page.getByText("58 kg").first()).toBeVisible();

  // Nothing has left the device.
  expect(server.rows.size).toBe(0);

  // Sign in. A real sign-in navigates, which is what clears the engine's
  // "stand down" flag for the page load.
  signedIn = true;
  await page.goto("/ajustes");
  await reconnect(page);

  await expect.poll(() => server.rows.size).toBeGreaterThan(0);
  await expect
    .poll(() =>
      [...server.rows.values()].filter((r) => r.store === "weightEntries")
        .length,
    )
    .toBe(1);

  // Exactly one copy of each singleton, not one per device.
  const stores = [...server.rows.values()].map((r) => r.store);
  expect(stores.filter((s) => s === "profile")).toHaveLength(1);
  expect(stores.filter((s) => s === "pregnancy")).toHaveLength(1);

  // Syncing again uploads nothing new — the rows are no longer dirty.
  const sizeAfterFirstLink = server.rows.size;
  await reconnect(page);
  await page.waitForTimeout(500);
  expect(server.rows.size).toBe(sizeAfterFirstLink);

  await context.close();
});

test("data is not uploaded into a different account", async ({ browser }) => {
  // sign in as A → sync → sign out → sign in as B. Without the A6 guard, every
  // row touched in between lands in B's account.
  const server = fakeServer();
  const contextA = await browser.newContext();
  await serve(contextA, server);
  const a = await contextA.newPage();

  await completeOnboarding(a);
  await a.goto("/herramientas/peso");
  await a.locator("#kg").fill("59");
  await a.getByRole("button", { name: /Guardar/ }).click();
  await reconnect(a);
  await expect.poll(() => server.rows.size).toBeGreaterThan(0);

  const rowsUnderA = server.rows.size;

  // Somebody else signs in on this phone.
  server.accountId = "user-b";
  // The reload is load-bearing — "Guardar" is disabled once today's weight is
  // saved, and a fresh page is what re-enables it. What it must not do is
  // navigate while the round-trip `reconnect` just kicked off is still in
  // flight: `expect.poll` above returns as soon as the SERVER has the rows,
  // which is before the client has finished with the response. Navigating in
  // that window is how this aborted with `net::ERR_ABORTED` on loaded CI
  // runners while passing on every developer machine.
  await a.waitForLoadState("networkidle");
  await a.goto("/herramientas/peso");
  await expect(a.getByRole("heading", { name: "Este teléfono tiene datos de otra cuenta" })).toBeVisible();
  await expect(a.locator("#kg")).toHaveCount(0);
  await reconnect(a);

  // B cannot access or edit A's records, and nothing is uploaded into B.
  expect(server.rows.size).toBe(rowsUnderA);

  await contextA.close();
});

// ---------------------------------------------------------------------------
// BUILD-PLAN I1 / U6 — the support-forced resync, in a real browser
// ---------------------------------------------------------------------------
//
// `lib/server/sync.test.ts` proves the protocol converges. What only a browser
// can prove is the half that lives in Dexie: that a device which has already
// caught up, and would otherwise pull nothing, actually forgets its cursor when
// the epoch moves and re-downloads an account it had lost locally.
//
// That is the ticket this feature exists for — "perdí mis datos" — and the
// failure it is guarding against is a device that cheerfully reports "synced"
// while showing an empty app.

test("a forced resync brings an emptied device's records back", async ({
  browser,
}) => {
  const server = fakeServer();
  // The epoch support bumps. Served on every response from the moment the
  // fake server is installed, exactly as the real route does.
  let epoch = 1;
  const withEpoch = <T,>(body: T) => ({ ...body, epoch });

  const context = await browser.newContext();
  // Signed in throughout: the sync engine asks auth-status before it syncs.
  await context.route("**/api/v1/auth-status", route => route.fulfill({
    json: { providers: ["google"], signedIn: true, accountId: server.accountId, accountRequired: true },
  }));
  await context.route("**/api/v1/sync**", async (route) => {
    const request = route.request();
    if (request.method() === "POST") {
      const body = request.postDataJSON() as { records: StoredRecord[] };
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(withEpoch(server.push(body.records))),
      });
    }
    const since = Number(new URL(request.url()).searchParams.get("since") ?? 0);
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(withEpoch(server.pull(since))),
    });
  });

  const page = await context.newPage();
  await completeOnboarding(page);

  await page.goto("/herramientas/peso");
  await page.locator("#kg").fill("61.5");
  await page.getByRole("button", { name: /Guardar/ }).click();
  await expect(page.getByText("61,5 kg").or(page.getByText("61.5 kg"))).toBeVisible();

  await reconnect(page);
  await expect
    .poll(() => [...server.rows.values()].filter((r) => r.store === "weightEntries").length)
    .toBe(1);

  // Now lose the local copy the way a real device does — the browser's storage
  // is cleared, the server still has everything — while the cursor stays where
  // it was. Without the epoch this device asks for "everything since my
  // cursor", gets nothing, and reports success over an empty screen.
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("mibebe");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const tx = db.transaction(["weightEntries"], "readwrite");
    tx.objectStore("weightEntries").clear();
    await new Promise((resolve) => {
      tx.oncomplete = resolve;
    });
  });

  await page.reload();
  await expect(page.getByText("61,5 kg").or(page.getByText("61.5 kg"))).toHaveCount(0);

  // Support presses "forzar resincronización".
  epoch = 2;

  await reconnect(page);
  await page.waitForTimeout(1_000);
  await page.reload();

  await expect(
    page.getByText("61,5 kg").or(page.getByText("61.5 kg")),
  ).toBeVisible();

  await context.close();
});
