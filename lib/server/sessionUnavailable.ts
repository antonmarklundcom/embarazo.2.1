import "server-only";

import { NextResponse } from "next/server";

// Wave 0 item 0.5 (A02) — the session check fails closed, and says "later".
//
// `getSession()` asks the database whether the token's account still exists
// and whether its session version still matches (I1/U6 revocation, F02
// erasure). When that query THROWS, the answer is unknown. Accepting the token
// would let a revoked token ("cerrar sesión en todos los dispositivos", a
// password reset) back in for as long as the database is failing; answering
// "signed out" would make the phone clear its offline grant and send the
// mother to /cuenta over a database hiccup.
//
// So the third answer is its own thing: `getSession()` throws
// `SessionUnavailableError`, and every API route that reads a session is
// wrapped in `answerSessionUnavailable()`, which turns that into a 503 with
// Retry-After. Every client in the app already treats a 5xx as "try later":
// AccountEntryGate falls back to the offline grant, sync records an error and
// keeps its state, photos/push/sharing report a failure without unlinking.
// Only a 401/403 means "signed out", and this never produces one.
//
// A caller that forgets the wrapper still fails closed: the error propagates
// as a 500, never as a session.

/** How long a phone should wait before asking again. */
export const SESSION_RETRY_AFTER_SECONDS = 30;

/**
 * Not new copy: the same sentence `app/(app)/ajustes/actions.ts` already shows
 * when the database cannot be reached.
 */
export const SESSION_UNAVAILABLE_MESSAGE =
  "No pudimos conectarnos ahora mismo. Probá más tarde.";

/** The session could not be checked against the database. Not a sign-out. */
export class SessionUnavailableError extends Error {
  constructor() {
    super("session check unavailable");
    this.name = "SessionUnavailableError";
  }
}

export function isSessionUnavailable(error: unknown): error is SessionUnavailableError {
  return error instanceof SessionUnavailableError;
}

/** 503 + Retry-After: retryable, never cached, never read as signed out. */
export function sessionUnavailableResponse(): NextResponse {
  return NextResponse.json(
    { error: SESSION_UNAVAILABLE_MESSAGE },
    {
      status: 503,
      headers: {
        "Cache-Control": "no-store",
        "Retry-After": String(SESSION_RETRY_AFTER_SECONDS),
      },
    },
  );
}

/**
 * Wrap a route handler so a session that cannot be checked becomes a 503
 * instead of an unhandled 500. Any other error is rethrown untouched. The
 * result type is left as the handler's own, so a route keeps the exact
 * signature Next.js checked before it was wrapped.
 */
export function answerSessionUnavailable<Args extends unknown[], Result>(
  handler: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result | NextResponse> {
  return async (...args: Args) => {
    try {
      return await handler(...args);
    } catch (error) {
      if (isSessionUnavailable(error)) return sessionUnavailableResponse();
      throw error;
    }
  };
}
