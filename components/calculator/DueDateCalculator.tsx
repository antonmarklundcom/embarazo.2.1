"use client";

import Link from "next/link";
import { useEffect, useId, useState } from "react";
import { toDateInput } from "@/lib/appointments";
import { CALCULATOR_COPY } from "@/lib/i18n/es-PY/calculadora";
import { DATE_STEP_COPY } from "@/lib/i18n/es-PY/fechas";
import { formatDueDate, gestationSummary, lmpError, resolveLmp } from "@/lib/onboarding/dates";
import { formatCompletedGestation } from "@/lib/pregnancy";

// Plan item 4.2 — the public due-date calculator.
//
// PRIVACY: computed in this tab with the onboarding date step's own helpers
// (lib/onboarding/dates.ts). Nothing she types is stored or sent: no form
// submission, no query string or hash, no request, no counter, no storage.
// The links below carry only the week number, never the date.
// e2e/due-date-calculator.spec.ts checks all of it.

type Method = "lmp" | "ecografia";

const FIELD_CLASS =
  "mt-2 min-h-[48px] w-full rounded-tile border border-line bg-cream px-3 py-2 text-[16px] text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-petrol";

export function DueDateCalculator() {
  const id = useId();
  const [method, setMethod] = useState<Method>("lmp");
  const [lmp, setLmp] = useState("");
  const [due, setDue] = useState("");
  // Today's limits depend on her clock, so they are set after hydration.
  const [limits, setLimits] = useState<{ today: string; minLmp: string } | null>(null);
  useEffect(() => {
    setLimits({ today: toDateInput(Date.now()), minLmp: toDateInput(Date.now() - 300 * 86400000) });
  }, []);

  const value = method === "lmp" ? lmp : due;
  // Typing a year digit by digit passes through "0002", "0020"…; judge the
  // date only once it is a real four-digit year, so no refusal flashes.
  const complete = /^\d{4}-\d{2}-\d{2}$/.test(value) && Number(value.slice(0, 4)) >= 1900;
  const resolved = resolveLmp({ method, lmp, dueDateInput: due, fivTransferDate: "", fivEmbryoDay: 5, conceptionDateInput: "" });
  const refusal = complete ? lmpError(resolved) : null;
  const summary = complete ? gestationSummary(resolved) : null;
  const errorId = `${id}-error`;
  const hintId = `${id}-hint`;
  const inputId = `${id}-date`;

  return (
    <div className="space-y-5">
      <div className="rounded-card border border-line bg-white p-5">
        <fieldset>
          <legend className="text-sm font-extrabold text-ink">{CALCULATOR_COPY.methodLegend}</legend>
          <div className="mt-2 grid gap-2 sm:grid-cols-2">
            {([["lmp", DATE_STEP_COPY.methodLmp], ["ecografia", DATE_STEP_COPY.methodEcografia]] as const).map(([key, label]) => (
              <label
                key={key}
                className="flex min-h-[48px] cursor-pointer items-center gap-3 rounded-tile border border-line px-3 text-[15px] font-bold text-ink has-[:checked]:border-petrol has-[:checked]:bg-pastel-salvia"
              >
                <input
                  type="radio"
                  name={`${id}-method`}
                  value={key}
                  checked={method === key}
                  onChange={() => setMethod(key)}
                  className="h-5 w-5 accent-petrol"
                />
                {label}
              </label>
            ))}
          </div>
        </fieldset>

        <label htmlFor={inputId} className="mt-5 block text-sm font-extrabold text-ink">
          {method === "lmp" ? DATE_STEP_COPY.lmpQuestion : DATE_STEP_COPY.dueQuestion}
        </label>
        <p id={hintId} className="mt-1 text-sm text-muted">
          {method === "lmp" ? DATE_STEP_COPY.lmpHint : DATE_STEP_COPY.dueHint}
        </p>
        <input
          key={method}
          id={inputId}
          type="date"
          value={value}
          min={method === "lmp" ? limits?.minLmp : undefined}
          max={method === "lmp" ? limits?.today : undefined}
          onChange={(event) => (method === "lmp" ? setLmp : setDue)(event.target.value)}
          aria-describedby={refusal ? `${hintId} ${errorId}` : hintId}
          aria-invalid={refusal ? true : undefined}
          className={FIELD_CLASS}
        />
        {/* Announced: the refusal appears as she types, not after a button. */}
        <p id={errorId} aria-live="polite" className="mt-2 text-sm font-bold text-terracotta empty:mt-0">{refusal ?? ""}</p>
        <p className="mt-4 text-xs text-muted">{CALCULATOR_COPY.privacy}</p>
      </div>

      <div aria-live="polite">
        {summary && (
          <section aria-label={CALCULATOR_COPY.resultLabel} className="rounded-card bg-pastel-salvia p-5 text-ink">
            <p className="text-[17px] leading-relaxed">
              {CALCULATOR_COPY.resultLead} <strong>{formatCompletedGestation(summary.gestation)}</strong>{" "}
              {CALCULATOR_COPY.resultWeek(summary.week)} {CALCULATOR_COPY.resultDue}{" "}
              <strong>{formatDueDate(summary.dueDate)}</strong>.
            </p>
            <Link
              href={`/semana/${summary.week}`}
              prefetch={false}
              className="mt-4 flex min-h-[48px] items-center justify-center rounded-full bg-petrol px-5 font-bold text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-petrol"
            >
              {CALCULATOR_COPY.weekLink(summary.week)}
            </Link>
            <p className="mt-4 text-sm">{CALCULATOR_COPY.invite}</p>
            <Link href="/" prefetch={false} className="mt-1 inline-flex min-h-11 items-center text-sm font-bold text-petrol underline">
              {CALCULATOR_COPY.inviteLink}
            </Link>
          </section>
        )}
      </div>
    </div>
  );
}
