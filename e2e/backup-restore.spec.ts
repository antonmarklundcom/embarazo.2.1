import { test, expect, type Browser, type Page } from "@playwright/test";

import { completeOnboarding } from "./helpers/onboarding";
import path from "node:path";
import os from "node:os";
import { readFileSync, unlinkSync } from "node:fs";


// A 1x1 PNG: enough to become a real Blob, a real data URL in the file and a
// real thumbnail after restore.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

async function addPhoto(page: Page, route: string, name: string) {
  await page.goto(route);
  await page.setInputFiles('input[type="file"]', { name, mimeType: "image/png", buffer: PNG });
  await expect(page.locator("img").first()).toBeVisible();
}

async function exportBackupFile(page: Page): Promise<string> {
  await page.goto("/ajustes");
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Descargar mis datos" }).click(),
  ]);
  await expect(page.getByText("Copia descargada")).toBeVisible();
  const savedPath = path.join(os.tmpdir(), `e2e-backup-${Date.now()}-${Math.random()}.json`);
  await download.saveAs(savedPath);
  return savedPath;
}

// Read IndexedDB independently of the backup serializer. Compare the actual
// local ids, cross-device uids, values and photo bytes on the two devices.
async function records(page: Page) {
  return page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("mibebe");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const stores = Array.from(database.objectStoreNames).filter((name) => name !== "syncState");
      const tx = database.transaction(stores, "readonly");
      const entries = await Promise.all(stores.map(async (name) => {
        const rows = await new Promise<Record<string, unknown>[]>((resolve, reject) => {
          const request = tx.objectStore(name).getAll();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        for (const row of rows) {
          if (row.blob instanceof Blob) {
            row.blob = { type: row.blob.type, bytes: Array.from(new Uint8Array(await row.blob.arrayBuffer())) };
          }
        }
        return [name, rows] as const;
      }));
      return Object.fromEntries(entries);
    } finally {
      database.close();
    }
  });
}

const picker = 'input[type="file"][accept="application/json"]';

async function restoreOnNewPhone(browser: Browser, source: Page, savedPath: string, photos = false) {
  const context = await browser.newContext({ baseURL: new URL(source.url()).origin });
  try {
    const expected = await records(source);
    expect(expected.profile).toHaveLength(1);
    expect(expected.pregnancy).toHaveLength(1);
    const target = await context.newPage();
    const violations: string[] = [];
    target.on("console", (message) => {
      if (/Content Security Policy|Refused to connect/i.test(message.text())) {
        violations.push(message.type());
      }
    });
    await target.goto("/ajustes");
    await expect(target.locator(picker)).toBeAttached();
    expect(Object.values(await records(target)).flat()).toHaveLength(0);
    await target.setInputFiles(picker, savedPath);
    const review = target.getByRole("alertdialog", { name: "Confirmar restauración" });
    const cancel = review.getByRole("button", { name: "Cancelar", exact: true });
    await expect(cancel).toBeFocused();
    await expect(review.getByText("Los datos van a quedar sin una cuenta vinculada.", { exact: false })).toBeVisible();
    await expect(review.getByText("Registros de sueño")).toHaveCount(0);
    await expect(review.getByRole("row").filter({ hasText: "Perfiles" }).getByRole("cell"))
      .toHaveText(["1", "0"]);
    if (!photos) {
      await target.keyboard.press("Escape");
      await expect(review).toHaveCount(0);
      expect(Object.values(await records(target)).flat()).toHaveLength(0);
      await target.setInputFiles(picker, savedPath);
      await expect(cancel).toBeFocused();
      await cancel.click();
      await expect(review).toHaveCount(0);
      expect(Object.values(await records(target)).flat()).toHaveLength(0);
      await target.setInputFiles(picker, savedPath);
    }
    await target.getByRole("button", { name: "Sí, restaurar", exact: true }).click();
    await target.waitForURL("**/");
    await expect(target.getByText("Tip de hoy")).toBeVisible();
    expect(await records(target)).toEqual(expected);
    if (photos) {
      await target.goto("/herramientas/fotos");
      await expect(target.locator("img").first()).toBeVisible();
      await target.goto("/herramientas/carne");
      await expect(target.locator("img").first()).toBeVisible();
    }
    expect(violations).toEqual([]);
  } finally {
    await context.close();
    unlinkSync(savedPath);
  }
}

test("export a backup and restore it on a clean phone", async ({ page, browser }) => {
  await completeOnboarding(page, { babyName: "Prueba" });
  await restoreOnNewPhone(browser, page, await exportBackupFile(page));
});

// N1 — every backup holding a photo failed to restore from 2026-09-12 (V1
// enforced `connect-src`, which refuses `fetch("data:…")`) and blamed the
// user's file. The restore now decodes photos locally, under the same policy.
test("a backup with a diary photo and a carné photo restores under the enforced CSP", async ({ page, browser }) => {
  await completeOnboarding(page);
  await addPhoto(page, "/herramientas/fotos", "panza.png");
  await addPhoto(page, "/herramientas/carne", "carne.png");
  const savedPath = await exportBackupFile(page);
  const file = JSON.parse(readFileSync(savedPath, "utf8"));
  expect(file.tables.photoEntries).toHaveLength(1);
  expect(file.tables.carnePhotos).toHaveLength(1);
  expect(String(file.tables.photoEntries[0].blob)).toMatch(/^data:image\/(png|jpeg);base64,/);

  await restoreOnNewPhone(browser, page, savedPath, true);
});

test("a file whose photo is a URL is refused and nothing on the phone changes", async ({ page }) => {
  await completeOnboarding(page);
  const savedPath = await exportBackupFile(page);
  const bad = JSON.parse(readFileSync(savedPath, "utf8"));
  unlinkSync(savedPath);
  bad.tables.photoEntries = [{ id: 1, week: 3, createdAt: 1, blob: "https://example.test/x.jpg" }];
  const before = await records(page);
  await page.setInputFiles(picker, {
    name: "bad.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(bad)),
  });
  await expect(page.getByText("Una de las fotos del archivo está dañada")).toBeVisible();
  await expect(page.getByRole("button", { name: "Sí, restaurar" })).toHaveCount(0);
  expect(await records(page)).toEqual(before);
});
