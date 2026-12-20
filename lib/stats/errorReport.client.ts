import { errorKindFor, routeGroupFor, type ErrorReport } from "./errorReport";

// Plan item 1.8, device half. One bare count per (kind, group) per page load:
// a boundary that re-renders into the same error, or a "Reintentar" that fails
// again, never turns into a request loop. Fire and forget: a failed or refused
// send is dropped, and nothing here can throw into an error screen.
//
// `credentials: "omit"` so not even the session cookie rides along; the route
// reads no session anyway (`lib/invariants/swCache.test.ts` checks that), and
// the service worker sends it to the network only (it is not on `PUBLIC_API`).

export const ERROR_REPORT_URL = "/api/v1/stats/error";
const MAX_PER_PAGE_LOAD = 5;

const sent = new Set<string>();

/** The revision this bundle was built from (inlined by `next.config.ts`). */
function bundleVersion(): string {
  const value = process.env.BUILD_REVISION;
  return typeof value === "string" && value ? value : "unknown";
}

export function reportClientError(
  error: unknown,
  boundary: "render" | "root",
  pathname: string | null | undefined,
  send: typeof fetch | null = typeof fetch === "function" ? fetch : null,
  version: string = bundleVersion(),
): boolean {
  try {
    const body: ErrorReport = {
      group: routeGroupFor(pathname),
      kind: errorKindFor(error, boundary),
      version,
    };
    const key = `${body.kind}:${body.group}`;
    if (!send || sent.has(key) || sent.size >= MAX_PER_PAGE_LOAD) return false;
    sent.add(key);
    void send(ERROR_REPORT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      credentials: "omit",
      keepalive: true,
    }).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

/** Test seam. */
export function resetErrorReportsForTests(): void {
  sent.clear();
}
