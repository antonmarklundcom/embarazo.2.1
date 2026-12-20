import { describe, expect, it } from "vitest";

import type { SearchIndexFile } from "./buildIndex";
import { fold, prepare, search, stem, terms } from "./query";

const index: SearchIndexFile = {
  v: 1,
  entries: [
    { k: "guia", t: "Náuseas del primer trimestre", u: "/guias/nauseas", b: "Comé poco y seguido. Si vomitás todo, consultá." },
    { k: "semana", t: "Semana 8", u: "/semana/8", b: "Pueden aparecer las náuseas. Tomá agua." },
    { k: "faq", t: "¿Cuántos controles tengo?", u: "/preguntas", b: "Al menos ocho controles prenatales." },
    { k: "guia", t: "El bebé y los meses", u: "/guias/meses", b: "Cada mes cambia algo." },
  ],
};
const prepared = prepare(index);
const urls = (query: string) => search(prepared, query).map((hit) => hit.entry.u);

describe("Spanish matching (plan 4.4)", () => {
  it("forgives accents and case: «nauseas» and «NÁUSEAS» find «náuseas»", () => {
    expect(fold("¿NÁUSEAS, ñandú?")).toBe("nauseas nandu");
    expect(urls("nauseas")).toEqual(["/guias/nauseas", "/semana/8"]);
    expect(urls("NÁUSEAS")).toEqual(urls("nauseas"));
  });
  it("forgives plural endings both ways", () => {
    expect(stem("nauseas")).toBe(stem("nausea"));
    expect(stem("controles")).toBe(stem("control"));
    expect(stem("meses")).toBe(stem("mes"));
    expect(terms("bebés")).toEqual(terms("bebé"));
    expect(urls("nausea")).toEqual(urls("nauseas"));
    expect(urls("control")).toEqual(["/preguntas"]);
    expect(urls("meses")).toContain("/guias/meses");
    expect(urls("mes")).toContain("/guias/meses");
  });
  it("matches the start of a word while she is still typing", () => {
    expect(urls("naus")).toEqual(["/guias/nauseas", "/semana/8"]);
  });
  it("ranks a title match above a text match", () => {
    expect(urls("nauseas")[0]).toBe("/guias/nauseas");
  });
  it("needs every word, and two letters at least", () => {
    expect(urls("nauseas agua")).toEqual(["/semana/8"]);
    expect(urls("n")).toEqual([]);
    expect(urls("  ")).toEqual([]);
    expect(urls("dinosaurio")).toEqual([]);
  });
  it("quotes the sentence that matched", () => {
    expect(search(prepared, "agua")[0]!.snippet).toBe("Tomá agua.");
    expect(search(prepared, "vomitas")[0]!.snippet).toBe("Si vomitás todo, consultá.");
  });
});
