"use client";

import Link from "next/link";
import { useState } from "react";

import { setChecklistDone } from "@/lib/checklistState";
import { trimesterToDos } from "@/lib/checklistTrimesters";
import {
  CHECKLIST_TRIMESTER_COPY as COPY,
  TRIMESTER_CHIPS,
  TRIMESTER_LABELS,
} from "@/lib/i18n/es-PY/checklist";
import type { Trimester } from "@/lib/types";

// The checklist's view by trimester: the week tips that are to-dos, grouped,
// each a link to the week it comes from (`lib/checklistTrimesters.ts`). It
// opens on her current trimester when the app knows it. Wave 3 item 3.5: each
// to-do can be ticked; the tick is a `checklistState` row like every other
// checklist's, read by the page and passed in as `done`.

const TRIMESTERS: Trimester[] = [1, 2, 3];

export function TrimesterToDos({
  current,
  done,
}: {
  current?: Trimester;
  done: ReadonlySet<string>;
}) {
  const [picked, setPicked] = useState<Trimester | null>(null);
  const trimester = picked ?? current ?? 1;
  const items = trimesterToDos(trimester);
  const completed = items.filter((item) => done.has(item.key)).length;

  return (
    <section
      aria-labelledby="checklist-trimestre"
      className="rounded-card bg-white p-4 shadow-soft"
    >
      <h2 id="checklist-trimestre" className="text-base font-extrabold text-ink">
        {COPY.title}
      </h2>
      <p className="mt-1 text-sm text-muted">{COPY.intro}</p>

      <div role="group" aria-label={COPY.filterLabel} className="mt-3 flex flex-wrap gap-2">
        {TRIMESTERS.map((t) => (
          <button
            key={t}
            type="button"
            aria-pressed={t === trimester}
            onClick={() => setPicked(t)}
            className={`min-h-[36px] flex-1 rounded-tile px-3 text-[13px] font-extrabold transition ${
              t === trimester ? "bg-pastel-lavanda text-ink" : "bg-pastel-arena/50 text-muted"
            }`}
          >
            {TRIMESTER_CHIPS[t]}
          </button>
        ))}
      </div>

      <div className="mt-4 flex items-baseline justify-between gap-2">
        <h3 className="text-xs font-extrabold uppercase tracking-[1.6px] text-petrol">
          {TRIMESTER_LABELS[trimester]}
        </h3>
        <span className="text-xs text-muted">{COPY.progressLabel(completed, items.length)}</span>
      </div>
      <ul className="mt-2 space-y-2">
        {items.map((item) => {
          const checked = done.has(item.key);
          return (
            <li key={item.week} className="flex items-stretch gap-2">
              <button
                type="button"
                aria-pressed={checked}
                aria-label={COPY.tickLabel(item.week)}
                onClick={() => void setChecklistDone(item.key, !checked)}
                className="flex min-h-[44px] w-11 shrink-0 items-center justify-center rounded-tile transition active:bg-black/5"
              >
                <span
                  className={`flex h-6 w-6 items-center justify-center rounded-md border transition ${
                    checked ? "border-petrol bg-petrol text-white" : "border-black/20 bg-white"
                  }`}
                >
                  {checked && (
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden>
                      <path d="m5 12 5 5 9-10" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  )}
                </span>
              </button>
              <Link
                href={item.href}
                className="block flex-1 rounded-tile border border-line bg-cream px-3 py-2.5 transition active:bg-black/5"
              >
                <span className="block text-xs font-extrabold uppercase tracking-[1px] text-petrol">
                  {COPY.week(item.week)}
                </span>
                <span className={`mt-0.5 block text-sm ${checked ? "text-muted line-through" : "text-ink"}`}>
                  {item.text}
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
