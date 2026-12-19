import { test, expect, type BrowserContext, type Page } from "@playwright/test";

import { completeOnboarding } from "./helpers/onboarding";
import { gotoPrecached, waitForPrecache } from "./helpers/offline";

// K14 — the test the task exists for.
//
// K2 shipped with a promise: "revocation still cuts everything instantly", and
// the DECISIONS.md entry says the companion view "is fetched and never cached,
// which is what keeps revocation instant". That was true of the code K2 wrote
// and false of the app it shipped inside. `defaultCache` from @serwist/next
// has a same-origin NetworkFirst rule for `/api/*` and another for
// navigations, so the service worker was quietly keeping the last good answer.
// Revoke a companion, put the phone in aeroplane mode, open the app: the week,
// the due date and the baby's name came back out of the cache.
//
// That is the whole failure, in the place it matters most — an ex-partner who
// has been removed from a pregnancy, holding a phone that still shows it.
//
// So this spec does the sequence: see it, lose access, go offline, see nothing.
// It asserts the cache directly as well as the screen, because a screen can be
// blank for the wrong reason (a slow render, a changed heading) while the
// answer sits in a Cache Storage entry waiting for the next reader.

interface View {
  pregnancyId: string;
  role: "owner" | "partner" | "family";
  snapshot: {
    week: number | null;
    dueDate: number | null;
    nextAppointmentAt: number | null;
    babyName: string | null;
    updatedAt: number;
  } | null;
  tasks?: { itemKey: string; doneAt: number | null; updatedAt: number }[];
}

const NOW = Date.now();
const BABY = "Milena";

function partnerView(): View {
  return {
    pregnancyId: "preg-1",
    role: "partner",
    snapshot: {
      week: 24,
      dueDate: NOW + 100 * 86400000,
      nextAppointmentAt: NOW + 5 * 86400000,
      babyName: BABY,
      updatedAt: NOW,
    },
    tasks: [],
  };
}

/**
 * A sharing server whose answer can be revoked between requests.
 *
 * `revoked` makes GET answer the way the real route answers a stranger: a 401
 * with no views. That is the state under test — not "the server is down", but
 * "the server says no", which is what a revoked companion actually meets.
 */
function revocableSharing() {
  const state = { revoked: false, offline: false, requests: 0 };

  const install = async (context: BrowserContext) => {
    // Matched by pathname, not by the `**/api/v1/sharing**` glob the other
    // specs use. Next names a build chunk
    // `/_next/static/chunks/app/api/v1/sharing/route-<hash>.js`, so the glob
    // also intercepts that chunk and serves it this JSON — which the service
    // worker then precaches, and which this spec would then find and report as
    // a leak. The false positive is only visible in a spec that inspects the
    // cache, which is why it has gone unnoticed until now.
    await context.route(
      (url) => url.pathname === "/api/v1/sharing",
      async (route) => {
      state.requests += 1;
      // `context.setOffline(true)` does not reach a request Playwright is
      // fulfilling itself — the stub would keep answering a phone with no
      // signal, and the service worker would never fall through to its cache,
      // which is the exact path under test. So "offline" is modelled here, at
      // the wire, the way the browser would see it.
      if (state.offline) return route.abort("internetdisconnected");
      if (route.request().method() === "POST") {
        return route.fulfill({
          status: state.revoked ? 401 : 200,
          contentType: "application/json",
          body: JSON.stringify(state.revoked ? { error: "sin acceso" } : { ok: true }),
        });
      }
      if (state.revoked) {
        return route.fulfill({
          status: 401,
          contentType: "application/json",
          body: JSON.stringify({ error: "sesión requerida" }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ views: [partnerView()] }),
      });
      },
    );
  };

  return { state, install };
}

/** Everything Cache Storage is holding, as `[cacheName, url]` pairs. */
async function cachedUrls(page: Page): Promise<[string, string][]> {
  return page.evaluate(async () => {
    const out: [string, string][] = [];
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) out.push([name, request.url]);
    }
    return out;
  });
}

