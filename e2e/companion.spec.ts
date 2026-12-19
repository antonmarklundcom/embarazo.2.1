import { test, expect, type BrowserContext } from "@playwright/test";

import { completeOnboarding } from "./helpers/onboarding";
import { openHomeSection } from "./helpers/homeSections";
import { serveIdentity } from "./helpers/identity";
import { serveClientFlags } from "./helpers/flags";

// BUILD-PLAN K2 — the companion experience.
//
// CI has no MySQL and no OAuth, so the sharing server is stood up here the way
// A3 stood up the sync wire: a small in-memory implementation of the
// `/api/v1/sharing` contract, shared with the page through `context.route`.
// What that leaves under test is the half that cannot be unit-tested — the real
// components, the real role rules, the real request bodies — driven by a real
// browser.
//
// The server's own authorisation is not what these tests assert (a stub cannot
// prove a membership check); that lives in `lib/sharing/routeContract.test.ts`
// and `lib/server/account.test.ts`. What these prove is that the client asks
// for the right thing, sends only ids, and shows each role exactly what it is
// entitled to.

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
  extras?: {
    weightGrams: number | null;
    weightAt: number | null;
    kickCount: number | null;
    kickAt: number | null;
  };
  cheers?: { cheerId: string; createdAt: number; seenAt: number | null }[];
}

const NOW = Date.now();

function snapshot(week: number) {
  return {
    week,
    dueDate: NOW + 100 * 86400000,
    nextAppointmentAt: NOW + 5 * 86400000,
    babyName: "Silvia",
    updatedAt: NOW,
  };
}

function fakeSharing(initial: View[]) {
  return {
    views: initial,
    posts: [] as Record<string, unknown>[],
    /** 0.7: the server's levels and revision, as the real route keeps them. */
    sharing: { revision: 0, levels: { peso: false, pataditas: false, fotos: false } },
  };
}

async function serve(
  context: BrowserContext,
  server: ReturnType<typeof fakeSharing>,
) {
  await context.route("**/api/v1/sharing**", async (route) => {
    const request = route.request();
    const reply = (body: unknown, status = 200) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (request.method() === "POST") {
      const body = request.postDataJSON() as Record<string, unknown>;
      server.posts.push(body);
      // 0.7: the levels change through their own revision-checked action.
      if (body.action === "set-levels" || body.action === "publish") {
        if (body.revision !== undefined && body.revision !== server.sharing.revision) {
          return reply({ ok: false, reason: "revision-conflict", sharing: server.sharing, pregnancyId: "preg-1" }, 409);
        }
        if (body.action === "set-levels") {
          server.sharing = { revision: server.sharing.revision + 1, levels: body.levels as typeof server.sharing.levels };
        }
        return reply({ ok: true, sharing: server.sharing, pregnancyId: "preg-1" });
      }
      return reply({ ok: true });
    }
    return reply({
      views: server.views.map((view) => (view.role === "owner" ? { ...view, sharing: server.sharing } : view)),
    });
  });
}

/**
 * K7 (§7) — tell the app there is a session.
 *
 * `/familia` now checks before rendering its invite controls: signed out,
 * every one of them posts to a route that answers 401, so the screen was a set
 * of buttons that could only fail. A spec that stubs the sharing API is
 * standing up a signed-in user and has to stand up the signal that says so.
 *
 * Installed **after** `completeOnboarding`, deliberately. These specs run in a
 * build with no auth configured, and the shared onboarding walk-through takes
 * the "Seguir sin cuenta" path that only exists when the app believes accounts
 * are unavailable. Stubbing this before onboarding would remove the button the
 * helper clicks.
 */
async function pretendSignedIn(
  context: BrowserContext,
  account: string | { current: string } = "u1",
) {
  // F01: a signed-in session also answers the identity probe the snapshot
  // publish now asks before sending this phone's data.
  await serveIdentity(context, account);
  await context.route(
    (url) => url.pathname === "/api/v1/auth-status",
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ providers: ["google"], signedIn: true, accountRequired: false, accountId: account }),
      }),
  );
}

