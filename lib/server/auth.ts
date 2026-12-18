import "server-only";

import NextAuth, { type NextAuthConfig, type Session } from "next-auth";
import Google from "next-auth/providers/google";
import Facebook from "next-auth/providers/facebook";
import Credentials from "next-auth/providers/credentials";
import { DrizzleAdapter } from "@auth/drizzle-adapter";
import { cookies } from "next/headers";
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";

import { db, isDatabaseConfigured } from "./db";
import type { Database } from "./db";
import { withAccountWrite } from "./accountWrite";
import { accounts, sessions, users, verificationTokens } from "./schema";
import {
  enabledProviders,
  isAuthConfigured as isAuthConfiguredForEnv,
  type ProviderId,
} from "@/lib/auth/config";
import { syncAdminRoleFromAllowlist } from "./admin";
import { sendVerificationFor } from "./emailVerification";
import { finishPendingDeletions } from "./account";
import { logAuthFailure } from "./authDiagnostics";
import { SessionUnavailableError } from "./sessionUnavailable";
import {
  CONSENT_COOKIE,
  CONSENT_VERSION,
  hasValidConsent,
} from "@/lib/auth/consent";
import {
  DUMMY_HASH_FOR_TIMING,
  EmailSchema,
  PasswordSchema,
  hashPassword,
  verifyPassword,
} from "@/lib/auth/password";
import { AUTH_RATE_LIMIT, clientKeyFromHeaders, isRateLimited } from "@/lib/rateLimit";

// BUILD-PLAN A2 — Auth.js (NextAuth v5) wiring.
//
// The discipline here is copied deliberately from lib/server/db.ts: nothing
// connects, reads a secret or throws at import time. `AUTH_SECRET`,
// `AUTH_GOOGLE_ID`, `AUTH_GOOGLE_SECRET` and `DATABASE_URL` may all be unset —
// that is local-only mode ("seguir sin cuenta"), which ARCHITECTURE.md §4.2
// makes a first-class path, not a degraded one. Call sites branch on
// `isAuthAvailable()` and render the local-only story instead.
//
// Session strategy is JWT in an httpOnly cookie (ARCHITECTURE.md §6), not
// database sessions: it keeps every page render a cookie read instead of a
// round-trip to Hostinger's MySQL, which matters on Paraguayan mobile data.
// The Drizzle adapter is still present — it owns `users` and `accounts`, so
// account linking by email and the A5 deletion story work unchanged.

/**
 * What the database says about the account behind a token.
 *
 * - `live`: the row exists and is not being deleted; `version` is its
 *   session version.
 * - `gone`: no row, or a row marked for deletion. The token is spent. (F02:
 *   this used to be folded into "unknown", so a token for an erased account
 *   kept resolving to its id on every other device — and kept writing health
 *   records and minting upload URLs for an account that no longer existed.)
 * - `unavailable`: a database is configured but the query threw. Wave 0
 *   item 0.5 (A02): this used to be folded into "unknown" and the token was
 *   accepted WITHOUT the version check, so a revoked token worked again for
 *   as long as the database was failing. It is now neither accepted nor
 *   signed out: `getSession()` throws `SessionUnavailableError` and API
 *   routes answer 503 + Retry-After (./sessionUnavailable.ts). Signing out
 *   would make the phone drop its offline grant over a database hiccup.
 * - `unknown`: no database configured (local-only mode). Unreachable through
 *   `getSession()` and the Auth.js handlers, which both stop at
 *   `isAuthAvailable()` (it requires a database); kept as "leave the session
 *   alone" so the local-only path behaves exactly as before.
 */
type AccountState =
  | { kind: "live"; version: number }
  | { kind: "gone" }
  | { kind: "unavailable" }
  | { kind: "unknown" };

