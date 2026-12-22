import { createElement } from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { MedicalReviewByline } from "./MedicalReviewByline";

describe("the byline without a review", () => {
  it("says plainly that no health professional has reviewed the text", () => {
    const html = renderToStaticMarkup(createElement(MedicalReviewByline));
    expect(html).toContain("Todavía no lo revisó un profesional de la salud.");
  });

  it("is not contradicted by the tools and questions screens", () => {
    for (const page of ["herramientas", "preguntas"]) {
      const source = readFileSync(join(process.cwd(), "app", "(app)", page, "page.tsx"), "utf8");
      expect(source, page).not.toMatch(/revisados y pensados|quién revisa/);
    }
  });
});