test("a pareja who accepted an invite gets a real home screen", async ({
  browser,
}) => {
  const server = fakeSharing([
    {
      pregnancyId: "preg-1",
      role: "partner",
      snapshot: snapshot(24),
      tasks: [{ itemKey: "bolso-carne", doneAt: null, updatedAt: NOW }],
    },
  ]);
  const context = await browser.newContext();
  await serve(context, server);
  const page = await context.newPage();

  await completeOnboarding(page, { role: "Papá", landsOnHome: false });
  await page.goto("/");

  // The week comes from her device; the words come from his own bundle.
  await expect(page.getByRole("heading", { name: "Semana 24" })).toBeVisible();
  await expect(page.getByText("Silvia")).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Esta semana, para vos" }),
  ).toContainText("pataditas");

  // The list she asked him to take care of, rendered from the local seed —
  // the wire carried only "bolso-carne".
  await expect(page.getByText("Carné perinatal con tus controles")).toBeVisible();
  await page
    .getByRole("button", { name: /Carné perinatal con tus controles/ })
    .click();

  await expect
    .poll(() => server.posts.filter((p) => p.action === "complete-task").length)
    .toBe(1);
  expect(server.posts.find((p) => p.action === "complete-task")).toEqual({
    action: "complete-task",
    pregnancyId: "preg-1",
    itemKey: "bolso-carne",
    done: true,
  });

  await context.close();
});

test("mandale ánimo sends an id and nothing a person wrote", async ({
  browser,
}) => {
  const server = fakeSharing([
    { pregnancyId: "preg-1", role: "partner", snapshot: snapshot(24), tasks: [] },
  ]);
  const context = await browser.newContext();
  await serve(context, server);
  const page = await context.newPage();

  await completeOnboarding(page, { role: "Papá", landsOnHome: false });
  await page.goto("/");

  const cheers = page.getByRole("region", { name: "Mandale ánimo" });
  await expect(cheers).toBeVisible();
  // There is no text input in this feature, on purpose: a free-text channel
  // into a pregnant user's home screen is a moderation surface.
  await expect(cheers.locator("input, textarea")).toHaveCount(0);

  await page.getByRole("button", { name: "Mandar ánimo: ¡Fuerza!" }).click();
  await expect(page.getByText("Listo, se lo mandamos.")).toBeVisible();

  const sent = server.posts.find((p) => p.action === "cheer");
  expect(sent).toEqual({
    action: "cheer",
    pregnancyId: "preg-1",
    cheerId: "fuerza",
  });

  await context.close();
});

test("familia sees the week and the content, but never the checklist", async ({
  browser,
}) => {
  // The server does not send `tasks` to a family member at all — this asserts
  // the client half: nothing on their screen goes looking for a list.
  const server = fakeSharing([
    { pregnancyId: "preg-1", role: "family", snapshot: snapshot(24) },
  ]);
  const context = await browser.newContext();
  await serve(context, server);
  const page = await context.newPage();

  await completeOnboarding(page, { role: "Familia o amistades", landsOnHome: false });
  await page.goto("/");

  await expect(page.getByRole("heading", { name: "Semana 24" })).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Esta semana, para vos" }),
  ).toContainText("regalar");
  // The wider family's line for week 24 (lib/seed/py/familyLines.json).
  await expect(page.getByTestId("family-line")).toContainText("Esta semana, la familia puede…");
  await expect(page.getByTestId("family-line")).toContainText("ropa de bebé guardada");
  // Ánimo is for everyone who is close; the checklist is not.
  await expect(page.getByRole("region", { name: "Mandale ánimo" })).toBeVisible();
  await expect(page.getByText("Tu lista")).toHaveCount(0);

  await context.close();
});

