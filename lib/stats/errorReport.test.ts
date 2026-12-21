import { describe, expect, it } from "vitest";

import {
  ERROR_KINDS,
  ERROR_ROUTE_GROUPS,
  OTHER_VERSION,
  errorKindFor,
  routeGroupFor,
  storedVersion,
} from "./errorReport";
import { ErrorReportSchema } from "./errorReportSchema";

describe("the vocabulary the error screens import", () => {
  it("does not load zod (no eval probe under the CSP, small last-resort screen)", async () => {
    const { readFileSync } = await import("node:fs");
    for (const file of ["./errorReport.ts", "./errorReport.client.ts"]) {
      expect(readFileSync(new URL(file, import.meta.url), "utf8")).not.toMatch(/from "zod"/);
    }
  });
});

describe("routeGroupFor: a fixed name, never the path", () => {
  it.each([
    ["/", "hoy"],
    ["/semana/12", "semana"],
    ["/herramientas/fotos", "herramientas"],
    ["/guias/ecografia?x=1", "contenido"],
    ["/ajustes", "ajustes"],
    ["/cuenta/reset", "cuenta"],
    ["/familia", "familia"],
    ["/emergencia", "emergencia"],
    ["/privacidad", "legal"],
    ["/semanario", "otro"],
    ["/admin/usuarios/abc", "otro"],
    ["/ana@example.com", "otro"],
  ])("%s -> %s", (path, group) => {
    expect(routeGroupFor(path)).toBe(group);
    expect(ERROR_ROUTE_GROUPS).toContain(routeGroupFor(path));
  });

  it("treats a missing path as otro", () => {
    expect(routeGroupFor(null)).toBe("otro");
    expect(routeGroupFor(undefined)).toBe("otro");
  });
});

describe("errorKindFor reads the message on the phone and returns a word", () => {
  it("recognises a chunk that failed to load", () => {
    expect(errorKindFor({ name: "ChunkLoadError", message: "x" }, "render")).toBe("chunk");
    expect(errorKindFor(new Error("Loading chunk 42 failed."), "root")).toBe("chunk");
    expect(errorKindFor(new TypeError("Failed to fetch dynamically imported module: /a.js"), "render")).toBe("chunk");
  });

  it("otherwise reports the boundary that caught it", () => {
    expect(errorKindFor(new Error("ana@example.com semana 12"), "render")).toBe("render");
    expect(errorKindFor(null, "root")).toBe("root");
    expect(ERROR_KINDS).toContain(errorKindFor("x", "render"));
  });
});

describe("ErrorReportSchema accepts three closed fields and nothing else", () => {
  const valid = { group: "hoy", kind: "render", version: "abc1234" };

  it("accepts a real report and the unknown version", () => {
    expect(ErrorReportSchema.safeParse(valid).success).toBe(true);
    expect(ErrorReportSchema.safeParse({ ...valid, version: "unknown" }).success).toBe(true);
  });

  it.each([
    ["an extra message", { ...valid, message: "TypeError at /semana/12" }],
    ["an extra user id", { ...valid, userId: "u1" }],
    ["a path as group", { ...valid, group: "/semana/12" }],
    ["an unknown kind", { ...valid, kind: "crash" }],
    ["a long version", { ...valid, version: "abc1234567" }],
    ["an upper-case version", { ...valid, version: "ABC1234" }],
    ["free text as version", { ...valid, version: "hola123" }],
    ["a missing field", { group: "hoy", kind: "render" }],
    ["an array", [valid]],
  ])("refuses %s", (_label, body) => {
    expect(ErrorReportSchema.safeParse(body).success).toBe(false);
  });
});

describe("storedVersion: the caller never chooses what is written", () => {
  it("keeps the server's own revision", () => {
    expect(storedVersion("abc1234", "abc1234")).toBe("abc1234");
  });

  it("stores every other valid value as one constant", () => {
    expect(storedVersion("0000000", "abc1234")).toBe(OTHER_VERSION);
    expect(storedVersion("deadbee", "abc1234")).toBe(OTHER_VERSION);
    expect(storedVersion("unknown", "abc1234")).toBe(OTHER_VERSION);
  });
});
