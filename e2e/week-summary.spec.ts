import { expect, test, type Page } from "@playwright/test";

import { completeOnboarding } from "./helpers/onboarding";

// Plan 2.5 — "Tu semana en resumen" inside the "Semana nueva" card: built
// from her own rows on this phone, absent when there is nothing to read back.

/** Rows written straight into the app's IndexedDB, dated `daysAgo` before now. */
async function seed(page: Page, rows: { store: string; daysAgo: number; value: Record<string, unknown> }[]) {
  await page.evaluate(async (rows) => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("mibebe");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    for (const row of rows) {
      const when = Date.now() - row.daysAgo * 86_400_000;
      const value: Record<string, unknown> = { ...row.value };
      for (const key of Object.keys(value)) if (value[key] === "WHEN") value[key] = when;
      if (row.store === "photoEntries") value.blob = new Blob(["x"], { type: "image/png" });
      await new Promise<void>((resolve, reject) => {
        const tx = database.transaction(row.store, "readwrite");
        tx.objectStore(row.store).add(value);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    }
    database.close();
  }, rows);
}

async function turnTheWeek(page: Page) {
  // 70 days since the FUM: 10+0, the first day of week 11 (see new-week.spec.ts).
  await completeOnboarding(page, { daysAgo: 70 });
}

async function showNewWeekCard(page: Page) {
  await page.evaluate(() => localStorage.setItem("mibebe.newWeek.seen", "10"));
  await page.reload();
  const card = page.getByRole("region", { name: "¡Hoy empezás la semana 11!" });
  await expect(card).toBeVisible();
  return card;
}

test("the new-week card reads back last week's kicks, mood days and photos", async ({ page }) => {
  await turnTheWeek(page);
  await seed(page, [
    { store: "kickSessions", daysAgo: 3, value: { startedAt: "WHEN", count: 12, completedAt: "WHEN" } },
    { store: "kickSessions", daysAgo: 5, value: { startedAt: "WHEN", count: 8, completedAt: "WHEN" } },
    { store: "journalEntries", daysAgo: 2, value: { week: 10, mood: "bien", symptoms: [], note: "", createdAt: "WHEN" } },
    { store: "journalEntries", daysAgo: 4, value: { week: 10, mood: "regular", symptoms: [], note: "", createdAt: "WHEN" } },
    { store: "photoEntries", daysAgo: 6, value: { week: 10, createdAt: "WHEN" } },
  ]);
  const card = await showNewWeekCard(page);

  const summary = card.getByRole("region", { name: "Tu semana en resumen" });
  await expect(summary).toBeVisible();
  await expect(summary).toContainText("En tu semana 10 anotaste:");
  await expect(summary).toContainText("20 pataditas contadas");
  await expect(summary).toContainText("Cómo te sentías, 2 días");
  await expect(summary).toContainText("1 foto guardada");
  await expect(summary).toContainText("Este resumen se arma en tu teléfono");

  // It leaves with the card.
  await card.getByRole("button", { name: "Cerrar" }).click();
  await expect(page.getByRole("region", { name: "Tu semana en resumen" })).toHaveCount(0);
});

test("with nothing recorded last week the summary does not appear, and says nothing about it", async ({ page }) => {
  await turnTheWeek(page);
  // Only today's records (week 11) and older ones (week 8): nothing from week 10.
  await seed(page, [
    { store: "kickSessions", daysAgo: 0, value: { startedAt: "WHEN", count: 9, completedAt: "WHEN" } },
    { store: "photoEntries", daysAgo: 20, value: { week: 8, createdAt: "WHEN" } },
  ]);
  const card = await showNewWeekCard(page);
  await expect(card).toContainText("Cumpliste 10 semanas");
  await expect(page.getByRole("region", { name: "Tu semana en resumen" })).toHaveCount(0);
  await expect(card).not.toContainText("anotaste");
});