test("the mamá sees the ánimos, grouped, and acknowledges them once", async ({
  browser,
}) => {
  const server = fakeSharing([
    {
      pregnancyId: "preg-1",
      role: "owner",
      snapshot: snapshot(24),
      cheers: [
        { cheerId: "te-quiero", createdAt: NOW, seenAt: null },
        { cheerId: "te-quiero", createdAt: NOW - 1000, seenAt: null },
        { cheerId: "fuerza", createdAt: NOW - 90_000_000, seenAt: null },
      ],
    },
  ]);
  const context = await browser.newContext();
  await serve(context, server);
  // Growth plan item 20b: the Guaraní line needs the `guarani` flag.
  await serveClientFlags(context, { guarani: true });
  const page = await context.newPage();

  await completeOnboarding(page);
  // "Hoy corto": the ánimos sit in the "Acompañada" row.
  await openHomeSection(page, "Acompañada");

  const card = page.getByRole("region", { name: "Ánimos de tu familia" });
  await expect(card).toBeVisible();
  await expect(card).toContainText("Te quiero");
  await expect(card).toContainText("×2");
  // Guaraní rides along where the phrase is really said in Guaraní.
  await expect(card).toContainText("Rohayhu");

  // Acknowledged once per visit, not once per render.
  await expect
    .poll(() => server.posts.filter((p) => p.action === "cheers-seen").length)
    .toBe(1);

  await context.close();
});

test("revoking access cuts the companion screen off on the next load", async ({
  browser,
}) => {
  const server = fakeSharing([
    { pregnancyId: "preg-1", role: "partner", snapshot: snapshot(24), tasks: [] },
  ]);
  const context = await browser.newContext();
  await serve(context, server);
  const page = await context.newPage();

  await completeOnboarding(page, { role: "Papá", landsOnHome: false });
  await page.goto("/");
  await expect(page.getByText("Estás acompañando")).toBeVisible();

  // She revoked him. Nothing is cached on his phone, so there is nothing to go
  // stale — the next load simply has no membership to render.
  server.views = [];
  await page.reload();

  await expect(page.getByText("Estás acompañando")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Mandale ánimo" })).toHaveCount(0);
  // Not a dead end: he lands on the ordinary app he onboarded into.
  await expect(page.getByText("Tip de hoy")).toBeVisible();

  await context.close();
});

// ---------------------------------------------------------------------------
// K3 — sharing levels
// ---------------------------------------------------------------------------
//
// The server decides what a companion is given (`readSnapshotFor` gates on the
// role AND the stored flag; `lib/sharing/routeContract.test.ts` asserts that,
// and `lib/sharing/levels.test.ts` asserts the pure rule). What these drive is
// the other half: that the pareja's screen renders what it was handed, that it
// renders NOTHING when handed nothing, and that the owner's toggle publishes
// the levels she chose.

test("the pareja sees the values she opted into, and nothing about the ones she did not", async ({
  browser,
}) => {
  const server = fakeSharing([
    {
      pregnancyId: "preg-1",
      role: "partner",
      snapshot: snapshot(24),
      tasks: [],
      // Only peso is on: the kick fields come back null, exactly as
      // `applyLevels` produces them on the server.
      extras: {
        weightGrams: 68_400,
        weightAt: NOW - 86400000,
        kickCount: null,
        kickAt: null,
      },
    },
  ]);
  const context = await browser.newContext();
  await serve(context, server);
  const page = await context.newPage();

  await completeOnboarding(page, { role: "Papá", landsOnHome: false });
  await page.goto("/");

  const card = page.getByRole("region", { name: "Lo que ella comparte con vos" });
  await expect(card).toBeVisible();
  await expect(card).toContainText("68,4 kg");
  // Nothing about pataditas — not a value, and not a "no comparte" line either.
  await expect(card).not.toContainText("pataditas");
  await expect(card).not.toContainText("pataditas", { ignoreCase: true });

  await context.close();
});

test("with every level off there is no card at all, not an empty one", async ({
  browser,
}) => {
  const server = fakeSharing([
    {
      pregnancyId: "preg-1",
      role: "partner",
      snapshot: snapshot(24),
      tasks: [],
      extras: { weightGrams: null, weightAt: null, kickCount: null, kickAt: null },
    },
  ]);
  const context = await browser.newContext();
  await serve(context, server);
  const page = await context.newPage();

  await completeOnboarding(page, { role: "Papá", landsOnHome: false });
  await page.goto("/");

  await expect(page.getByRole("heading", { name: "Semana 24" })).toBeVisible();
  // Telling a partner what he is NOT being shown turns a private setting into
  // a conversation she did not ask to have.
  await expect(
    page.getByRole("region", { name: "Lo que ella comparte con vos" }),
  ).toHaveCount(0);

  await context.close();
});

test("familia is never handed the extras, whatever the owner turned on", async ({
  browser,
}) => {
  // The server sends no `extras` key to a family member at all — this asserts
  // the client half: nothing on their screen goes looking for one.
  const server = fakeSharing([
    { pregnancyId: "preg-1", role: "family", snapshot: snapshot(24) },
  ]);
  const context = await browser.newContext();
  await serve(context, server);
  const page = await context.newPage();

  await completeOnboarding(page, { role: "Familia o amistades", landsOnHome: false });
  await page.goto("/");

  await expect(page.getByRole("heading", { name: "Semana 24" })).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Lo que ella comparte con vos" }),
  ).toHaveCount(0);
  await expect(page.getByText("kg")).toHaveCount(0);

  await context.close();
});

