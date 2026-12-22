import { familyLine } from "@/lib/seed/py/familyLines";
import { FAMILY_LINE_COPY } from "@/lib/i18n/es-PY/family";

/**
 * The wider family's line for the week (lib/seed/py/familyLines.json), under
 * the "Para la familia" band. Renders nothing for a week without one. Shared
 * by Hoy's switcher, the companion's home and the public week page, so all
 * three say the same thing. No "use client": the week page renders it on the
 * server.
 */
export function FamilyLine({ week }: { week: number }) {
  const text = familyLine(week);
  if (!text) return null;
  return (
    <div data-testid="family-line" className="mt-3 rounded-tile bg-pastel-salvia p-3">
      <h3 className="text-[13px] font-extrabold text-ink">
        {FAMILY_LINE_COPY.title}
      </h3>
      <p className="mt-1 text-sm leading-relaxed text-ink">{text}</p>
    </div>
  );
}
