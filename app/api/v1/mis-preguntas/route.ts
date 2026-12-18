import { NextResponse, type NextRequest } from "next/server";
import { COMMUNITY_QUESTIONS_ENABLED } from "@/lib/community/launch";
import { refuseCrossSite } from "@/lib/server/requestGuard";
import { z } from "zod";

import { clientKeyFromHeaders, isRateLimited } from "@/lib/rateLimit";
import { dbOrNull } from "@/lib/server/db";
import { AccountWriteDenied, withAccountWrite } from "@/lib/server/accountWrite";
import { getSession, isAuthAvailable } from "@/lib/server/auth";
import { answerSessionUnavailable } from "@/lib/server/sessionUnavailable";
import { questionsOf, submitQuestion } from "@/lib/server/questions";
import { drizzleQuestionsBackend } from "@/lib/server/questionsBackend";
import { questionSchema } from "@/lib/community/questions";

// K20 — asking a question, and seeing what happened to it.
//
// A separate path from `/api/v1/preguntas` on purpose. Both halves of this
// route read the session, which under K14's rule makes the whole path
// `NetworkOnly` in the service worker (`SESSION_BEARING_API` covers
// `mis-preguntas`). Keeping the public list on its own path is what lets it
// stay cached and keeps `/preguntas` readable offline.
//
// The split has a second effect worth naming: there is no code path here that
// can return somebody else's question. `questionsOf` takes a userId and the
// only userId available is the session's.

export const dynamic = "force-dynamic";

const HEADERS = { "Cache-Control": "no-store" } as const;

const SubmitSchema = z.object({ question: questionSchema }).strict();

/** Her own questions and their status. Never anybody else's, at any status. */
async function handleGET() {
  if (!isAuthAvailable()) return NextResponse.json({ questions: [] }, { headers: HEADERS });

  const session = await getSession();
  const userId = session?.user?.id;
  // Signed out is an empty list, not a 401: "Seguir sin cuenta" is a supported
  // way to use this app, and the page asks for this list before it knows
  // whether anyone is signed in.
  if (!userId) return NextResponse.json({ questions: [] }, { headers: HEADERS });

  const database = dbOrNull();
  if (!database) return NextResponse.json({ questions: [] }, { headers: HEADERS });

  return NextResponse.json(
    { questions: await questionsOf(drizzleQuestionsBackend(database), userId) },
    { headers: HEADERS },
  );
}

async function handlePOST(req: NextRequest) {
  if (!COMMUNITY_QUESTIONS_ENABLED) return NextResponse.json({ error: "El envío de preguntas no está disponible." }, { status: 503, headers: HEADERS });
  // F08: only this app's own pages, and only JSON.
  const crossSite = refuseCrossSite(req);
  if (crossSite) return crossSite;
  if (!isAuthAvailable()) {
    return NextResponse.json(
      { error: "necesitás una cuenta para preguntar" },
      { status: 401, headers: HEADERS },
    );
  }

  const session = await getSession();
  const userId = session?.user?.id;
  if (!userId) {
    return NextResponse.json(
      { error: "necesitás una cuenta para preguntar" },
      { status: 401, headers: HEADERS },
    );
  }

  // Two limiters, deliberately, and they answer different questions. This one
  // is per-connection and stops a flood; `submitQuestion`'s per-account daily
  // cap is the one that means "this person is asking too much". In Paraguay a
  // household or a locutorio behind one address is normal, so an IP cap alone
  // would throttle a neighbourhood.
  if (isRateLimited(`preguntar:${clientKeyFromHeaders(req.headers)}`, Date.now(), 20)) {
    return NextResponse.json(
      { error: "demasiadas solicitudes" },
      { status: 429, headers: HEADERS },
    );
  }

  const parsed = SubmitSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "revisá tu pregunta" },
      { status: 400, headers: HEADERS },
    );
  }

  const database = dbOrNull();
  if (!database) {
    return NextResponse.json(
      { error: "no disponible por ahora" },
      { status: 503, headers: HEADERS },
    );
  }

  let result;
  try {
    result = await withAccountWrite(database, userId, (transaction) => submitQuestion(
      drizzleQuestionsBackend(transaction), userId, parsed.data.question,
    ));
  } catch (error) {
    if (error instanceof AccountWriteDenied) return NextResponse.json(
      { error: "sesión requerida" }, { status: 401, headers: HEADERS },
    );
    throw error;
  }
  if (!result.ok) {
    return NextResponse.json(
      {
        error:
          "Ya nos mandaste varias preguntas hoy. Esperá a que respondamos esas y volvé mañana.",
      },
      { status: 429, headers: HEADERS },
    );
  }

  return NextResponse.json({ ok: true, id: result.id }, { headers: HEADERS });
}

// A02 (wave 0 item 0.5): a session that cannot be checked against the
// database answers 503 + Retry-After, never "signed out" and never accepted.
export const GET = answerSessionUnavailable(handleGET);
export const POST = answerSessionUnavailable(handlePOST);