async function accountState(userId: string): Promise<AccountState> {
  if (!isDatabaseConfigured()) return { kind: "unknown" };
  try {
    const [row] = await db()
      .select({ sessionVersion: users.sessionVersion, deletedAt: users.deletedAt })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!row || row.deletedAt) return { kind: "gone" };
    return { kind: "live", version: row.sessionVersion };
  } catch {
    return { kind: "unavailable" };
  }
}

declare module "@auth/core/jwt" {
  interface JWT {
    /** I1/U6 — the account's session version at the moment this was issued. */
    sessionVersion?: number | null;
  }
}

declare module "next-auth" {
  interface User {
    /**
     * N4 — the session version read in the SAME row read as the password hash
     * (credentials) or by the adapter (OAuth). Stamped into the token instead
     * of a second read after bcrypt, which a revocation could land between.
     */
    sessionVersion?: number;
  }
  interface Session {
    /**
     * A02 — set only by the session callback when the account could not be
     * checked. `getSession()` turns it into `SessionUnavailableError`; the
     * user id beside it is always empty, so nothing can read it as a session.
     */
    sessionUnavailable?: true;
    user: {
      id: string;
      name?: string | null;
      email?: string | null;
      image?: string | null;
    };
  }
}

/**
 * True when a sign-in could actually complete in this process: a session
 * secret, at least one provider, AND a database to store the account in.
 * Auth without a database would hand out sessions with nothing behind them.
 */
export function isAuthAvailable(): boolean {
  return isAuthConfiguredForEnv(process.env) && isDatabaseConfigured();
}

/** The providers to render on the sign-in screen, in display order. */
export function availableProviders(): ProviderId[] {
  return isAuthAvailable() ? enabledProviders(process.env) : [];
}

/** Where the sign-in callback sends a user who arrived without consent. */
export const CONSENT_REQUIRED_URL = "/cuenta?error=consentimiento";

async function consentGiven(): Promise<boolean> {
  const jar = await cookies();
  return hasValidConsent(jar.get(CONSENT_COOKIE)?.value, Date.now());
}

async function clearConsentCookie(): Promise<void> {
  try {
    (await cookies()).delete(CONSENT_COOKIE);
  } catch {
    // Deleting cookies is only allowed in a mutable request context. If we are
    // somewhere read-only the ticket simply expires on its own (15 min).
  }
}

/** Adapter inserts must obey the same erasure barrier as health-data writes. */
export function erasureSafeAdapter(database: Database): ReturnType<typeof DrizzleAdapter> {
  const tables = { usersTable: users, accountsTable: accounts, sessionsTable: sessions, verificationTokensTable: verificationTokens };
  const raw = (transaction: Database) => DrizzleAdapter(transaction, tables);
  const adapter = raw(database);
  return {
    ...adapter,
    linkAccount: (account) => withAccountWrite(database, account.userId,
      async (transaction) => { await raw(transaction).linkAccount!(account); }),
    createSession: (session) => withAccountWrite(database, session.userId,
      async (transaction) => raw(transaction).createSession!(session)),
    updateUser: (user) => withAccountWrite(database, user.id,
      async (transaction) => raw(transaction).updateUser!(user)),
  };
}

