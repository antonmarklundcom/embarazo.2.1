import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Recommendation } from "@/lib/content/schemas";
import type { DirectoryListing, EventItem } from "@/lib/types";

import { contentSitemapPaths } from "./sitemapContent";

// Plan item 4.7 — empty pages stay out of the sitemap, and come back by
// themselves once they have content.

const content = vi.hoisted(() => ({
  directory: [] as unknown[],
  events: [] as unknown[],
  recomendados: [] as unknown[],
  flag: false,
}));

vi.mock("@/lib/seed/directory", () => ({
  get PUBLISHED_DIRECTORY() { return content.directory; },
}));
vi.mock("@/lib/seed/events", () => ({
  get PUBLISHED_EVENTS() { return content.events; },
}));
vi.mock("@/lib/seed/recomendados", () => ({
  get PUBLISHED_RECOMENDADOS() { return content.recomendados; },
}));
vi.mock("@/lib/server/flags", () => ({
  getFlag: async (key: string) => (key === "recomendados" ? content.flag : false),
}));

const { default: sitemap } = await import("@/app/sitemap");

const paths = async () => (await sitemap()).map((entry) => new URL(entry.url).pathname);
const GATED = ["/directorio", "/eventos", "/recomendados"];

beforeEach(() => {
  content.directory = [];
  content.events = [];
  content.recomendados = [];
  content.flag = false;
});

describe("contentSitemapPaths", () => {
  it("lists nothing while every page is empty", () => {
    expect(contentSitemapPaths({ directory: false, events: false, recomendados: false })).toEqual([]);
  });

  it("lists each page whose own content exists", () => {
    expect(contentSitemapPaths({ directory: true, events: false, recomendados: false })).toEqual(["/directorio"]);
    expect(contentSitemapPaths({ directory: false, events: true, recomendados: false })).toEqual(["/eventos"]);
    expect(contentSitemapPaths({ directory: true, events: true, recomendados: true })).toEqual([
      "/directorio", "/recomendados", "/eventos",
    ]);
  });
});

describe("sitemap", () => {
  it("leaves the empty directory, events and recomendados pages out", async () => {
    const listed = await paths();
    for (const path of GATED) expect(listed).not.toContain(path);
    // The rest of the public pages are still there.
    for (const path of ["/guias", "/emergencia", "/preguntas", "/privacidad", "/borrar-cuenta", "/terminos"]) {
      expect(listed).toContain(path);
    }
  });

  it("brings the directory back when a published listing exists", async () => {
    content.directory = [{ id: "x" } as unknown as DirectoryListing];
    expect(await paths()).toContain("/directorio");
    expect(await paths()).not.toContain("/eventos");
  });

  it("brings events back when a published event exists", async () => {
    content.events = [{ id: "x" } as unknown as EventItem];
    expect(await paths()).toContain("/eventos");
  });

  it("brings recomendados back only with content AND the switch on", async () => {
    content.recomendados = [{ id: "x" } as unknown as Recommendation];
    expect(await paths()).not.toContain("/recomendados");
    content.flag = true;
    expect(await paths()).toContain("/recomendados");
    content.recomendados = [];
    expect(await paths()).not.toContain("/recomendados");
  });
});
