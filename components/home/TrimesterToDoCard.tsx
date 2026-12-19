"use client";

import Link from "next/link";
import { useLiveQuery } from "dexie-react-hooks";

import { db } from "@/lib/db";
import { setChecklistDone } from "@/lib/checklistState";
import { openTrimesterToDo } from "@/lib/checklistTrimesters";
import { CHECKLIST_HOY_COPY as COPY } from "@/lib/i18n/es-PY/checklist";
import type { Trimester } from "@/lib/types";

// Wave 3 item 3.5 — one open to-do from her trimester's list, on Hoy. Which
// one is `openTrimesterToDo`'s rule; "Ya lo hice" ticks it in the same
// `checklistState` row the Checklist tab ticks, and the next one takes its
// place. Nothing renders until her ticks have been read (so a done task never
// flashes) or once every to-do of the trimester is done.

export function TrimesterToDoCard({ trimester, week }: { trimester: Trimester; week: number }) {
  const doneKeys = useLiveQuery(
    async () =>
      new Set(
        (await db().checklistState.toArray()).filter((row) => row.done).map((row) => row.key),
      ),
    [],
  );
  if (!doneKeys) return null;
  const item = openTrimesterToDo(trimester, week, doneKeys);
  if (!item) return null;

  return (
    // Compact on purpose: "Hoy corto" has a height budget at 360x740
    // (e2e/home-sections.spec.ts), so the tick sits beside the text, the same
    // square the Checklist tab uses, rather than a button row of its own.
    <section
      aria-labelledby="para-hacer"
      className="flex items-start gap-2 rounded-card border border-line bg-white p-3"
    >
      <button
        type="button"
        aria-label={COPY.done}
        onClick={() => void setChecklistDone(item.key, true)}
        className="flex h-11 w-11 shrink-0 items-center justify-center rounded-tile transition active:bg-black/5"
      >
        <span aria-hidden className="h-6 w-6 rounded-md border border-black/30 bg-white" />
      </button>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-3">
          <h3 id="para-hacer" className="text-xs font-extrabold uppercase tracking-[1.6px] text-petrol">
            {COPY.title}
          </h3>
          <Link
            href={item.href}
            className="inline-flex min-h-[24px] items-center text-xs text-muted underline underline-offset-2"
          >
            {COPY.fromWeek(item.week)}
          </Link>
          <Link
            href="/herramientas/checklist"
            className="ml-auto inline-flex min-h-[24px] items-center text-xs font-extrabold text-petrol underline underline-offset-2"
          >
            {COPY.seeAll}
          </Link>
        </div>
        <p className="text-sm font-semibold leading-snug text-ink">{item.text}</p>
      </div>
    </section>
  );
}
