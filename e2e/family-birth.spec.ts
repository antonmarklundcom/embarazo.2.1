import { expect, test, type BrowserContext } from "@playwright/test";

import { localDateInput } from "./helpers/dates";
import { serveIdentity } from "./helpers/identity";
import { completeOnboarding } from "./helpers/onboarding";
import help from "../lib/seed/py/afterBirthHelp.json";

// Plan 2.2 — the family learns the baby was born, with her yes and not before.
// The fake keeps the route's contract; the server's own rules are asserted in
// lib/server/sharing.test.ts and app/api/v1/sharing/fields.test.ts.

function fake(role: "owner" | "partner" | "family", snapshot: Record<string, unknown> | null = null) {
  return {
    role,
    snapshot,
    posts: [] as Record<string, unknown>[],
    fields: { babyName: true, nextAppointmentAt: true, birth: false } as Record<string, boolean>,
    tasks: [] as Record<string, unknown>[],
  };
}

async function serve(context: BrowserContext, server: ReturnType<typeof fake>) {
  await context.route("**/api/v1/sharing**", async (route) => {
    const reply = (body: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    const sharing = { revision: 0, levels: { peso: false, pataditas: false, fotos: false } };
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      server.posts.push(body);
      if (body.action === "set-field") server.fields[body.field as string] = body.shared as boolean;
      return reply({ ok: true, sharing, fields: server.fields, pregnancyId: "preg-1" });
    }
    const owner = server.role === "owner";
    return reply({ views: [{
      pregnancyId: "preg-1", role: server.role, snapshot: server.snapshot, accompanyingAt: null,
      ...(owner ? { sharing, fields: server.fields, members: [{ userId: "x", role: "family", createdAt: new Date().toISOString(), accompanyingAt: null }] } : {}),
      ...(server.role === "partner" ? { tasks: server.tasks, extras: { weightGrams: null, weightAt: null, kickCount: null, kickAt: null } } : {}),
    }] });
  });
}

const born = (weeks: number) => ({
  week: null, dueDate: null, nextAppointmentAt: null, babyName: "Silvia", born: true, babyAgeWeeks: weeks, updatedAt: Date.now(),
});
const publishes = (server: ReturnType<typeof fake>) => server.posts.filter((p) => p.action === "publish");

for (const [role, label, region] of [
  ["partner", "Papá", "Cómo ayudar esta semana"],
  ["family", "Familia o amistades", "Cómo puede ayudar la familia"],
] as const) {
  test(`after the birth the ${role} sees the news, the age and how to help, and no pregnancy`, async ({ page, context }) => {
    const server = fake(role, born(5));
    await serve(context, server);
    await completeOnboarding(page, { role: label, landsOnHome: false });
    await page.goto("/");

    await expect(page.getByRole("heading", { name: "¡Nació Silvia!" })).toBeVisible();
    await expect(page.getByText("Tiene 5 semanas")).toBeVisible();
    const band = help.items.find((item) => item.fromWeek <= 5 && item.toWeek >= 5)!;
    await expect(page.getByRole("region", { name: region })).toContainText(role === "partner" ? band.pareja : band.familia);
    await expect(page.getByRole("region", { name: "Mandale ánimo" })).toBeVisible();
    await expect(page.getByRole("link", { name: /Ver los trámites/ })).toBeVisible();
    for (const gone of ["Fecha probable de parto", "Próximo control", "Todavía sin datos", "Tu lista"]) {
      await expect(page.getByText(gone)).toHaveCount(0);
    }

    await serveIdentity(context);
    await page.goto("/familia");
    // Her card only: the page also previews what this person's OWN invitations
    // would share, further down.
    const hers = page.locator("section").filter({ hasText: "Estás acompañando" });
    await expect(hers.getByRole("heading", { name: "¡Nació Silvia!" })).toBeVisible();
    await expect(hers).toContainText("Tiene 5 semanas");
    await expect(hers).not.toContainText("Fecha probable de parto");
  });
}

test("recording the birth tells nobody; her yes sends an age in weeks and no date; she can take it back", async ({ page, context }) => {
  const server = fake("owner");
  await serve(context, server);
  await completeOnboarding(page, { daysAgo: 275, babyName: "Silvia" });
  await serveIdentity(context);
  await page.goto("/");
  const card = page.getByRole("region", { name: "¿Ya nació tu bebé?" });
  await card.getByRole("button", { name: "Sí, ya nació" }).click();
  await card.getByLabel("¿Qué día nació?").fill(localDateInput(-8));
  await card.getByRole("button", { name: "Guardar la fecha" }).click();

  const ask = page.getByRole("region", { name: "¿Le contamos a tu familia que ya nació?" });
  await expect(ask).toBeVisible();
  // Familia publishes on open; not this time.
  await page.goto("/familia");
  await expect(page.getByText(/Por ahora no les mandamos nada nuevo/)).toBeVisible();
  expect(publishes(server)).toEqual([]);

  await page.goto("/");
  await ask.getByRole("button", { name: "Sí, contarles" }).click();
  await expect(ask).toHaveCount(0);
  await expect.poll(() => publishes(server).length).toBeGreaterThan(0);
  for (const post of publishes(server)) {
    expect(post).toMatchObject({ phase: "born", babyAgeWeeks: 1, babyName: "Silvia", week: null, dueDate: null, nextAppointmentAt: null });
  }

  const opened = publishes(server).length;
  await page.goto("/familia");
  // Opening Familia publishes too, after a sync. Let it land before counting.
  await expect.poll(() => publishes(server).length).toBeGreaterThan(opened);
  const preview = page.getByRole("region", { name: "Lo que van a ver" });
  await expect(preview.getByRole("region", { name: "Tu familia o una amiga" })).toContainText("Edad del bebé1 semana");
  await expect(preview).not.toContainText("Fecha probable de parto");
  const before = publishes(server).length;
  await preview.getByRole("switch", { name: /Que tu bebé ya nació/ }).click();
  await expect(preview.getByText(/Por ahora no les mandamos nada nuevo/)).toBeVisible();
  expect(server.fields.birth).toBe(false);
  await page.reload();
  await expect(preview.getByText(/Por ahora no les mandamos nada nuevo/)).toBeVisible();
  expect(publishes(server)).toHaveLength(before);
});
