import { describe, expect, it } from "vitest";

import { familyShareText, familyWeekText } from "./family";
import { FAMILY_LINE_COPY } from "@/lib/i18n/es-PY/family";
import { perspectivesFor } from "@/lib/seed/perspectives";
import { familyLine } from "@/lib/seed/py/familyLines";

describe("the family's WhatsApp message (plan 2.12)", () => {
  it("carries the band and that week's own line, for all 42 weeks", () => {
    const sent = new Set<string>();
    for (let week = 1; week <= 42; week += 1) {
      const text = familyShareText(week, "https://app.embarazo.com.py")!;
      expect(text.startsWith(`Semana ${week} — ${perspectivesFor(week)!.familia}`)).toBe(true);
      expect(text).toContain(`${FAMILY_LINE_COPY.title} ${familyLine(week)!}`);
      expect(text.endsWith(`https://app.embarazo.com.py/semana/${week}?src=semana`)).toBe(true);
      sent.add(familyWeekText(week)!);
    }
    // The point of the line: neighbouring weeks no longer send the same text.
    expect(sent.size).toBe(42);
  });

  it("goes without a link when there is no public address", () => {
    expect(familyShareText(24, undefined)).not.toContain("http");
  });

  it("sends nothing for a week with no content", () => {
    expect(familyWeekText(0)).toBeNull();
    expect(familyShareText(43, "https://app.embarazo.com.py")).toBeNull();
  });
});
