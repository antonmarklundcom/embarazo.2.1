import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import { serveIdentity } from "./helpers/identity";
import { completeOnboarding } from "./helpers/onboarding";

// Plan 2.9 — before inviting, she sees what each person will see, built from
// the snapshot the phone sends, and can leave out the nickname and the control.
// The server is a stateful fake of the route's contract; the server's own rules
// are asserted in lib/server/sharing.test.ts and app/api/v1/sharing/fields.test.ts.

const CONTROL = Date.now() + 5 * 86_400_000;

function fake() {
  return {
    posts: [] as Record<string, unknown>[],
    fields: { babyName: true, nextAppointmentAt: true, birth: false } as Record<string, boolean>,
    online: true,
  };
}

async function serve(context: BrowserContext, server: ReturnType<typeof fake>) {
  await context.route("**/api/v1/sharing**", async (route) => {
    if (!server.online) return route.abort();
    const reply = (body: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    const sharing = { revision: 0, levels: { peso: false, pataditas: false, fotos: false } };
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      server.posts.push(body);
      if (body.action === "set-field") server.fields[body.field as string] = body.shared as boolean;
      if (body.action === "invite") return reply({ code: "ABCD234XYZ", expiresAt: new Date().toISOString() });
      return reply({ ok: true, sharing, fields: server.fields, pregnancyId: "preg-1" });
    }
    return reply({ views: [{ pregnancyId: "preg-1", role: "owner", snapshot: null, members: [], sharing, fields: server.fields }] });
  });
}

async function setControl(page: Page) {
  await page.evaluate(async (at) => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("mibebe");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = database.transaction("profile", "readwrite");
      const store = tx.objectStore("profile");
      const all = store.getAll();
      all.onsuccess = () => store.put({ ...all.result[0], nextAppointment: at });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    database.close();
  }, CONTROL);
}

const publishes = (server: ReturnType<typeof fake>) => server.posts.filter((p) => p.action === "publish");

test("the preview shows what each person sees, and leaving the nickname out removes it for both", async ({ page, context }) => {
  const server = fake();
  await serve(context, server);
  await completeOnboarding(page, { daysAgo: 140, babyName: "Silvia" });
  await setControl(page);
  await serveIdentity(context);
  await page.goto("/familia");

  const preview = page.getByRole("region", { name: "Lo que van a ver" });
  const partner = preview.getByRole("region", { name: "Tu pareja" });
  const family = preview.getByRole("region", { name: "Tu familia o una amiga" });
  for (const who of [partner, family]) {
    await expect(who).toContainText("Semana21");
    await expect(who).toContainText("Silvia");
    await expect(who).not.toContainText("Sin cargar");
  }
  // Weight and kicks are named for the pareja only, and are off.
  await expect(partner).toContainText("Tu último pesoNo lo ven");
  await expect(family).not.toContainText("peso");
  // The preview and the last publish agree.
  expect(publishes(server).at(-1)).toMatchObject({ week: 21, babyName: "Silvia", nextAppointmentAt: CONTROL });

  const nickname = preview.getByRole("switch", { name: /Apodo del bebé/ });
  await expect(nickname).toHaveAttribute("aria-checked", "true");
  await nickname.click();
  await expect(nickname).toHaveAttribute("aria-checked", "false");
  await expect(preview.getByText("Listo. Dejan de verlo cuando se actualice su pantalla.")).toBeVisible();
  for (const who of [partner, family]) await expect(who).not.toContainText("Silvia");
  expect(server.posts.find((p) => p.action === "set-field")).toEqual({ action: "set-field", field: "babyName", shared: false });

  // The next open publishes without it, and still shows it as left out.
  const before = publishes(server).length;
  await page.reload();
  await expect.poll(() => publishes(server).length).toBeGreaterThan(before);
  expect(publishes(server).at(-1)).toMatchObject({ babyName: null, nextAppointmentAt: CONTROL });
  await expect(preview.getByRole("switch", { name: /Apodo del bebé/ })).toHaveAttribute("aria-checked", "false");
});

test("without a connection the switch does not pretend: nothing changed", async ({ page, context }) => {
  const server = fake();
  await serve(context, server);
  await completeOnboarding(page, { daysAgo: 140, babyName: "Silvia" });
  await serveIdentity(context);
  await page.goto("/familia");
  const control = page.getByRole("switch", { name: /Próximo control/ });
  await expect(control).toHaveAttribute("aria-checked", "true");
  server.online = false;
  await control.click();
  await expect(page.getByText(/No cambiamos nada: para esto necesitás internet/)).toBeVisible();
  await expect(control).toHaveAttribute("aria-checked", "true");
  expect(server.fields.nextAppointmentAt).toBe(true);
});

test("a server that never mentions the choices: no preview is invented and neither field is sent", async ({ page, context }) => {
  const server = fake();
  server.fields = undefined as never;
  await serve(context, server);
  await completeOnboarding(page, { daysAgo: 140, babyName: "Silvia" });
  await serveIdentity(context);
  await page.goto("/familia");
  await expect(page.getByText(/Todavía no pudimos comprobar qué se comparte/)).toBeVisible();
  for (const post of publishes(server)) expect(post).toMatchObject({ babyName: null, nextAppointmentAt: null });
});
