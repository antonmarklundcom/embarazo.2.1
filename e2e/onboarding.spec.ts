import { test, expect, type Page } from "@playwright/test";

import { localDateInput } from "./helpers/dates";
import { completeOnboarding } from "./helpers/onboarding";

// BUILD-PLAN K1 (docs/archive/FABLE-PLAN-2026-08.md §3) — account-first onboarding.
//
// The flow is mode → (role) → fecha → **tu situación** → departamento →
// **cuenta** → nombre del bebé → invitación — "Estoy embarazada" preselects
// mamá and steps over role (night run item 10) — with a second, shorter path for
// somebody arriving on an invitation: mode → role → cuenta → **código** (K9-F5). Each test gets a fresh browser context (isolated
// IndexedDB/localStorage), so no cleanup is needed between runs.
//
// CI has no AUTH_SECRET, no Google client and no database, so the account step
// renders its "por ahora, sin cuenta" face here. That is the *local-only* path
// (ARCHITECTURE.md §4.2) and it is half of what K1's "Done when" asks for; the
// other half — that the answers survive leaving the flow and coming back, which
// is what an OAuth redirect does to it — is exercised below without needing a
// real provider, because the mechanism is the saved draft either way.

const DRAFT_KEY = "mibebe:onboarding:v1";

async function readDraft(page: Page) {
  const raw = await page.evaluate(
    (key) => window.localStorage.getItem(key),
    DRAFT_KEY,
  );
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
}

test("embarazada mode via last menstrual period date", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Bienvenida a Mi Bebé" })).toBeVisible();

  await completeOnboarding(page, { babyName: "Silvia" });

  // The nickname collected on its own step reaches the profile the app reads.
  await page.goto("/ajustes");
  await expect(page.locator('input[placeholder="Ej: Silvia"]')).toHaveValue(
    "Silvia",
  );
});

test("embarazada mode via due date (ecografía method)", async ({ page }) => {
  await completeOnboarding(page, { method: "ecografia" });
});

test("embarazada mode via FIV embryo transfer date", async ({ page }) => {
  await completeOnboarding(page, { method: "fiv" });
});

/** Plan 2.1: past the first screen (the local preview's account step). */
async function toDateScreen(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Seguir sin cuenta", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Tu fecha" })).toBeVisible();
}

test("planeando is one entrance on the date screen, and asks only the role", async ({ page }) => {
  await toDateScreen(page);
  await page.getByRole("button", { name: "Estoy planeando / buscando" }).click();
  // "Volver" from the role returns to the date screen, where the entrances are.
  await page.getByRole("button", { name: "Volver" }).click();
  await expect(page.getByRole("heading", { name: "Tu fecha" })).toBeVisible();
  await page.getByRole("button", { name: "Estoy planeando / buscando" }).click();
  await page.getByRole("button", { name: "Mamá" }).click();

  // No date, no department: straight to the planning home.
  await expect(
    page.getByRole("heading", { name: "Estás planeando tu embarazo" }),
  ).toBeVisible();
  await expect(page.locator("#dep")).toHaveCount(0);
});

