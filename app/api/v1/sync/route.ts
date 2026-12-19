import { NextResponse, type NextRequest } from "next/server";
import { refuseCrossSite, refuseOtherAccount } from "@/lib/server/requestGuard";

import { getSession, isAuthAvailable } from "@/lib/server/auth";
import { answerSessionUnavailable } from "@/lib/server/sessionUnavailable";
import { dbOrNull } from "@/lib/server/db";
import { AccountWriteDenied, withAccountWrite } from "@/lib/server/accountWrite";
import { drizzleBackend, pullRecords, pushRecords } from "@/lib/server/sync";
import { userSyncState } from "@/lib/server/support";
import { drizzleSupportBackend } from "@/lib/server/supportBackend";
import {
  ACCOUNT_SYNC_LIMIT,
  CHEAP_READ_LIMIT,
  clientKeyFromHeaders,
  isRateLimited,
} from "@/lib/rateLimit";
import {
  PULL_ALLOWED_PARAMS,
  PullQuerySchema,
  PushBatchSchema,
  partitionRecords,
} from "@/lib/sync/protocol";

// BUILD-PLAN A3 — /api/v1/sync.
//
// POST pushes local records, GET pulls everything changed since a cursor.
// Both are per-user and require a session; there is no anonymous sync and no
// way to name another user's records — the user id comes from the session,
// never from the request body.
//
// In a deployment with no account system configured, this route 404s rather
// than 500s, matching /api/auth/* (A2). "Seguir sin cuenta" is a supported
// configuration, not a broken one.

export const dynamic = "force-dynamic";

function notConfigured(): NextResponse {
  return NextResponse.json({ error: "sync no disponible" }, { status: 404 });
}

function unauthorized(): NextResponse {
  return NextResponse.json({ error: "sesión requerida" }, { status: 401 });
}

/** Never cache, never set a cookie of our own. */
const HEADERS = { "Cache-Control": "no-store" } as const;

function tooMany(): NextResponse {
  return NextResponse.json(
    { error: "demasiadas solicitudes" },
    { status: 429, headers: HEADERS },
  );
}

async function context(req: NextRequest) {
  if (!isAuthAvailable()) return { error: notConfigured() } as const;

  // Plan item 1.6: a generous per-address limit before the session check, so a
  // flood with no session is still cut off without people behind one NAT
  // sharing a 30-a-minute bucket...
  const now = Date.now();
  if (isRateLimited(`sync:${clientKeyFromHeaders(req.headers)}`, now, CHEAP_READ_LIMIT)) {
    return { error: tooMany() } as const;
  }

  const session = await getSession();
  const userId = session?.user?.id;
  if (!userId) return { error: unauthorized() } as const;
  // ...and the real limit per account, from the session, never the request.
  if (isRateLimited(`sync-user:${userId}`, now, ACCOUNT_SYNC_LIMIT)) {
    return { error: tooMany() } as const;
  }
  // F01: the device said which account its data belongs to; refuse another.
  const otherAccount = refuseOtherAccount(req, userId);
  if (otherAccount) return { error: otherAccount } as const;

  const database = dbOrNull();
  if (!database) return { error: notConfigured() } as const;

  return { userId, database } as const;
}

async function handlePOST(req: NextRequest) {
  // F08: only this app's own pages, and only JSON.
  const crossSite = refuseCrossSite(req);
  if (crossSite) return crossSite;
  const ctx = await context(req);
  if ("error" in ctx) return ctx.error;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { error: "cuerpo inválido" },
      { status: 400, headers: HEADERS },
    );
  }

  const parsed = PushBatchSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "registros inválidos", detail: parsed.error.issues[0]?.message },
      { status: 400, headers: HEADERS },
    );
  }
  // N3: one record the server will not take is rejected on its own; the rest
  // of the batch is stored.
  const { valid, rejected } = partitionRecords(parsed.data.records);

  // I1/U6: read alongside the write so a support-forced resync reaches the
  // device on the very next request it makes, in either direction.
  let result;
  try {
    result = await withAccountWrite(ctx.database, ctx.userId, async (transaction) => {
      const state = await userSyncState(drizzleSupportBackend(transaction), ctx.userId);
      return pushRecords(drizzleBackend(transaction), ctx.userId, valid, Date.now(), state?.syncEpoch);
    });
  } catch (error) {
    if (error instanceof AccountWriteDenied) return unauthorized();
    throw error;
  }

  return NextResponse.json(
    { ...result, results: [...result.results, ...rejected] },
    { headers: HEADERS },
  );
}

async function handleGET(req: NextRequest) {
  const ctx = await context(req);
  if ("error" in ctx) return ctx.error;

  const params = req.nextUrl.searchParams;
  for (const key of params.keys()) {
    if (!PULL_ALLOWED_PARAMS.has(key)) {
      return NextResponse.json(
        { error: `parámetro no permitido: ${key}` },
        { status: 400, headers: HEADERS },
      );
    }
  }

  const parsed = PullQuerySchema.safeParse({
    since: params.get("since") ?? 0,
    limit: params.get("limit") ?? undefined,
    cursor: params.get("cursor") ?? undefined,
  });
  if (!parsed.success) {
    return NextResponse.json(
      { error: "parámetros inválidos" },
      { status: 400, headers: HEADERS },
    );
  }

  const state = await userSyncState(drizzleSupportBackend(ctx.database), ctx.userId);

  const result = await pullRecords(
    drizzleBackend(ctx.database),
    ctx.userId,
    parsed.data,
    Date.now(),
    state?.syncEpoch,
  );

  return NextResponse.json(result, { headers: HEADERS });
}

// A02 (wave 0 item 0.5): a session that cannot be checked against the
// database answers 503 + Retry-After, never "signed out" and never accepted.
export const POST = answerSessionUnavailable(handlePOST);
export const GET = answerSessionUnavailable(handleGET);
