import "fake-indexeddb/auto";
import { afterEach, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { toggleFavorite } from "./favorite";

afterEach(async () => {
  await db().favoriteNames.clear();
  vi.unstubAllGlobals();
});

it("reactivates the same synced favourite after removal", async () => {
  vi.stubGlobal("window", globalThis);
  const names = db().favoriteNames;
  await toggleFavorite("Luna");
  const [original] = await names.toArray();
  if (original?.id === undefined) throw new Error("Missing favourite");
  await toggleFavorite("Luna");
  expect((await names.get(original.id))?.deletedAt).toBeTruthy();
  // Simulate a deletion already acknowledged by sync.
  await names.update(original.id, { dirty: 0, updatedAt: 1 });
  await toggleFavorite("Luna");
  const rows = await names.toArray();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ ...original, deletedAt: null, dirty: 1, updatedAt: expect.any(Number) });
  expect(rows[0]?.updatedAt).toBeGreaterThan(1);
});
