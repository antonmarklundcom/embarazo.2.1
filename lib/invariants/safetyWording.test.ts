import { describe, expect, it } from "vitest";

import { BABY_ALARM_SIGNS } from "@/lib/baby/content";
import { POSTPARTUM_ALARM_SIGNS } from "@/lib/baby/emergency";
import { DAILY_TIPS } from "@/lib/dailyTips";
import { ALARM_SIGNS } from "@/lib/emergency";
import perspectives from "@/lib/seed/perspectives.json";
import articles from "@/lib/seed/articles.json";
import { WEEKS } from "@/lib/weeks";

// 2026-12-21 content review, S1 and S5 to S10. Wording pending clinician.

const tip = (week: number) => WEEKS.find((w) => w.week === week)!.tip;

describe("safety wording", () => {
  it("never calls preterm pelvic pressure normal", () => {
    expect(tip(35)).not.toMatch(/es normal/i);
    expect(tip(35)).toMatch(/consultá ahora/);
  });

  it("lists the missing pregnancy signs and puts no trimester on movements", () => {
    const text = ALARM_SIGNS.map((s) => s.text.es).join("\n");
    for (const sign of [/respirar/, /pecho/, /una sola pierna/i, /arriba de la panza/]) {
      expect(text).toMatch(sign);
    }
    expect(ALARM_SIGNS.find((s) => s.id === "movimientos")!.text.es).not.toMatch(/trimestre/);
  });

  it("lists the missing postpartum signs", () => {
    const text = POSTPARTUM_ALARM_SIGNS.join("\n");
    for (const sign of [/respirar/, /pecho/, /pierna/, /dolor fuerte de panza/i, /daño a tu bebé/]) {
      expect(text).toMatch(sign);
    }
  });

  it("gives the Ministry's newborn temperature range", () => {
    expect(BABY_ALARM_SIGNS.join("\n")).toMatch(/36,5 °C.*37,5 °C/);
  });

  it("keeps the linked guide in step with the emergency list", () => {
    const html = articles.find((a) => a.slug === "senales-de-alarma-embarazo")!.html;
    for (const sign of [/Falta de aire/, /Dolor en el pecho/, /Una sola pierna/, /parte de arriba de la panza/, /Convulsiones/]) {
      expect(html).toMatch(sign);
    }
    expect(html).not.toMatch(/a partir del tercer trimestre/);
  });

  it("never offers a comfort tip for a warning sign", () => {
    // CDC 2024: needing pillows to breathe lying down is itself a sign.
    for (const { id, text } of DAILY_TIPS) {
      if (/falta el aire|menos pataditas|perdés líquido|panza se pone dura/i.test(text)) {
        expect(text, id).toMatch(/consultá ahora/);
      }
    }
  });

  it("puts a warning beside swelling and practice contractions", () => {
    const vos = perspectives.map((p) => p.vos);
    const texts = [...WEEKS.map((w) => w.tip), ...DAILY_TIPS.map((t) => t.text), ...vos];
    const mentions = texts.filter((t) => /hinch(arse|azón de piernas|adas)|contracciones de práctica(?!\s+de las)/i.test(t));
    expect(mentions.length).toBeGreaterThanOrEqual(6);
    for (const text of mentions) expect(text).toMatch(/consultá ahora|guardia ahora/);
  });
});
