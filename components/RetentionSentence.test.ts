import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const flag = vi.hoisted(() => ({ value: false }));
vi.mock("@/lib/flags/useFlag", () => ({ useFlag: (key: string) => key === "inactive_account_retention" && flag.value }));

import { RetentionSentence } from "./RetentionSentence";
import { RETENTION_SENTENCE } from "@/lib/i18n/es-PY/datos";

describe("the privacy page's retention sentence", () => {
  it("is absent while the flag is off", () => {
    flag.value = false;
    expect(renderToStaticMarkup(createElement(RetentionSentence))).toBe("");
  });

  it("states 24 months and the one warning when the flag is on", () => {
    flag.value = true;
    const html = renderToStaticMarkup(createElement(RetentionSentence));
    expect(html).toContain("24 meses");
    expect(html).toContain("Un mes antes te mandamos un correo de aviso");
    expect(html).not.toContain("único");
    expect(html).toContain(RETENTION_SENTENCE.slice(0, 40));
  });

  it("is on the privacy page, inside the retention section", async () => {
    const { readFileSync } = await import("node:fs");
    const page = readFileSync(new URL("../app/(app)/privacidad/page.tsx", import.meta.url), "utf8");
    expect(page).toMatch(/Conservación y borrado[\s\S]*<RetentionSentence \/>/);
  });
});