test("the owner's toggles start off and publish what she chose", async ({
  browser,
}) => {
  const server = fakeSharing([
    { pregnancyId: "preg-1", role: "owner", snapshot: snapshot(24), tasks: [] },
  ]);
  const context = await browser.newContext();
  await serve(context, server);
  const page = await context.newPage();

  await completeOnboarding(page);
  await pretendSignedIn(context);
  await page.goto("/familia");

  const peso = page.getByRole("switch", { name: /Tu peso/ });
  const pataditas = page.getByRole("switch", { name: /Las pataditas/ });
  // F09: there is no photo switch — nobody but her can see her photos, so a
  // switch for it would be consent to nothing. The stored preference still
  // publishes as false.
  await expect(page.getByRole("switch", { name: /fotos/i })).toHaveCount(0);

  // Sharing her weight has to be something she did, not something she failed
  // to prevent.
  await expect(peso).toHaveAttribute("aria-checked", "false");
  await expect(pataditas).toHaveAttribute("aria-checked", "false");

  await peso.click();
  await expect(peso).toHaveAttribute("aria-checked", "true");
  await expect(pataditas).toHaveAttribute("aria-checked", "false");

  // 0.7 — CHANGED ON PURPOSE: the levels used to ride on every publish. Now
  // they change through their own action, from the revision the phone saw,
  // and the server answers with the new revision.
  const levelChanges = () => server.posts.filter((p) => p.action === "set-levels");
  await expect.poll(() => levelChanges().at(-1)).toEqual({
    action: "set-levels",
    revision: 0,
    levels: { peso: true, pataditas: false, fotos: false },
  });

  // Turning it back off is its own confirmed change too.
  await peso.click();
  await expect(peso).toHaveAttribute("aria-checked", "false");
  await expect.poll(() => levelChanges().at(-1)).toEqual({
    action: "set-levels",
    revision: 1,
    levels: { peso: false, pataditas: false, fotos: false },
  });
  expect(server.sharing).toEqual({ revision: 2, levels: { peso: false, pataditas: false, fotos: false } });

  // A publish never carries the levels.
  for (const post of server.posts.filter((p) => p.action === "publish")) {
    expect(post).not.toHaveProperty("sharing");
    expect(post).toHaveProperty("revision");
  }

  await context.close();
});

