import { describe, expect, it } from "vitest";

import { htmlRevision, pageRevision, pageRevisionsFromHtml, revisionedPages } from "./pageRevision";

// Plan item 1.4 — revisions from each page's own content.
describe("pageRevisionsFromHtml", () => {
  const page = (id: string, body: string, chunk = "app-111") =>
    `<html><script src="/_next/static/chunks/${chunk}.js"></script><script>self.__next_f.push([1,"0:{\\"b\\":\\"${id}\\"}"])</script><main>${body}</main></html>`;
  const build = (id: string, weekText: string, chunk = "app-111") => [
    { url: "/", html: page(id, "Hoy", chunk) },
    { url: "/semana/15", html: page(id, weekText, chunk) },
    { url: "/emergencia", html: page(id, "141", chunk) },
  ];

  it("two builds with one changed page differ in exactly one revision", () => {
    const before = pageRevisionsFromHtml(build("BUILD_A", "Semana 15"), "BUILD_A");
    const after = pageRevisionsFromHtml(build("BUILD_B", "Semana 15, texto revisado"), "BUILD_B");
    const changed = before.filter((entry, i) => entry.revision !== after[i]!.revision).map((entry) => entry.url);
    expect(changed).toEqual(["/semana/15"]);
  });

  it("ignores the build id Next writes into every page", () => {
    expect(htmlRevision(page("BUILD_A", "x"), "BUILD_A")).toBe(htmlRevision(page("BUILD_B", "x"), "BUILD_B"));
  });

  // The opposite failure: a page whose chunks changed must be downloaded
  // again, or it would name files the new deploy no longer serves.
  it("changes every page whose chunk names changed", () => {
    const before = pageRevisionsFromHtml(build("BUILD_A", "Semana 15"), "BUILD_A");
    const after = pageRevisionsFromHtml(build("BUILD_B", "Semana 15", "app-222"), "BUILD_B");
    expect(before.every((entry, i) => entry.revision !== after[i]!.revision)).toBe(true);
  });
});

describe("pageRevision", () => {
  const build1 = [
    { url: "/_next/static/AAA/_buildManifest.js", revision: "r1" },
    { url: "/_next/static/chunks/app-111.js", revision: null },
  ];
  const build2 = [
    { url: "/_next/static/BBB/_buildManifest.js", revision: "r1" },
    { url: "/_next/static/chunks/app-222.js", revision: null },
  ];

  it("is stable for the same manifest", () => {
    expect(pageRevision(build1)).toBe(pageRevision([...build1]));
  });

  it("changes when the build id or a chunk changes", () => {
    expect(pageRevision(build1)).not.toBe(pageRevision(build2));
    expect(pageRevision(build1)).not.toBe(pageRevision([build1[0]!, { url: "/_next/static/chunks/app-112.js", revision: null }]));
  });

  it("revisions every page route with the same value", () => {
    const pages = revisionedPages(["/", "/guias"], build1);
    expect(pages).toEqual([
      { url: "/", revision: pageRevision(build1) },
      { url: "/guias", revision: pageRevision(build1) },
    ]);
    expect(pages[0]!.revision.length).toBeGreaterThan(0);
  });
});
