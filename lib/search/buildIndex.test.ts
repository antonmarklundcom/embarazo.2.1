import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { ARTICLES } from "@/lib/seed/articles";
import { PUBLISHED_FAQ } from "@/lib/seed/faq";
import { obstetraNote } from "@/lib/seed/obstetraNotes";
import { perspectivesFor } from "@/lib/seed/perspectives";
import { REVIEW_REGISTRY } from "@/lib/seed/approvals";
import { WEEKS } from "@/lib/weeks";
import rawFood from "@/lib/seed/food.json";
import rawInsights from "@/lib/seed/insights.json";
import rawNotes from "@/lib/seed/obstetraNotes.json";
import { buildSearchIndex, plainText, serializeSearchIndex, type SearchIndexFile } from "./buildIndex";
import { prepare, search } from "./query";

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const committed = readFileSync(path.join(ROOT, "public", "search-index.json"), "utf8");
const fromApp = () => buildSearchIndex({
  articles: ARTICLES,
  faq: PUBLISHED_FAQ,
  weeks: WEEKS,
  vosFor: (week) => perspectivesFor(week)?.vos ?? null,
});

describe("public/search-index.json (plan 4.4)", () => {
  it("is exactly what the app's own loaders show — run `npm run gen:search-index` if this fails", () => {
    expect(committed).toBe(serializeSearchIndex(fromApp()));
  });
  it("covers every guide, every week and every published question, linking to existing pages", () => {
    const index = JSON.parse(committed) as SearchIndexFile;
    expect(index.entries.filter((e) => e.k === "guia").map((e) => e.u)).toEqual(ARTICLES.map((a) => `/guias/${a.slug}`));
    expect(index.entries.filter((e) => e.k === "semana")).toHaveLength(WEEKS.length);
    expect(index.entries.filter((e) => e.k === "faq")).toHaveLength(PUBLISHED_FAQ.length);
    for (const entry of index.entries) expect(entry.u).toMatch(/^\/(guias\/[a-z0-9-]+|semana\/\d+|preguntas)$/);
  });
  it("stays small enough to fetch on a prepaid plan", () => {
    expect(Buffer.byteLength(committed)).toBeLessThan(80_000);
  });
});

describe("only content she can already see is findable", () => {
  it("leaves out the obstetra notes, which stay hidden until a reviewer signs them", () => {
    // Shipped content that exists in git but is gated: approvals.json signs none.
    // "translucencia" appears only in week 11's note, nowhere visible.
    const hidden = obstetraNote(11)!;
    expect(hidden).toMatch(/translucencia/i);
    expect(REVIEW_REGISTRY.approvals.some((a) => a.contentId === "obstetra:11")).toBe(false);
    expect(committed.toLowerCase()).not.toContain("translucencia");
    expect(search(prepare(JSON.parse(committed) as SearchIndexFile), "translucencia")).toEqual([]);
  });
  it("holds no text of the other review-gated sources: food lookup, insights, obstetra notes", () => {
    const sentences = (text: string) => text.split(/(?<=[.!?])\s+/).filter((s) => s.length > 40);
    const gated = [
      ...(rawFood as { reason: string; detail?: string }[]).flatMap((f) => [f.reason, f.detail ?? ""]),
      ...(rawInsights as { line: string; hint: string }[]).map((i) => i.line),
      ...(rawNotes as { note: string }[]).map((n) => n.note),
    ].flatMap(sentences);
    // A sentence that a visible page also says word for word (some week
    // milestones repeat a note's first line) is findable for that reason.
    const visible = [
      ...WEEKS.flatMap((w) => [w.milestone, w.tip, perspectivesFor(w.week)?.vos ?? ""]),
      ...ARTICLES.map((a) => plainText(a.html)),
      ...PUBLISHED_FAQ.map((f) => f.answer),
    ].join("\n");
    expect(gated.length).toBeGreaterThan(50);
    expect(gated.filter((sentence) => committed.includes(sentence) && !visible.includes(sentence))).toEqual([]);
  });
  it("drops placeholder questions and an unpublished week band, like their pages do", () => {
    const index = buildSearchIndex({
      articles: [],
      faq: [
        { id: "faq-real", question: "¿Puedo viajar?", answer: "Sí, con cuidado." },
        { id: "faq-falsa", question: "Pregunta placeholder", answer: "Texto oculto zanahoria." },
      ],
      weeks: [{ week: 5, milestone: "Hito.", tip: "Consejo." }],
      vosFor: () => null,
    });
    const prepared = prepare(index);
    expect(search(prepared, "zanahoria")).toEqual([]);
    expect(search(prepared, "viajar")).toHaveLength(1);
    expect(index.entries.find((e) => e.k === "semana")!.b).toBe("Hito. Consejo.");
  });
  it("searches the week band she sees (Vos), never the partner or family lines", () => {
    const index = JSON.parse(committed) as SearchIndexFile;
    const week5 = index.entries.find((e) => e.u === "/semana/5")!;
    expect(week5.b).toContain(perspectivesFor(5)!.vos);
    expect(week5.b).not.toContain(perspectivesFor(5)!.pareja);
  });
});

describe("plainText", () => {
  it("drops tags and decodes entities without leaving spaces before punctuation", () => {
    expect(plainText("<p>El <strong>Aedes</strong>, &laquo;mosquito&raquo; &amp; m&#225;s.</p>")).toBe("El Aedes, «mosquito» & más.");
  });
});
