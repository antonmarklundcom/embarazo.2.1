"use client";

import { useLiveQuery } from "dexie-react-hooks";
import { db } from "@/lib/db";
import { CHECKLISTS } from "@/lib/checklists";
import { personaliseChecklists } from "@/lib/onboarding/personalisation";
import { useProfile } from "@/lib/useProfile";
import { TrimesterToDos } from "@/components/checklist/TrimesterToDos";

export default function ChecklistPage() {
  const profile = useProfile();
  const state = useLiveQuery(() => db().checklistState.toArray(), []);
  const done = new Set((state ?? []).filter((s) => s.done).map((s) => s.key));
  // K9-F5. Wording only: two rows in the catalogue hedge ("Carné de IPS o
  // seguro (si tenés)") because it could not know, and for a woman who told us
  // she is seen at IPS the hedge is noise on a list she reads while packing a
  // bag at 3am. No item is ever added or removed — the keys are shared state
  // that a pareja can be assigned by key (`lib/sharing/fields.ts`).
  const groups = personaliseChecklists(CHECKLISTS, profile);

  async function toggle(key: string) {
    const existing = await db().checklistState.where("key").equals(key).first();
    if (existing?.id) {
      await db().checklistState.update(existing.id, { done: !existing.done });
    } else {
      await db().checklistState.add({ key, done: true });
    }
  }

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-black tracking-tight text-ink">Checklists</h1>
        <p className="text-sm text-muted">
          Lo que tildes se guarda en tu teléfono y, si tenés cuenta, también en
          tu copia.
        </p>
      </header>

      {groups.map((group) => {
        const total = group.items.length;
        const completed = group.items.filter((i) => done.has(i.key)).length;
        return (
          <section key={group.id} className="rounded-card bg-white p-4 shadow-soft">
            <div className="mb-3 flex items-baseline justify-between">
              <h2 className="text-base font-extrabold text-ink">{group.title}</h2>
              <span className="text-xs text-muted">
                {completed}/{total}
              </span>
            </div>
            <ul className="space-y-1">
              {group.items.map((item) => {
                const checked = done.has(item.key);
                return (
                  <li key={item.key}>
                    <button
                      type="button"
                      onClick={() => toggle(item.key)}
                      className="flex min-h-[44px] w-full items-center gap-3 rounded-tile px-2 py-1.5 text-left transition active:bg-black/5"
                      aria-pressed={checked}
                    >
                      <span
                        className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md border transition ${
                          checked
                            ? "border-petrol bg-petrol text-white"
                            : "border-black/20 bg-white"
                        }`}
                      >
                        {checked && (
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden>
                            <path d="m5 12 5 5 9-10" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
                          </svg>
                        )}
                      </span>
                      <span className={`text-sm ${checked ? "text-muted line-through" : "text-ink"}`}>
                        {item.label}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}

      <TrimesterToDos current={profile.trimester} done={done} />
    </div>
  );
}
