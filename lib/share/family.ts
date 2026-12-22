import { FAMILY_LINE_COPY } from "@/lib/i18n/es-PY/family";
import { perspectivesFor } from "@/lib/seed/perspectives";
import { familyLine } from "@/lib/seed/py/familyLines";
import { weekMessage } from "@/lib/weekShare";

// Plan 2.12 — the week's text for the wider family, as a WhatsApp message.
//
// The band changes every six weeks or so; the line (lib/seed/py/familyLines)
// changes every week. The message carries both, so what a grandmother receives
// is the same thing the app shows under "Para la familia". Fixed content keyed
// on the week: nothing of hers is in it (same rule as `lib/share/partner.ts`).

/** The band, then the week's line, or `null` when the week has neither. */
export function familyWeekText(week: number): string | null {
  const band = perspectivesFor(week)?.familia ?? null;
  const line = familyLine(week);
  const parts = [band, line && `${FAMILY_LINE_COPY.title} ${line}`].filter(Boolean);
  return parts.length > 0 ? parts.join("\n\n") : null;
}

/** "Semana 24 — …" plus the public week page's link when there is one. */
export function familyShareText(week: number, appUrl: string | undefined): string | null {
  const text = familyWeekText(week);
  return text && weekMessage(week, text, appUrl);
}