function buildConfig(): NextAuthConfig {
  const providers = [];
  const enabled = enabledProviders(process.env);

  if (enabled.includes("google")) {
    // No `authorization.scope` override, on purpose. ARCHITECTURE.md §4.7:
    // sign-in identity is the minimum the provider will give — name, email,
    // avatar URL. The provider defaults are exactly openid/email/profile.
    providers.push(
      Google({
        clientId: process.env.AUTH_GOOGLE_ID,
        clientSecret: process.env.AUTH_GOOGLE_SECRET,
        // Existing users keep their original login method; email equality
        // does not authorize merging identities that hold health records.
        allowDangerousEmailAccountLinking: false,
      }),
    );
  }

  if (enabled.includes("facebook")) {
    providers.push(
      Facebook({
        clientId: process.env.AUTH_FACEBOOK_ID,
        clientSecret: process.env.AUTH_FACEBOOK_SECRET,
        // Existing users keep their original login method; email equality
        // does not authorize merging identities that hold health records.
        allowDangerousEmailAccountLinking: false,
      }),
    );
  }

  // PR-20: email + password, always present once we get this far (this
  // function only ever runs from behind an `isAuthAvailable()` check, i.e.
  // AUTH_SECRET and the database are both already there). Unlike Google or
  // Facebook this needs no client id and no `enabledProviders()` flag — the
  // provider itself is the whole configuration.
  providers.push(
    Credentials({
      id: "credentials",
      name: "Credentials",
      credentials: {
        email: { label: "Correo", type: "email" },
        password: { label: "Contraseña", type: "password" },
      },
      async authorize(raw, request) {
        // R0-3 — throttle attempt *count*, not just timing.
        //
        // `DUMMY_HASH_FOR_TIMING` below already keeps a wrong password and an
        // unknown email indistinguishable in *time*; without this, nothing
        // stopped either one from being retried without limit, which is a
        // password brute-force / credential-stuffing surface. `authorize()`
        // is the one place both entry points end up — the server actions in
        // `app/(app)/cuenta/actions.ts` AND a direct POST to
        // `/api/auth/callback/credentials` — so this is where the limiter
        // has to live to actually cover both. next-auth's `signIn()` server
        // action helper builds its internal request from the real incoming
        // headers (see `next-auth/lib/actions.js`), so `request.headers`
        // here carries the caller's real `X-Forwarded-For` either way.
        //
        // A rate-limited attempt returns null exactly like a wrong password
        // does, so this adds no signal an attacker can read that a real
        // wrong-password response does not already give them.
        if (
          isRateLimited(
            `auth:${clientKeyFromHeaders(request.headers)}`,
            Date.now(),
            AUTH_RATE_LIMIT,
          )
        ) {
          return null;
        }

        const email = EmailSchema.safeParse(raw?.email);
        const password = PasswordSchema.safeParse(raw?.password);
        if (!email.success || !password.success) return null;
        if (!isDatabaseConfigured()) return null;

        const [row] = await db()
          .select()
          .from(users)
          .where(eq(users.email, email.data))
          .limit(1);

        // Compare against a real bcrypt hash either way, so a request for an
        // email that does not exist takes the same time as a wrong password
        // for one that does — otherwise the response time itself would tell
        // an attacker which emails are registered.
        const hash = row?.passwordHash ?? DUMMY_HASH_FOR_TIMING;
        const matches = await verifyPassword(password.data, hash);
        if (!row?.passwordHash || !matches) return null;
        // F02: an account marked for deletion signs in to nothing — and the
        // attempt is a good moment to finish the erasure that was interrupted.
        if (row.deletedAt) {
          await finishPendingDeletions(db(), { email: row.email ?? undefined }).catch(
            () => 0,
          );
          return null;
        }

        return {
          id: row.id,
          name: row.name,
          email: row.email,
          image: row.image,
          // N4: the version this password was checked against. A reset or an
          // OAuth revocation that commits while bcrypt runs bumps the column,
          // and this stamp is then already stale on the next request.
          sessionVersion: row.sessionVersion,
        };
      },
    }),
  );

  return {
    // Hostinger terminates TLS in front of the Node process, so the forwarded
    // host header is the only truth about the public origin.
    trustHost: true,
    logger: { error: logAuthFailure },
    adapter: isDatabaseConfigured()
      ? erasureSafeAdapter(db())
      : undefined,
    providers,
    session: { strategy: "jwt" },
    pages: {
      // Our branded screen replaces the stock Auth.js pages entirely — both
      // the sign-in form and the error page land on /cuenta.
      signIn: "/cuenta",
      error: "/cuenta",
    },
    callbacks: {
      /**
       * The consent gate. This is what makes the checkbox on /cuenta real
       * rather than cosmetic: without a valid ticket the sign-in is refused
       * here, on the server, no matter how the user reached the provider.
       */
      async signIn({ user, account }) {
        if (!(await consentGiven())) return CONSENT_REQUIRED_URL;
        // Auth.js refuses automatic merging across login methods. Never revoke
        // a legacy password on an OAuth attempt that will be refused.
        if (account && account.provider !== "credentials" && user?.email) {
          // F02: an interrupted erasure for this address is finished first, so
          // the adapter cannot link the sign-in to a row that is being
          // deleted; the person gets a fresh account instead.
          if (isDatabaseConfigured()) {
            await finishPendingDeletions(db(), { email: user.email }).catch(() => 0);
          }
        }
        return true;
      },
      async jwt({ token, user }) {
        // `user` is only present on the sign-in pass; afterwards the id rides
        // in the token, which is what lets sessions survive a reload with no
        // database read.
        if (user?.id) {
          token.sub = user.id;
          // I1/U6 — "cerrar sesión en todos los dispositivos".
          //
          // The account's session version is stamped into the token HERE, once,
          // at sign-in. Every later request compares the stamp against the
          // database, so bumping the column (lib/server/support.ts) makes every
          // token issued before the bump stop resolving to a user.
          //
          // This is the price of the JWT strategy, paid deliberately. Database
          // sessions would make revocation a DELETE, but they would also make
          // every page render a round-trip to Hostinger's MySQL, which
          // ARCHITECTURE.md §6 rules out for Paraguayan mobile data. One read
          // on a request that already has a session is the smaller cost, and it
          // is the only thing standing between a stolen phone and a support
          // ticket nobody can answer.
          //
          // N4: stamp the version that came with `user` when there is one. The
          // credentials provider reads it in the same row read as the hash,
          // BEFORE the ~300 ms bcrypt compare; re-reading it here, after the
          // compare, stamped the post-revocation version into a token issued
          // for a password that had just been revoked or reset.
          if (typeof user.sessionVersion === "number") {
            token.sessionVersion = user.sessionVersion;
          } else {
            // A02: a null stamp is never accepted later. Once the database
            // answers, `null !== version` signs the token out; while it does
            // not, the session callback refuses it as unavailable.
            const state = await accountState(user.id);
            token.sessionVersion = state.kind === "live" ? state.version : null;
          }
        }
        return token;
      },
      async session({ session, token }) {
        if (!token.sub) return session;

        // A token whose stamp no longer matches the account is spent, and so is
        // one whose account is gone or being deleted. Returning a session with
        // no user id is how this strategy says "signed out": every caller
        // already treats a missing id that way (`getSession()` is null-checked
        // everywhere), so revocation needs no new branch anywhere.
        const state = await accountState(token.sub);
        // A02: the database could not be asked. Not accepted (a revoked token
        // must not slip through) and not signed out (no wipe, no redirect):
        // a marker `getSession()` turns into a retryable error. Returning
        // normally rather than throwing matters — a throw here makes Auth.js
        // clear the session cookie, which is a sign-out.
        // Neither refusal carries the name, address or picture from the token:
        // Auth.js's own `/api/auth/session` endpoint answers with whatever
        // this returns, without passing through `getSession()`.
        if (state.kind === "unavailable") {
          return { ...session, sessionUnavailable: true, user: { id: "" } };
        }
        if (
          state.kind === "gone" ||
          (state.kind === "live" && token.sessionVersion !== state.version)
        ) {
          return { ...session, user: { id: "" } };
        }

        session.user.id = token.sub;
        return session;
      },
    },
    events: {
      /**
       * Record the consent against the account. Runs after the adapter has
       * created or linked the user, so `user.id` is real. Writing it on every
       * sign-in (not just the first) means the row always reflects the most
       * recent acceptance of the current text.
       */
      async signIn({ user, account }) {
        if (user?.id && isDatabaseConfigured()) {
          await db()
            .update(users)
            .set({
              healthDataConsentAt: new Date(),
              healthDataConsentVersion: CONSENT_VERSION,
            })
            .where(eq(users.id, user.id));

          // A7: promote an address on the ADMIN_EMAILS allowlist. This is the
          // answer to the chicken-and-egg problem — nobody can grant the first
          // admin role through a panel that is itself admin-gated. It only
          // ever promotes; removing an address never silently strips access.
          //
          // A password sign-in proves only that someone knows the password
          // they chose, not that they own the address — anyone could register
          // an allowlisted email that has no account yet. So that path
          // promotes only once the address is confirmed.
          const provider = account?.provider;
          const emailVerified =
            provider === "credentials" ? await emailVerifiedAt(user.id) : null;
          if (canPromoteFromAllowlist(provider, emailVerified)) {
            await syncAdminRoleFromAllowlist(user.id, user.email);
          }
        }
        // One ticket, one sign-in.
        await clearConsentCookie();
      },
    },
  };
}