test("the date screen preselects mamá, and the role stays one tap away", async ({
  page,
}) => {
  // Night run item 10 — the main path does not ask who she is right after she
  // said she is pregnant; it shows the assumption and lets her change it.
  await toDateScreen(page);
  await expect(page.locator("#lmp")).toBeVisible();
  await expect(page.getByRole("button", { name: "Papá" })).toHaveCount(0);
  await expect(page.getByText("Usás la app como Mamá")).toBeVisible();
  expect(await readDraft(page)).toMatchObject({
    step: "lmp",
    mode: "embarazada",
    role: "mama",
    invited: false,
  });

  // "Cambiar" opens the same role question, which leads back to the date.
  await page.getByRole("button", { name: "Cambiar cómo te describís" }).click();
  await page.getByRole("button", { name: "Acompañante" }).click();
  await expect(page.locator("#lmp")).toBeVisible();
  await expect(page.getByText("Usás la app como Acompañante")).toBeVisible();
  expect(await readDraft(page)).toMatchObject({ step: "lmp", role: "acompanante" });

  // The other entrances are on the date screen itself now.
  await expect(page.getByRole("button", { name: "Estoy planeando / buscando" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Me invitaron / tengo un código" })).toBeVisible();
  // "Volver" from the date goes to the account screen, the first of the three.
  await page.getByRole("button", { name: "Volver" }).click();
  await expect(page.getByRole("button", { name: "Seguir sin cuenta", exact: true })).toBeVisible();
});

test("the first screen is the account, with no old 'no te pedimos cuenta' promise", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Seguir sin cuenta", exact: true })).toBeVisible();
  // K1 deletes it; the app now asks for an account as its main path, and a
  // screen that says otherwise while doing so is the contradiction the Fable
  // review found. (This preview's "Seguir sin cuenta" is the explicitly
  // configured local-only build, not a promise.)
  await expect(page.getByText(/No te pedimos cuenta/i)).toHaveCount(0);
  await expect(page.getByText(/Tu cuenta permite recuperar tus registros/)).toBeVisible();
  await expect(page.getByRole("progressbar")).toBeVisible();
  await expect(page.getByText("Paso 1 de 2")).toBeVisible();
});

/** A deployment with Google configured, as seen by the onboarding client. */
async function serveAuthStatus(page: Page, status: { signedIn: boolean; credentialsAvailable?: boolean }) {
  await page.route("**/api/v1/auth-status", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        providers: ["google"],
        signedIn: status.signedIn,
        credentialsAvailable: status.credentialsAvailable ?? false,
        accountRequired: false,
        accountId: status.signedIn ? "fixture-account" : null,
      }),
    }),
  );
}

test("the account step offers «o con tu correo» where email sign-in exists", async ({ page }) => {
  await serveAuthStatus(page, { signedIn: false, credentialsAvailable: true });
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Empezar con Google" })).toBeVisible();
  await expect(page.getByRole("link", { name: "o con tu correo" })).toHaveAttribute(
    "href",
    "/cuenta?ingreso=1&returnTo=%2F",
  );
});

test("no «o con tu correo» link where email sign-in is not configured", async ({ page }) => {
  await serveAuthStatus(page, { signedIn: false, credentialsAvailable: false });
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Empezar con Google" })).toBeVisible();
  await expect(page.getByRole("link", { name: "o con tu correo" })).toHaveCount(0);
});

test("coming back from Google signed in lands on the date, not on the account again", async ({ page }) => {
  // Before: the account screen, signed out, nothing typed yet.
  await serveAuthStatus(page, { signedIn: false });
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Empezar con Google" })).toBeVisible();
  // Nothing answered, so nothing to keep: no draft.
  expect(await readDraft(page)).toBeNull();

  // The round trip: Google sends the browser back to "/" with a session.
  await page.unroute("**/api/v1/auth-status");
  await serveAuthStatus(page, { signedIn: true });
  await page.goto("/guias");
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Tu fecha" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Empezar con Google" })).toHaveCount(0);
  // Her only screen, so no "Paso 1 de 1".
  await expect(page.getByRole("progressbar")).toHaveCount(0);
});

test("signed in, a date typed, then a reload where the session cannot be read: still her date", async ({ page }) => {
  // Review finding: the draft used to keep the stored "cuenta" she had been
  // stepped over, so a reload that could not confirm the session (offline,
  // an unreadable status) opened an account screen instead of her date.
  await serveAuthStatus(page, { signedIn: true });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Tu fecha" })).toBeVisible();
  const lmp = localDateInput(-70);
  await page.locator("#lmp").fill(lmp);
  expect(await readDraft(page)).toMatchObject({ step: "lmp", lmp });

  await page.unroute("**/api/v1/auth-status");
  await serveAuthStatus(page, { signedIn: false });
  await page.reload();
  await expect(page.getByRole("heading", { name: "Tu fecha" })).toBeVisible();
  await expect(page.locator("#lmp")).toHaveValue(lmp);
});

