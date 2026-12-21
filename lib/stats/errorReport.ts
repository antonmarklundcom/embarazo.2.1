// No zod here, on purpose: the error screens import this file, and the
// last-resort screen must stay small and must not run zod's eval probe under
// the CSP. The schema lives in ./errorReportSchema.ts, imported by the route.
//
// Plan item 1.8, "Know when it breaks" (owner decision 2, 20 December 2026).
//
// The fourth anonymous counter: `(day, route group, error kind, app version)`
// and a count. This file is the whole vocabulary, shared by the device (which
// classifies) and the route (which validates). Everything that could say
// something about a person stays on the phone: the error message, the stack,
// the full URL, the user agent. Only three short words from closed lists ever
// travel, plus a build revision that the server keeps only when it is its own.

/** Fixed route-group names. A path outside these is "otro", never itself. */
export const ERROR_ROUTE_GROUPS = [
  "hoy",
  "semana",
  "herramientas",
  "progreso",
  "contenido",
  "ajustes",
  "cuenta",
  "familia",
  "emergencia",
  "legal",
  "otro",
] as const;
export type ErrorRouteGroup = (typeof ERROR_ROUTE_GROUPS)[number];

/**
 * `render`: an error caught by the app shell's boundary (`app/(app)/error.tsx`).
 * `root`: the root layout itself failed (`app/global-error.tsx`).
 * `chunk`: either boundary, when the cause was a script that failed to load
 * (typical right after a deploy, on a phone holding an old page).
 */
export const ERROR_KINDS = ["render", "root", "chunk"] as const;
export type ErrorKind = (typeof ERROR_KINDS)[number];

/** A short git revision as `lib/server/revision.ts` produces it, or "unknown". */
export const ERROR_VERSION_RE = /^(?:[0-9a-f]{7}|unknown)$/;

/**
 * What the server stores for a version it did not build: one constant, so the
 * column can never hold a value chosen by the caller (no key-value store).
 */
export const OTHER_VERSION = "other";

/** The whole POST body. Validated by `ErrorReportSchema` (./errorReportSchema.ts). */
export interface ErrorReport {
  group: ErrorRouteGroup;
  kind: ErrorKind;
  version: string;
}

/** Largest body the route reads; a valid one is well under 80 bytes. */
export const ERROR_REPORT_MAX_BYTES = 256;

const PREFIXES: [RegExp, ErrorRouteGroup][] = [
  [/^\/semana(\/|$)/, "semana"],
  [/^\/herramientas(\/|$)/, "herramientas"],
  [/^\/progreso(\/|$)/, "progreso"],
  [/^\/(guias|preguntas|directorio|eventos|recomendados|conoce|planeando)(\/|$)/, "contenido"],
  [/^\/ajustes(\/|$)/, "ajustes"],
  [/^\/(cuenta|borrar-cuenta|reparar)(\/|$)/, "cuenta"],
  [/^\/familia(\/|$)/, "familia"],
  [/^\/emergencia(\/|$)/, "emergencia"],
  [/^\/(privacidad|terminos|derechos)(\/|$)/, "legal"],
];

/** The fixed group for a pathname. Query and hash are never looked at. */
export function routeGroupFor(pathname: string | null | undefined): ErrorRouteGroup {
  if (typeof pathname !== "string") return "otro";
  const path = pathname.split(/[?#]/)[0] ?? "";
  if (path === "/" || path === "") return "hoy";
  for (const [pattern, group] of PREFIXES) if (pattern.test(path)) return group;
  return "otro";
}

/** Decided on the device; the message is read here and never sent. */
export function errorKindFor(error: unknown, boundary: "render" | "root"): ErrorKind {
  const name = (error as { name?: unknown } | null)?.name;
  const message = (error as { message?: unknown } | null)?.message;
  if (name === "ChunkLoadError") return "chunk";
  if (
    typeof message === "string" &&
    /Loading (CSS )?chunk|dynamically imported module|Importing a module script failed/i.test(message)
  ) {
    return "chunk";
  }
  return boundary;
}

/** The version the server stores: its own revision, or the one constant. */
export function storedVersion(reported: string, serverRevision: string): string {
  return reported === serverRevision && ERROR_VERSION_RE.test(reported) ? reported : OTHER_VERSION;
}