test("a revoked companion gets nothing back from the service worker cache", async ({
  browser,
}) => {
  // Reads every entry of every cache one at a time: about 20 s alone on the
  // build laptop, and past the default 30 s when two workers share it.
  test.setTimeout(90_000);
  const server = revocableSharing();
  const context = await browser.newContext();
  await server.install(context);
  const page = await context.newPage();

  // 1. He accepts, and sees a real companion screen. This is the state that
  //    used to get cached.
  await completeOnboarding(page, { role: "Papá", landsOnHome: false });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Semana 24" })).toBeVisible();
  await expect(page.getByText(BABY)).toBeVisible();

  // The service worker has to be installed and controlling before "offline"
  // means anything — otherwise this passes for the boring reason.
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Semana 24" })).toBeVisible();

  // 2. Nothing about her pregnancy is in Cache Storage, before we even get to
  //    revocation. This is the assertion that fails without the NetworkOnly
  //    rules in app/sw.ts, on the very first pass.
  const cached = await cachedUrls(page);
  // By pathname, not substring: the precache legitimately holds a build chunk
  // named `.../chunks/app/api/v1/sharing/route-<hash>.js`, which is compiled
  // code, identical for every user, and not an answer about anybody.
  const sharing = cached.filter(
    ([, url]) => new URL(url).pathname === "/api/v1/sharing",
  );
  expect(
    sharing,
    "the companion snapshot is in Cache Storage, so revoking access cannot " +
      "cut it — see SESSION_BEARING_API in app/sw.ts",
  ).toEqual([]);

  // And no cached copy of the response body anywhere else, under any name.
  for (const [name, url] of cached) {
    const body = await page.evaluate(
      async ([cacheName, entry]) => {
        const response = await (await caches.open(cacheName!)).match(entry!);
        if (!response) return "";
        try {
          return (await response.clone().text()).slice(0, 200_000);
        } catch {
          return "";
        }
      },
      [name, url] as const,
    );
    expect(body, `${name} → ${url}`).not.toContain(BABY);
  }

  // 3. Access is revoked, and the phone loses signal — the order that matters.
  //    He never gets a chance to see the 401 online.
  server.state.revoked = true;
  server.state.offline = true;
  await context.setOffline(true);

  await page.reload();

  // 4. Nothing. Not the week, not the name, not the due date. A NetworkOnly
  //    navigation that cannot reach the server falls through to /offline,
  //    which is the honest answer: this screen needs the server.
  await expect(page.getByText(BABY)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Semana 24" })).toHaveCount(0);

  await context.close();
});

test("the public content a companion is entitled to still works offline", async ({
  browser,
}) => {
  // The other half, and the reason the fix is two narrow patterns rather than
  // "stop caching". Cutting a revoked companion off must not cut everybody
  // else off from the 42 week pages, which are the same for every reader and
  // are what makes this app usable on a bus.
  const server = revocableSharing();
  const context = await browser.newContext();
  await server.install(context);
  const page = await context.newPage();

  await completeOnboarding(page, { role: "Papá", landsOnHome: false });
  await waitForPrecache(page, ["/semana/24"]);

  server.state.revoked = true;
  server.state.offline = true;
  await context.setOffline(true);

  await gotoPrecached(page, "/semana/24");
  await expect(page.getByRole("heading", { name: "Para hacer esta semana" })).toBeVisible();

  await context.close();
});

// ---------------------------------------------------------------------------
// Plan item 1.3 — the account gate rechecks in the background.
//
// A phone with a verified account keeps its screens on a route change and on
// focus; the server is asked once when the app opens and then at most every
// five minutes. Everything that revokes access still closes the screen at
// once. These tests drive the real gate (components/AccountEntryGate.tsx)
// with `accountRequired: true`, as in production.

type Account = { current: string | null; requests: number };

async function serveGateAccount(context: BrowserContext, account: Account) {
  await context.route("**/api/v1/auth-status", (route) => {
    account.requests += 1;
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        providers: ["google"], credentialsAvailable: false, accountRequired: true,
        signedIn: account.current !== null, accountId: account.current,
      }),
    });
  });
  // A signed-in sync, so the sync engine confirms the session itself and does
  // not ask auth-status on focus: the requests counted are the gate's.
  await context.route("**/api/v1/sync**", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(route.request().method() === "POST"
      ? { results: [], serverTime: Date.now(), accountId: account.current }
      : { records: [], serverTime: Date.now(), accountId: account.current }),
  }));
}

/** Records, from the first frame of every document, whether `text` was ever painted. */
async function watchFor(page: Page, flag: string, text: string) {
  await page.addInitScript(([key, needle]) => {
    const note = () => {
      if (document.body?.innerText.includes(needle!)) sessionStorage.setItem(key!, "1");
    };
    new MutationObserver(note).observe(document, { subtree: true, childList: true, characterData: true });
  }, [flag, text] as const);
}
const seen = (page: Page, flag: string) => page.evaluate((key) => sessionStorage.getItem(key) === "1", flag);
const forget = (page: Page, flag: string) => page.evaluate((key) => sessionStorage.removeItem(key), flag);

async function signedInHome(page: Page, context: BrowserContext, account: Account) {
  await completeOnboarding(page);
  await serveGateAccount(context, account);
  await page.goto("/");
  await expect(page.getByText("Tip de hoy")).toBeVisible();
}

const tools = (page: Page) => page.locator('nav[aria-label="Navegación principal"] a[href="/herramientas"]');