test("an invitation survives the Google round trip and lands on the code with it filled in", async ({ page }) => {
  await serveAuthStatus(page, { signedIn: false });
  await page.goto("/?codigo=abc123");
  await expect(page.getByRole("heading", { name: "Entrá para usar tu código" })).toBeVisible();
  expect(await readDraft(page)).toMatchObject({ invited: true, step: "cuenta" });

  await page.unroute("**/api/v1/auth-status");
  await serveAuthStatus(page, { signedIn: true });
  await page.goto("/guias");
  await page.goto("/?codigo=abc123");
  await expect(page.getByRole("heading", { name: "Listo, ya entraste" })).toBeVisible();
  await page.getByRole("button", { name: "Continuar" }).click();
  await page.getByRole("button", { name: "Papá" }).click();
  await expect(page.locator("#invite-code")).toHaveValue("ABC123");
  await expect(page.locator("#lmp")).toHaveCount(0);
});

test("a refresh mid-flow keeps what she entered and where she was", async ({ page }) => {
  await toDateScreen(page);
  await page.getByRole("button", { name: "Cambiar cómo te describís" }).click();
  await page.getByRole("button", { name: "Acompañante" }).click();
  await page.getByRole("button", { name: "Fecha probable de parto" }).click();
  const due = localDateInput(150);
  await page.locator("#due").fill(due);

  await page.reload();
  // Same screen, same answers: not back at the account screen.
  await expect(page.getByRole("heading", { name: "Tu fecha" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Fecha probable de parto" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#due")).toHaveValue(due);
  await expect(page.getByText("Usás la app como Acompañante")).toBeVisible();

  // "No sé" mid-flow, then a refresh: the other method is still chosen.
  await page.getByRole("button", { name: "No sé" }).click();
  await page.locator("#method").selectOption("fiv");
  await page.locator("#fivDate").fill(localDateInput(-30));
  await page.reload();
  await expect(page.locator("#method")).toHaveValue("fiv");
  await expect(page.locator("#fivDate")).toHaveValue(localDateInput(-30));

  await page.getByRole("button", { name: "Empezar", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Tu fecha" })).toHaveCount(0);
  // Finishing forgets the draft; the next open is the app, not the flow.
  expect(await readDraft(page)).toBeNull();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Tu fecha" })).toHaveCount(0);
});

test("a draft from before plan 2.1 (stopped on the old nickname step) resumes on the date and keeps the nickname", async ({ page }) => {
  await page.goto("/guias");
  await page.evaluate((key) => {
    const now = Date.now();
    const lmp = new Date(now - 70 * 86_400_000);
    const pad = (n: number) => String(n).padStart(2, "0");
    window.localStorage.setItem(key, JSON.stringify({
      version: 1, step: "bebe", mode: "embarazada", role: "mama", method: "lmp",
      lmp: `${lmp.getFullYear()}-${pad(lmp.getMonth() + 1)}-${pad(lmp.getDate())}`,
      dueDateInput: "", fivTransferDate: "", fivEmbryoDay: 5, conceptionDateInput: "",
      department: "capital", city: "", babyName: "Silvia", invited: false,
      firstPregnancy: "", careSetting: "", workSituation: "", profileSaved: false, updatedAt: now,
    }));
  }, DRAFT_KEY);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Tu fecha" })).toBeVisible();
  await page.getByRole("button", { name: "Empezar", exact: true }).click();
  await expect(page.getByText("Tip de hoy")).toBeVisible();
  await page.goto("/ajustes");
  await expect(page.locator('input[placeholder="Ej: Silvia"]')).toHaveValue("Silvia");
});

test("abandoning at the account step still leaves a working app underneath", async ({
  page,
}) => {
  await completeOnboarding(page);
  // Sanity: the finished flow leaves the real app, reachable and offline-ready,
  // with no account anywhere in it.
  await page.goto("/herramientas");
  await expect(page.getByRole("heading", { name: "Herramientas" })).toBeVisible();

  const cookies = await page.context().cookies();
  expect(
    cookies.filter((c) => c.name.includes("authjs") || c.name.includes("next-auth")),
  ).toEqual([]);
});

// K1's /api/v1/auth-status is what tells the client-side onboarding whether an
// account is possible here. Its handler imports next-auth, which does not load
// under vitest, so its boundary behaviour is asserted against a real build.
test("/api/v1/auth-status answers honestly and takes no parameters", async ({
  request,
}) => {
  const res = await request.get("/api/v1/auth-status");
  expect(res.status()).toBe(200);
  // `credentialsAvailable` arrived with PR-20 (email + password sign-in) and
  // this assertion was never told. It is false here for the same reason
  // `providers` is empty: CI configures no AUTH_SECRET and no database, which
  // is local-only mode. Asserted exactly rather than loosely — the point of
  // this test is that the route answers with this shape and nothing more.
  expect(await res.json()).toEqual({
    providers: [],
    signedIn: false,
    credentialsAvailable: false,
    accountRequired: false,
    accountId: null,
  });
  expect(res.headers()["cache-control"]).toBe("no-store");

  for (const param of ["week=24", "department=capital", "email=a@b.c"]) {
    const rejected = await request.get(`/api/v1/auth-status?${param}`);
    expect(rejected.status(), `${param} must be rejected`).toBe(400);
  }
});

// ---------------------------------------------------------------------------
// K9-F5 — onboarding depth, and the invited path
// ---------------------------------------------------------------------------

/**
 * Take "Seguir sin cuenta", whichever face the account step is wearing.
 *
 * With providers configured the invited flow labels it "Seguir sin cuenta (tu
 * código queda para después)" — honest about what skipping costs somebody
 * holding a code. CI has no auth at all, so the step renders its
 * "por ahora, sin cuenta" face with the plain label instead. Both are the same
 * escape hatch and neither is a dead end, which is the property these tests
 * are actually about.
 */
async function skipAccountStep(page: Page) {
  await page.getByRole("button", { name: /^Seguir sin cuenta/ }).click();
}

test("a companion is never asked about a body he does not have", async ({ page }) => {
  // The bug: a papá tapping his pareja's WhatsApp link was asked for the first
  // day of his last menstruation, and then for a department, before the app
  // would show him anything.
  await toDateScreen(page);
  await page.getByRole("button", { name: "Me invitaron / tengo un código" }).click();
  await page.getByRole("button", { name: "Papá" }).click();

  // Straight to the code. No date, no department.
  await expect(page.getByRole("heading", { name: "Poné tu código" })).toBeVisible();
  await expect(page.locator("#lmp")).toHaveCount(0);
  await expect(page.locator("#dep")).toHaveCount(0);

  const draft = await readDraft(page);
  expect(draft).toMatchObject({ invited: true, role: "papa", step: "codigo" });
  // The device row is written on leaving `role` for this path, because there
  // is no date screen to write it on.
  expect(draft).toMatchObject({ profileSaved: true });
});

test("the código step comes after the account step, and never traps anybody", async ({
  page,
}) => {
  await toDateScreen(page);
  await page.getByRole("button", { name: "Me invitaron / tengo un código" }).click();
  await page.getByRole("button", { name: "Papá" }).click();

  await expect(page.getByRole("heading", { name: "Poné tu código" })).toBeVisible();
  // CI has no auth, so there is no session to redeem against — and the step
  // says so rather than offering a button that can only fail.
  await expect(page.getByRole("button", { name: "Usar el código" })).toBeDisabled();

  // A code that cannot work must not be the wall between somebody and the app
  // they just installed.
  await page.getByRole("button", { name: "Seguir sin código" }).click();
  await expect(page.getByRole("heading", { name: "Bienvenida a Mi Bebé" })).toHaveCount(0);
  expect(await readDraft(page)).toBeNull();
});

test("an invitation link starts the invited flow with the code already in it", async ({
  page,
}) => {
  await page.goto("/?codigo=abc123");
  // Tapping the link answered "¿cómo querés usar Mi Bebé?": the account
  // screen explains the code, then the role, then the code itself.
  await skipAccountStep(page);
  await expect(page.getByRole("button", { name: "Papá" })).toBeVisible();
  await page.getByRole("button", { name: "Papá" }).click();

  // Prefilled and upper-cased — but NOT redeemed. A single-use capability that
  // spends itself on page load can be burned by a link preview or a mis-tap.
  await expect(page.locator("#invite-code")).toHaveValue("ABC123");
});

test("a profile with no pregnancy gets a screen, not a crash", async ({ page }) => {
  // The state the invited path creates on purpose: a real profile, no
  // pregnancy row, and no shared view to build a week from.
  await toDateScreen(page);
  await page.getByRole("button", { name: "Me invitaron / tengo un código" }).click();
  await page.getByRole("button", { name: "Papá" }).click();
  await page.getByRole("button", { name: "Seguir sin código" }).click();

  await expect(
    page.getByRole("heading", { name: "Todavía no te conectamos" }),
  ).toBeVisible();
  // Everything that does not need a week still works, and it says so.
  // Scoped to the page: the bottom nav has a "Guías" link on every screen, and
  // the point here is that *this* screen offers somewhere to go.
  await expect(
    page.getByRole("main").getByRole("link", { name: "Guías" }),
  ).toBeVisible();
});

test("the situación answers are optional, stored, and changeable", async ({ page }) => {
  // Plan 2.1: a card on Hoy now, not an onboarding step.
  await completeOnboarding(page);
  const card = page.getByRole("region", { name: "Para completar cuando quieras" });
  await expect(card.getByRole("heading", { name: "Contanos un poco más" })).toBeVisible();
  await card.getByRole("button", { name: "Responder" }).click();
  await page.getByRole("button", { name: "Sí, es el primero" }).click();
  await page.getByRole("button", { name: "Trabajo sin IPS" }).click();
  await page.getByRole("button", { name: "Continuar" }).click();
  // Answered: the next card takes its place.
  await expect(card.getByRole("heading", { name: "¿En qué departamento vivís?" })).toBeVisible();

  // /derechos asked this question on every visit and forgot it on every exit.
  // Now it opens on her answer — still selected and still changeable.
  await page.goto("/derechos");
  await expect(
    page.getByRole("button", { name: /Trabajo sin IPS/ }),
  ).toHaveAttribute("aria-pressed", "true");

  // And Ajustes can change it, because "trabajo sin IPS" today is "trabajo y
  // aporto" next month.
  await page.goto("/ajustes");
  const ipsPill = page.getByRole("button", {
    name: "Trabajo y aporto a IPS",
    exact: true,
  });
  await ipsPill.click();
  // Wait for the write, don't race it. The pill's `aria-pressed` is bound to
  // the live profile row, so it flips only once Dexie has actually stored the
  // answer — navigating on the click alone passes on a fast machine and fails
  // on a loaded CI runner, which is exactly what it did.
  await expect(ipsPill).toHaveAttribute("aria-pressed", "true");
  await page.goto("/derechos");
  await expect(
    page.getByRole("button", { name: /Trabajo y aporto a IPS/ }),
  ).toHaveAttribute("aria-pressed", "true");
});

test("skipping every situación question leaves the app exactly as it was", async ({
  page,
}) => {
  await completeOnboarding(page);

  // Nothing answered means /derechos still asks, rather than guessing at a
  // subsidio she may have no claim to.
  await page.goto("/derechos");
  for (const label of ["Trabajo y aporto a IPS", "Trabajo sin IPS", "No trabajo"]) {
    await expect(page.getByRole("button", { name: new RegExp(label) })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  }

  // And the checklist keeps its hedge, because we do not know.
  await page.goto("/herramientas/checklist");
  await expect(page.getByText("Carné de IPS o seguro (si tenés)")).toBeVisible();
});
