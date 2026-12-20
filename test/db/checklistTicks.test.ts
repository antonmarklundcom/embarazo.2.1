import { describe, expect, it } from "vitest";

import { db } from "@/lib/db";
import { validRow } from "@/lib/backup/records";
import { setChecklistDone } from "@/lib/checklistState";
import { trimesterToDoKey } from "@/lib/checklistTrimesters";

// Wave 3 item 3.5 — a tick on a trimester to-do is an ordinary checklist row:
// `{ key, done }` in `checklistState`, one row per key, the same shape a
// backup restores and the sync already carries. No new field, no new store.

describe("ticking a trimester to-do", () => {
  it("stores one ordinary checklist row that survives reopening and a backup check", async () => {
    const key = trimesterToDoKey(32);
    await setChecklistDone(key, true);
    await setChecklistDone(key, true); // a double tap is still one row
    db().close();
    await db().open();

    const rows = await db().checklistState.where("key").equals(key).toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.done).toBe(true);
    expect(validRow("checklistState", rows[0])).toBe(true);
  });

  it("unticks back to not done without deleting her row or touching other lists", async () => {
    await db().checklistState.add({ key: "bolso-cedula", done: true });
    const key = trimesterToDoKey(11);
    await setChecklistDone(key, true);
    await setChecklistDone(key, false);

    expect((await db().checklistState.where("key").equals(key).first())?.done).toBe(false);
    expect((await db().checklistState.where("key").equals("bolso-cedula").first())?.done).toBe(true);
  });

  it("does not create a row for an untick of something never ticked", async () => {
    await setChecklistDone(trimesterToDoKey(20), false);
    expect(await db().checklistState.count()).toBe(0);
  });
});
