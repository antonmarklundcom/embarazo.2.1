import "fake-indexeddb/auto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { useLiveQuery } from "dexie-react-hooks";
import { MoodCheckIn } from "@/components/MoodCheckIn";
import { db, notDeleted } from "@/lib/db";
import { recordMoodToday } from "./mood.client";
import { moodStreak } from "./streak";

vi.mock("dexie-react-hooks", () => ({ useLiveQuery: vi.fn() }));

afterEach(async () => {
  await db().journalEntries.clear();
  vi.unstubAllGlobals();
});

it.each([false, true])("keeps diary and Hoy independent in either order (encrypted=%s)", async (noteEncrypted) => {
  vi.stubGlobal("window", globalThis);
  const table = db().journalEntries;
  const now = Date.now();
  const note = { week: 12, createdAt: now, note: "entry", noteEncrypted, symptoms: [] };
  for (const noteFirst of [false, true]) {
    await table.clear();
    if (noteFirst) await table.add({ ...note });
    expect(await recordMoodToday("bien", 12, now)).toEqual({ ok: true, replaced: false });
    if (!noteFirst) await table.add({ ...note });
    expect(await recordMoodToday("regular", 12, now)).toEqual({ ok: true, replaced: true });

    const rows = notDeleted(await table.orderBy("createdAt").toArray());
    const diary = rows.filter((e) => e.note && !e.symptoms.length && !e.mood);
    expect(diary).toMatchObject([note]);
    const moods = rows.filter((e) => e.mood);
    expect(moods).toMatchObject([{ mood: "regular" }]);
    expect(moodStreak(moods.map((e) => e.createdAt), now)).toEqual({ days: 1, loggedToday: true });
    vi.mocked(useLiveQuery).mockReturnValue(rows);
    const html = renderToStaticMarkup(createElement(MoodCheckIn, { role: "mama", week: 12 }));
    expect(html).toMatch(/aria-label="Regular" aria-pressed="true"/);
  }
});

it("reuses a symptom entry even when a diary note came first", async () => {
  vi.stubGlobal("window", globalThis);
  const table = db().journalEntries;
  const now = Date.now();
  const entry = { week: 12, createdAt: now, note: "entry" };
  await table.add({ ...entry, symptoms: [] });
  const id = await table.add({ ...entry, symptoms: ["headache"] });
  await recordMoodToday("bien", 12, now);
  expect(await table.get(id)).toMatchObject({ ...entry, symptoms: ["headache"], mood: "bien" });
  expect(await table.count()).toBe(2);
});