test("1.3: a route change shows the next screen at once, with no account check and no remount", async ({ page, context }) => {
  const account: Account = { current: "owner", requests: 0 };
  await watchFor(page, "checking", "Comprobando tu cuenta");
  await watchFor(page, "opening", "Abriendo tu embarazo");
  await signedInHome(page, context, account);
  await forget(page, "checking");
  await forget(page, "opening");
  // The bottom nav lives inside the gate: if the gate unmounts its children,
  // this marker is gone.
  await page.locator('nav[aria-label="Navegación principal"]').evaluate((nav) => nav.setAttribute("data-gate-probe", "kept"));
  const before = account.requests;
  await tools(page).click();
  await expect(page).toHaveURL(/\/herramientas$/);
  await expect(page.getByRole("heading", { name: "Herramientas", level: 1 })).toBeVisible();
  await expect(page.locator('nav[data-gate-probe="kept"]')).toHaveCount(1);
  expect(await seen(page, "checking")).toBe(false);
  expect(await seen(page, "opening")).toBe(false);
  // Hoy's own late mounts may still ask auth-status; the gate itself does not.
  // The tools page mounts nothing that asks, so the count stays put.
  await page.waitForTimeout(500);
  expect(account.requests).toBe(before);
});

test("1.3: focus within 5 minutes makes no request and hides nothing; after 5 minutes it rechecks in the background", async ({ page, context }) => {
  await page.clock.install();
  const account: Account = { current: "owner", requests: 0 };
  await watchFor(page, "checking", "Comprobando tu cuenta");
  await signedInHome(page, context, account);
  await page.goto("/herramientas/diario");
  const note = page.locator("#entrada");
  await note.fill("Borrador sintético");
  await page.waitForTimeout(500);
  const before = account.requests;
  await page.clock.fastForward("04:00");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.waitForTimeout(500);
  expect(account.requests).toBe(before);
  await expect(note).toBeVisible();

  // The opposite failure: after five minutes the server IS asked again, and
  // a same-account answer leaves the screen, the draft and focus untouched.
  await note.focus();
  await page.clock.fastForward("01:01");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => account.requests).toBe(before + 1);
  await expect(note).toBeVisible();
  await expect(note).toHaveValue("Borrador sintético");
  await expect(note).toBeFocused();
  expect(await seen(page, "checking")).toBe(false);
});

test("1.3: a background recheck that finds the account signed out closes the screen", async ({ page, context }) => {
  await page.clock.install();
  const account: Account = { current: "owner", requests: 0 };
  await signedInHome(page, context, account);
  account.current = null;
  await page.clock.fastForward("05:01");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page).toHaveURL(/\/cuenta\?returnTo=/);
  await expect(page.getByText("Tip de hoy")).toHaveCount(0);
});

test("1.3: revoked in another tab unmounts at once, without a request or a focus", async ({ page, context }) => {
  const account: Account = { current: "owner", requests: 0 };
  await signedInHome(page, context, account);
  const second = await context.newPage();
  await second.goto("/guias");
  // What sign-out, account deletion and device wipe leave behind in any tab
  // (lib/sw/privateCaches.ts → clearOfflineAccess).
  await second.evaluate(() => localStorage.removeItem("mibebe.auth.offline.v1"));
  await expect(page.getByRole("heading", { name: "No pudimos comprobar tu cuenta" })).toBeVisible();
  await expect(page.getByText("Tip de hoy")).toHaveCount(0);
});

test("1.3: a sign-out elsewhere while reading a public page is not carried back into a private screen", async ({ page, context }) => {
  const account: Account = { current: "owner", requests: 0 };
  await signedInHome(page, context, account);
  // Public reading keeps the grant (no request) ...
  await page.locator('nav[aria-label="Navegación principal"] a[href="/guias"]').click();
  await expect(page).toHaveURL(/\/guias$/);
  // ... until another tab signs out.
  account.current = null;
  const second = await context.newPage();
  await second.goto("/guias");
  await second.evaluate(() => localStorage.removeItem("mibebe.auth.offline.v1"));
  await second.close();
  // A soft navigation back to Hoy must not paint her records.
  await page.evaluate(() => {
    const note = () => { if (document.body?.innerText.includes("Tip de hoy")) sessionStorage.setItem("tip", "1"); };
    new MutationObserver(note).observe(document, { subtree: true, childList: true, characterData: true });
  });
  await page.locator('nav[aria-label="Navegación principal"] a[href="/"]').click();
  await expect(page).toHaveURL(/\/cuenta\?returnTo=/);
  expect(await page.evaluate(() => sessionStorage.getItem("tip"))).toBeNull();
});

