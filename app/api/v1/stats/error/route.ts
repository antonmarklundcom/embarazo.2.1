import { NextResponse, type NextRequest } from "next/server";

import { dbOrNull } from "@/lib/server/db";
import { recordError } from "@/lib/server/errorStats";
import { getRevision } from "@/lib/server/revision";
import { clientKeyFromHeaders, isRateLimited } from "@/lib/rateLimit";
import { ERROR_REPORT_MAX_BYTES } from "@/lib/stats/errorReport";
import { ErrorReportSchema } from "@/lib/stats/errorReportSchema";

// Plan item 1.8 — POST one bare increment: "an error screen was shown".
//
// The same contract as `/api/v1/stats` and `/api/v1/stats/funnel`: no session
// is read, the IP is a rate-limit key held in memory for a minute and written
// nowhere, and the body is `.strict()` with every field from a closed list, so
// a field nobody designed is a 400 on first contact. The version is kept only
// when it is this server's own build; anything else is stored as "other", so
// the table cannot be used to store a value of the caller's choosing.
//
// Nothing the caller sent is ever echoed: success is an empty 204 and every
// refusal is the same constant body. A database that is missing, down, or
// still without this table (code deployed before the migration) is also a 204:
// the count is best effort, and an error screen must never meet a 500 here.
// There is no GET; the numbers are read on `/admin/errores`.

export const dynamic = "force-dynamic";

const REFUSED = { error: "cuerpo inválido" } as const;

/** The body as text, or null past `max` bytes; a chunked body is cut off early. */
async function readCapped(req: NextRequest, max: number): Promise<string | null> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { all.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(all);
}

export async function POST(req: NextRequest) {
  if (isRateLimited(`errors:${clientKeyFromHeaders(req.headers)}`)) {
    return new NextResponse(null, { status: 429 });
  }

  // Only this app's own pages, and only JSON. A cross-site page cannot send
  // `application/json` without a CORS preflight (which fails), and a browser
  // that names the request's site must name this one; so another website
  // cannot spend its visitors' requests inflating these counts.
  const site = req.headers.get("sec-fetch-site");
  const type = req.headers.get("content-type") ?? "";
  if ((site !== null && site !== "same-origin") || !/^application\/json\s*(;|$)/i.test(type)) {
    return NextResponse.json(REFUSED, { status: 400 });
  }

  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > ERROR_REPORT_MAX_BYTES) {
    return NextResponse.json(REFUSED, { status: 400 });
  }

  let body: unknown;
  try {
    const text = await readCapped(req, ERROR_REPORT_MAX_BYTES);
    if (text === null) return NextResponse.json(REFUSED, { status: 400 });
    body = JSON.parse(text);
  } catch {
    return NextResponse.json(REFUSED, { status: 400 });
  }

  const parsed = ErrorReportSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(REFUSED, { status: 400 });
  }

  const database = dbOrNull();
  if (database) {
    try {
      await recordError(database, parsed.data, getRevision());
    } catch {
      // Missing table, database down: dropped, quietly. See the header.
    }
  }
  return new NextResponse(null, { status: 204 });
}
