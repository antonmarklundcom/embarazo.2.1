import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { MedicalReviewByline } from "./MedicalReviewByline";

describe("the byline without a review", () => {
  it("says plainly that no health professional has reviewed the text", () => {
    const html = renderToStaticMarkup(createElement(MedicalReviewByline));
    expect(html).toContain("Todavía no lo revisó un profesional de la salud.");
  });
});