/**
 * Whether a sign-in may pick up the `ADMIN_EMAILS` role. OAuth providers
 * vouch for the address; the Credentials provider does not, so it needs a
 * confirmed `emailVerified`.
 */
export function canPromoteFromAllowlist(
  provider: string | undefined,
  emailVerified: Date | null,
): boolean {
  if (!provider) return false;
  if (provider !== "credentials") return true;
  return emailVerified !== null;
}

async function emailVerifiedAt(userId: string): Promise<Date | null> {
  const [row] = await db()
    .select({ emailVerified: users.emailVerified })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row?.emailVerified ?? null;
}

/**
 * Legacy repair utility for explicitly revoking an unverified password.
 *
 * Current OAuth login refuses automatic email-based account linking and does
 * not call this utility. Under the former linking policy, password signup
 * did not prove address ownership. Together with automatic email linking,
 * someone could register `her@gmail.com` with a password before she ever
 * signs up, wait for her to sign in with Google (landing in *his* row and
 * syncing her health data into it), then sign in with his password and read
 * it all.
 *
 * When a provider that vouches for the address signs in, an unconfirmed
 * password on that row is dropped and every token issued for it stops
 * resolving (`sessionVersion` bump). A confirmed password is left alone — the
 * owner set it. A real owner who registered with a password and never
 * confirmed simply keeps Google, and can set a new password with the reset
 * flow.
 */