test("0.7: a level switched off on another phone stays off; this phone shows the server's levels", async ({ browser }) => {
  const server = fakeSharing([
    { pregnancyId: "preg-1", role: "owner", snapshot: snapshot(24), tasks: [] },
  ]);
  // On, at revision 3, from another phone; this phone's synced copy says on too.
  server.sharing = { revision: 3, levels: { peso: true, pataditas: false, fotos: false } };
  const context = await browser.newContext();
  await serve(context, server);
  const page = await context.newPage();

  await completeOnboarding(page);
  await page.goto("/herramientas/peso");
  await page.locator("#kg").fill("68,4");
  await page.getByRole("button", { name: "Guardar", exact: true }).click();
  await pretendSignedIn(context);
  await page.goto("/familia");
  const peso = page.getByRole("switch", { name: /Tu peso/ });
  await expect(peso).toHaveAttribute("aria-checked", "true");

  // The other phone switches it off (revision 4).
  server.sharing = { revision: 4, levels: { peso: false, pataditas: false, fotos: false } };
  await page.reload();
  await expect(peso).toHaveAttribute("aria-checked", "false");
  // 0.13: wait for the publish at the new revision. Waiting for "more than one
  // publish" was met by the publishes before the reload (a 409 retry can make
  // two), so the assertion below raced the reload's publish.
  await expect.poll(() => server.posts.filter((p) => p.action === "publish").at(-1)?.revision).toBe(4);
  const last = server.posts.filter((p) => p.action === "publish").at(-1)!;
  expect((last.extras as { weightGrams: number | null }).weightGrams).toBeNull();
  expect(server.sharing.levels.peso).toBe(false);

  await context.close();
});

test("a publish before K3 was ever touched shares nothing", async ({ browser }) => {
  const server = fakeSharing([
    { pregnancyId: "preg-1", role: "owner", snapshot: snapshot(24) },
  ]);
  const context = await browser.newContext();
  await serve(context, server);
  const page = await context.newPage();

  // She has weighed herself; she has never opened the sharing section.
  await completeOnboarding(page);
  await page.goto("/herramientas/peso");
  await page.locator("#kg").fill("68,4");
  await page.getByRole("button", { name: "Guardar", exact: true }).click();

  await pretendSignedIn(context);
  await page.goto("/familia");
  await expect
    .poll(() => server.posts.filter((p) => p.action === "publish").length)
    .toBeGreaterThan(0);

  for (const post of server.posts.filter((p) => p.action === "publish")) {
    // 0.7: no levels on a publish at all; the server's (all off) decide.
    expect(post).not.toHaveProperty("sharing");
    expect(post.extras).toEqual({
      weightGrams: null,
      weightAt: null,
      kickCount: null,
      kickAt: null,
    });
  }

  await context.close();
});

// F01 — the snapshot is built from THIS phone's data. Once another account
// signs in on the phone, opening /familia must not publish the previous
// person's week, due date and baby name into the new account's family.
test("F01: after an account switch, /familia publishes nothing", async ({ browser }) => {
  const server = fakeSharing([]);
  const context = await browser.newContext();
  await serve(context, server);
  const account = { current: "u1" };
  const page = await context.newPage();

  await completeOnboarding(page);
  await pretendSignedIn(context, account);
  await page.goto("/familia");
  // Linked to u1 on first contact (A6 "adopt"), so u1's own publish goes out.
  const publishes = () => server.posts.filter((p) => p.action === "publish").length;
  await expect.poll(publishes).toBeGreaterThan(0);
  // The first visit can publish more than once (a second publish can land
  // well after the first under load). Wait until the count has stopped
  // changing for 1.5 s before switching, so a late u1 publish is not counted
  // as one made after the switch.
  let last = -1;
  await expect
    .poll(
      () => {
        const now = publishes();
        const settled = now === last;
        last = now;
        return settled;
      },
      { intervals: [1500], timeout: 20_000 },
    )
    .toBe(true);

  account.current = "u2";
  const before = publishes();
  await page.goto("/familia");
  await page.waitForTimeout(1500);
  expect(server.posts.filter((p) => p.action === "publish").length).toBe(before);

  await context.close();
});
