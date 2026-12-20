import { z } from "zod";

import { ERROR_KINDS, ERROR_ROUTE_GROUPS, ERROR_VERSION_RE, type ErrorReport } from "./errorReport";

// Plan item 1.8 — the route's validator, kept out of `./errorReport.ts` so the
// error screens never load zod. `.strict()`: a field nobody designed (a
// message, a stack, a user id) is a 400 the first time it is sent.
export const ErrorReportSchema: z.ZodType<ErrorReport> = z
  .object({
    group: z.enum(ERROR_ROUTE_GROUPS),
    kind: z.enum(ERROR_KINDS),
    version: z.string().regex(ERROR_VERSION_RE),
  })
  .strict();