export async function revokeUnverifiedPassword(email: string): Promise<void> {
  if (!isDatabaseConfigured()) return;
  await db()
    .update(users)
    .set({ passwordHash: null, sessionVersion: sql`${users.sessionVersion} + 1` })
    .where(
      and(
        eq(users.email, email),
        isNotNull(users.passwordHash),
        isNull(users.emailVerified),
      ),
    );
}

type NextAuthInstance = ReturnType<typeof NextAuth>;

let cached: NextAuthInstance | undefined;

/**
 * Built lazily and once. Lazily because the configuration depends on env that
 * must be read at request time rather than frozen into a build; once because
 * the Drizzle adapter should share the single connection pool.
 */
function instance(): NextAuthInstance {
  if (!cached) cached = NextAuth(buildConfig());
  return cached;
}

/**
 * Route handlers for /api/auth/[...nextauth].
 *
 * In local-only mode the endpoint genuinely does not exist, so it 404s rather
 * than letting Auth.js throw `MissingSecret` and hand back a 500. A build with
 * no credentials is a supported configuration, not a broken one, and its logs
 * should say so.
 */
export const handlers = {
  GET: (req: NextRequest) =>
    isAuthAvailable()
      ? instance().handlers.GET(req)
      : new Response("auth not configured", { status: 404 }),
  POST: (req: NextRequest) =>
    isAuthAvailable()
      ? instance().handlers.POST(req)
      : new Response("auth not configured", { status: 404 }),
};