for (const [label, next] of [["a different account", "other"], ["signed out", null]] as const) {
  test(`1.3: a screen's own auth-status answer of ${label} closes a carried grant at once`, async ({ page, context }) => {
    // E.g. /familia's inline sign-in card: a sign-in there soft-navigates
    // without passing through /cuenta, so the gate must hear other screens.
    const account: Account = { current: "owner", requests: 0 };
    await signedInHome(page, context, account);
    await page.goto("/ajustes");
    const familia = page.locator('main a[href="/familia"]').first();
    await expect(familia).toBeVisible();
    account.current = next;
    await familia.click();
    if (next === null) await expect(page).toHaveURL(/\/cuenta\?returnTo=/);
    else await expect(page.getByRole("heading", { name: "Este teléfono tiene datos de otra cuenta" })).toBeVisible();
    await expect(page.locator('nav[aria-label="Navegación principal"]')).toHaveCount(next === null ? 1 : 0);
  });
}

for (const outcome of ["wiped", "wipe fails"] as const) {
  test(`1.3 + PR 191: resetting a mismatched phone never shows a carried grant's screen (${outcome})`, async ({ page, context }) => {
    await page.clock.install();
    const account: Account = { current: "owner", requests: 0 };
    await signedInHome(page, context, account);
    await tools(page).click();
    await expect(page.getByRole("heading", { name: "Herramientas", level: 1 })).toBeVisible();
    // The grant is carried; then the server answers for somebody else.
    account.current = "other";
    await page.clock.fastForward("05:01");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.getByRole("heading", { name: "Este teléfono tiene datos de otra cuenta" })).toBeVisible();
    // From here on, nothing private may be painted again in this document.
    await page.evaluate(() => {
      const note = () => {
        if (document.querySelector('nav[aria-label="Navegación principal"]') || document.body?.innerText.includes("Tip de hoy")) sessionStorage.setItem("leak", "1");
      };
      new MutationObserver(note).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
    });
    // The wipe re-asks the session; hold that answer to look at the screen mid-reset.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await context.route("**/api/v1/auth-status", async (route) => {
      await held;
      if (outcome === "wipe fails") return route.abort("internetdisconnected").catch(() => {});
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ providers: [], credentialsAvailable: false, accountRequired: true, signedIn: true, accountId: "other" }) }).catch(() => {});
    });
    await page.getByRole("button", { name: "Borrar los datos de este teléfono" }).click();
    await page.getByRole("button", { name: "Sí, borrar los datos del teléfono" }).click();
    await expect(page.getByText("Borrando los datos del teléfono…")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Herramientas", level: 1 })).toHaveCount(0);
    // Focus and a revocation event while resetting change nothing visible.
    await page.evaluate(() => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("mibebe:account-access-revoked"));
    });
    await expect(page.getByText("Borrando los datos del teléfono…")).toBeVisible();
    if (outcome === "wiped") {
      const leaked = page.evaluate(() => sessionStorage.getItem("leak"));
      expect(await leaked).toBeNull();
      release();
      await expect(page).toHaveURL(/\/cuenta$/);
    } else {
      release();
      await expect(page.getByRole("alert").filter({ hasText: "No pudimos completar el borrado" })).toBeVisible();
      await expect(page.getByRole("heading", { name: "No pudimos comprobar tu cuenta" })).toBeVisible();
      await expect(page.getByRole("heading", { name: "Herramientas", level: 1 })).toHaveCount(0);
      expect(await page.evaluate(() => sessionStorage.getItem("leak"))).toBeNull();
    }
  });
}

test("1.3: a DIFFERENT account never sees the previous account's screen, not even for one frame", async ({ page, context }) => {
  await page.clock.install();
  const account: Account = { current: "owner", requests: 0 };
  await signedInHome(page, context, account);
  // Somebody else signs in on this phone and opens the app.
  account.current = "other";
  await watchFor(page, "tip", "Tip de hoy");
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Este teléfono tiene datos de otra cuenta" })).toBeVisible();
  expect(await seen(page, "tip")).toBe(false);
  await page.goto("/herramientas");
  await expect(page.getByRole("heading", { name: "Este teléfono tiene datos de otra cuenta" })).toBeVisible();
  expect(await seen(page, "tip")).toBe(false);
  await expect(page.getByRole("heading", { name: "Herramientas", level: 1 })).toHaveCount(0);

  // The owner comes back; a background recheck that meets a different
  // account takes her screen down instead of leaving it up for the bind.
  account.current = "owner";
  await page.evaluate(() => localStorage.removeItem("mibebe.auth.offline.v1"));
  await page.goto("/herramientas");
  await expect(page.getByRole("heading", { name: "Herramientas", level: 1 })).toBeVisible();
  account.current = "other";
  await page.clock.fastForward("05:01");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByRole("heading", { name: "Este teléfono tiene datos de otra cuenta" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Herramientas", level: 1 })).toHaveCount(0);
});