/**
 * The current session, or null. When auth is unconfigured it returns null
 * without touching cookies, so a page that renders the signed-out state stays
 * renderable in local-only mode.
 *
 * @throws SessionUnavailableError when a token was presented but the database
 *         could not say whether it is still valid (A02). API routes wrap their
 *         handlers in `answerSessionUnavailable()` to answer 503; pages fall
 *         through to their error boundary ("Reintentar").
 */
export async function getSession(): Promise<Session | null> {
  if (!isAuthAvailable()) return null;
  const session = (await instance().auth()) ?? null;
  if (session?.sessionUnavailable) throw new SessionUnavailableError();
  // A spent token (revoked, or its account gone) comes back from the session
  // callback as a session with no user id. That is signed out, and it is said
  // here once: `/cuenta` and the account block in Ajustes test `if (session)`,
  // and used to show "Ya entraste" with her name for a token every protected
  // route was already refusing.
  if (session && !session.user?.id) return null;
  return session;
}

/** Start a provider sign-in. Redirects (throws NEXT_REDIRECT) on success. */
export async function signIn(
  provider: ProviderId,
  options: { redirectTo?: string } = {},
): Promise<void> {
  await instance().signIn(provider, options);
}

/**
 * Start an email + password sign-in. Same shape as `signIn()` above — throws
 * NEXT_REDIRECT on success, or redirects to `/cuenta?error=CredentialsSignin`
 * when `authorize()` returned null (unknown email, wrong password, or an
 * email that only ever signed in with Google/Facebook and has no password).
 */
export async function signInWithCredentials(
  email: string,
  password: string,
  options: { redirectTo?: string } = {},
): Promise<void> {
  await instance().signIn("credentials", {
    email,
    password,
    redirectTo: options.redirectTo,
  });
}

export type RegisterCredentialsResult =
  | { ok: true }
  | { ok: false; error: "email-taken" | "not-configured" };

/**
 * Creates a new email + password account. Returns an outcome instead of
 * throwing — a duplicate email is an expected, user-facing case, not a bug.
 *
 * Deliberately refuses rather than attaching a password to an existing row:
 * if the email is already registered, whether through credentials or through
 * Google/Facebook, this is not the place that links accounts. A user who
 * signed up with Google and later wants a password sees the same
 * "ese correo ya tiene una cuenta" message an OAuth mismatch already gives
 * (`OAuthAccountNotLinked`) rather than silently gaining a second way in.
 */
export async function registerCredentialsUser(
  email: string,
  password: string,
): Promise<RegisterCredentialsResult> {
  if (!isDatabaseConfigured()) return { ok: false, error: "not-configured" };

  const existing = await db()
    .select({ id: users.id, deletedAt: users.deletedAt })
    .from(users)
    .where(eq(users.email, email))
    .limit(1);
  if (existing[0]?.deletedAt) {
    // F02: the address belongs to an erasure that never finished. Finish it,
    // then the address is free.
    await finishPendingDeletions(db(), { email });
  } else if (existing.length > 0) {
    return { ok: false, error: "email-taken" };
  }

  await db()
    .insert(users)
    .values({
      id: randomUUID(),
      email,
      passwordHash: await hashPassword(password),
    });

  // Confirm the address, best-effort. Nothing downstream depends on it:
  // `authorize()` above does not check `emailVerified` (see the long note in
  // `./emailVerification.ts` — every account predating this feature has a null
  // there forever, so gating sign-in would lock out the entire existing
  // userbase), and this function's contract is "the account exists now".
  //
  // `sendVerificationFor` already swallows its own failures; the try/catch is
  // the second belt, so that no future change in there can turn a bad minute at
  // Resend into an account the user was told she did not get. Nothing is logged
  // — the only thing there would be to log is her address.
  try {
    await sendVerificationFor(email);
  } catch {
    // Intentionally empty: see above.
  }

  return { ok: true };
}

/** End the session and clear the cookie. Redirects unless explicitly disabled. */
export async function signOut(
  options: { redirectTo?: string; redirect?: boolean } = {},
): Promise<void> {
  await instance().signOut(options);
}
