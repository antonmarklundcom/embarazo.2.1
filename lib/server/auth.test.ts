import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { hashPassword } from "@/lib/auth/password";
import { AUTH_RATE_LIMIT } from "@/lib/rateLimit";

// R0-3 — PR-20's email + password flow had zero test coverage. This covers
// the two functions that actually decide whether a password gets someone in:
// `authorize()` (the Credentials provider's callback) and
// `registerCredentialsUser()`, both in `./auth` (this file's sibling).
//
// `lib/server/auth.ts` imports `NextAuth` from "next-auth" at module scope,
// and evaluating the real package under vitest's node environment fails: it
// pulls in `next-auth/lib/env.js`, which imports `next/server` in a way this
// resolver can't handle. `app/api/v1/ai/baby/route.test.ts` hits the same
// wall and works around it by mocking `@/lib/server/auth` wholesale — that
// option is not available here, because this file's whole point is to
// exercise the real `authorize()`/`registerCredentialsUser`. So only
// `next-auth`'s default export is mocked, down to "capture the config
// `buildConfig()` built and hand back inert stand-ins for the rest" — nothing
// about the two functions under test is faked.
// `Credentials()` (from `@auth/core/providers/credentials`, real and
// unmocked here) does not expose the `authorize` we pass it directly — it
// returns a fixed `{ id: "credentials", authorize: () => null, options: config, ... }`
// and only @auth/core's own internal provider normalization (which never
// runs, because `NextAuth()` itself is mocked below) reads the real one back
// out of `options`. So the real `authorize` is recovered from
// `provider.options.authorize`, not `provider.authorize`.
const hoisted = vi.hoisted(() => ({
  capturedConfig: undefined as
    | {
        providers: Array<{
          id?: string;
          options?: { authorize?: (...args: never[]) => unknown; allowDangerousEmailAccountLinking?: boolean };
        }>;
        callbacks?: {
          session?: (args: {
            session: { user: { id: string }; expires: string };
            token: { sub?: string; sessionVersion?: number | null };
          }) => Promise<{ user: { id: string }; sessionUnavailable?: true }>;
          jwt?: (args: {
            token: Record<string, unknown>;
            user?: { id: string; sessionVersion?: number };
          }) => Promise<Record<string, unknown>>;
        };
      }
    | undefined,
  // What the stand-in `auth()` resolves to. A02's tests set it to run the
  // real session callback, the way Auth.js does on every session read.
  authResult: (async () => null) as () => Promise<unknown>,
}));

vi.mock("next-auth", () => ({
  default: (config: typeof hoisted.capturedConfig) => {
    hoisted.capturedConfig = config;
    return {
      handlers: { GET: vi.fn(), POST: vi.fn() },
      auth: vi.fn(async () => hoisted.authResult()),
      signIn: vi.fn(),
      signOut: vi.fn(),
    };
  },
}));

// `buildConfig()` also wires up `DrizzleAdapter(db(), ...)`, which nothing
// under test here ever calls a method on — it just has to exist without
// throwing. The real adapter brand-checks its `db` argument against Drizzle's
// MySQL/Postgres/SQLite classes with `instanceof`-like machinery that the
// fake `db()` above was never going to satisfy, so it is mocked out too.
vi.mock("@auth/drizzle-adapter", () => ({
  DrizzleAdapter: () => ({}),
}));

// The database itself, mocked the same way `./db` documents call sites must
// branch: `isDatabaseConfigured()` is a fake switch, `db()` returns a fluent
// stand-in shaped like the one Drizzle chain `authorize()` and
// `registerCredentialsUser()` each call — `select().from().where().limit()`
// and `insert().values()`.
const dbState = vi.hoisted(() => ({
  isDatabaseConfigured: vi.fn(() => true),
  // FIFO queue: each `select()...limit()` call resolves the next entry, or
  // rejects with it when the entry is an Error (a database that is down).
  selectResults: [] as (unknown[] | Error)[],
  insertedRows: [] as unknown[],
  updates: [] as { set: Record<string, unknown>; where: unknown }[],
}));

vi.mock("./db", () => ({
  isDatabaseConfigured: dbState.isDatabaseConfigured,
  db: () => ({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => {
            const next = dbState.selectResults.shift() ?? [];
            return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
          },
        }),
      }),
    }),
    insert: () => ({
      values: (row: unknown) => {
        dbState.insertedRows.push(row);
        return Promise.resolve(undefined);
      },
    }),
    update: () => ({
      set: (set: Record<string, unknown>) => ({
        where: (where: unknown) => {
          dbState.updates.push({ set, where });
          return Promise.resolve(undefined);
        },
      }),
    }),
  }),
}));

// Email verification, mocked so this file can prove the one thing that matters
// about the wiring: `registerCredentialsUser()` creates the account whether or
// not the confirmation mail works. The real module is exercised against a real
// fake database in `./emailVerification.test.ts`.
const verification = vi.hoisted(() => ({
  calls: [] as string[],
  fail: false,
}));

vi.mock("./emailVerification", () => ({
  sendVerificationFor: async (email: string) => {
    verification.calls.push(email);
    if (verification.fail) throw new Error("mail is on fire");
  },
}));

// `env` needs only AUTH_SECRET (lib/auth/config.ts's `isAuthConfigured`) —
// PR-20 deliberately made email+password need no OAuth provider configured.
process.env.AUTH_SECRET = "test-secret";

let authorize: (
  credentials: Partial<Record<"email" | "password", unknown>>,
  request: Request,
) => Promise<unknown>;
let revokeUnverifiedPassword: (email: string) => Promise<void>;
let canPromoteFromAllowlist: (
  provider: string | undefined,
  emailVerified: Date | null,
) => boolean;
let getSession: () => Promise<unknown>;
let SessionUnavailableError: new () => Error;
let registerCredentialsUser: (
  email: string,
  password: string,
) => Promise<{ ok: true } | { ok: false; error: "email-taken" | "not-configured" }>;

const REAL_PASSWORD = "correct horse battery staple";
let realHash: string;

beforeAll(async () => {
  vi.stubEnv("AUTH_GOOGLE_ID", "test-client");
  vi.stubEnv("AUTH_GOOGLE_SECRET", "test-client-secret");
  vi.stubEnv("AUTH_FACEBOOK_ENABLED", "true");
  vi.stubEnv("AUTH_FACEBOOK_ID", "test-facebook");
  vi.stubEnv("AUTH_FACEBOOK_SECRET", "test-facebook-secret");
  realHash = await hashPassword(REAL_PASSWORD);

  const auth = await import("./auth");
  registerCredentialsUser = auth.registerCredentialsUser;
  revokeUnverifiedPassword = auth.revokeUnverifiedPassword;
  canPromoteFromAllowlist = auth.canPromoteFromAllowlist;
  getSession = auth.getSession;
  SessionUnavailableError = (await import("./sessionUnavailable")).SessionUnavailableError;

  // `authorize()` lives inside `buildConfig()`'s Credentials provider, which
  // is only built when `instance()` runs. `getSession()` is the cheapest
  // exported function that triggers it (`isDatabaseConfigured()` is faked
  // true above, and `AUTH_SECRET` is set, so `isAuthAvailable()` passes).
  await auth.getSession();
  const credentialsProvider = hoisted.capturedConfig?.providers.find(
    (p) => p.id === "credentials",
  );
  if (typeof credentialsProvider?.options?.authorize !== "function") {
    throw new Error("Credentials provider was not captured — test setup is broken.");
  }
  authorize = credentialsProvider.options.authorize as typeof authorize;
}, 20_000);

afterAll(() => { vi.unstubAllEnvs(); });

afterEach(() => {
  dbState.selectResults.length = 0;
  dbState.insertedRows.length = 0;
  dbState.updates.length = 0;
  dbState.isDatabaseConfigured.mockReturnValue(true);
  hoisted.authResult = async () => null;
  verification.calls.length = 0;
  verification.fail = false;
});

/** A `Request` with a unique `X-Forwarded-For`, so each test owns its own rate-limit bucket. */
function requestFrom(ip: string): Request {
  return new Request("http://localhost/api/auth/callback/credentials", {
    headers: { "x-forwarded-for": ip },
  });
}

describe("authorize() — wrong password", () => {
  it("rejects a wrong password for a real account", async () => {
    dbState.selectResults.push([
      { id: "u1", email: "ana@example.com", passwordHash: realHash, name: "Ana", image: null },
    ]);

    const result = await authorize(
      { email: "ana@example.com", password: "not the real password" },
      requestFrom("10.0.0.1"),
    );

    expect(result).toBeNull();
  });
});

describe("authorize() — unknown email", () => {
  it("rejects an email with no account, same shape as a wrong password", async () => {
    dbState.selectResults.push([]); // no row found

    const result = await authorize(
      { email: "nobody@example.com", password: REAL_PASSWORD },
      requestFrom("10.0.0.2"),
    );

    expect(result).toBeNull();
  });

  it("rejects an account that has no password (Google/Facebook-only)", async () => {
    dbState.selectResults.push([
      { id: "u2", email: "google-only@example.com", passwordHash: null, name: "G", image: null },
    ]);

    const result = await authorize(
      { email: "google-only@example.com", password: REAL_PASSWORD },
      requestFrom("10.0.0.3"),
    );

    expect(result).toBeNull();
  });
});

describe("authorize() — a real match", () => {
  it("returns the user for the right email + password", async () => {
    dbState.selectResults.push([
      { id: "u3", email: "ana@example.com", passwordHash: realHash, name: "Ana", image: null },
    ]);

    const result = await authorize(
      { email: "ana@example.com", password: REAL_PASSWORD },
      requestFrom("10.0.0.4"),
    );

    expect(result).toEqual({ id: "u3", name: "Ana", email: "ana@example.com", image: null });
  });
});

describe("registerCredentialsUser() — an email already taken by a Google account", () => {
  it("refuses rather than attaching a password to the existing row", async () => {
    // `users` carries no "how did this row start" column readable here — the
    // existing-email check is the same whichever provider created it, which
    // is the point: this is what stops a password silently becoming a second
    // way into an account someone made with Google.
    dbState.selectResults.push([{ id: "existing-google-user" }]);

    const result = await registerCredentialsUser("taken@example.com", "a-new-password1");

    expect(result).toEqual({ ok: false, error: "email-taken" });
    // And nothing gets written — the refusal is real, not cosmetic.
    expect(dbState.insertedRows).toEqual([]);
  });
});

describe("registerCredentialsUser() — a free email", () => {
  it("creates the account", async () => {
    dbState.selectResults.push([]); // no existing row

    const result = await registerCredentialsUser("nueva@example.com", "a-new-password1");

    expect(result).toEqual({ ok: true });
    expect(dbState.insertedRows).toHaveLength(1);
    expect(dbState.insertedRows[0]).toMatchObject({ email: "nueva@example.com" });
  });
});

describe("registerCredentialsUser() — the confirmation mail", () => {
  it("asks for one, for the address that was just registered", async () => {
    dbState.selectResults.push([]);

    await registerCredentialsUser("nueva@example.com", "a-new-password1");

    expect(verification.calls).toEqual(["nueva@example.com"]);
  });

  it("still creates the account when the send throws", async () => {
    // The account is what the user asked for and the INSERT already happened.
    // Losing it because Resend had a bad minute would be the worst possible
    // trade — so a throwing `sendVerificationFor` must not surface at all.
    verification.fail = true;
    dbState.selectResults.push([]);

    const result = await registerCredentialsUser("nueva@example.com", "a-new-password1");

    expect(result).toEqual({ ok: true });
    expect(dbState.insertedRows).toHaveLength(1);
    expect(dbState.insertedRows[0]).toMatchObject({ email: "nueva@example.com" });
  });

  it("does not ask for one when the email was already taken", async () => {
    dbState.selectResults.push([{ id: "existing-user" }]);

    await registerCredentialsUser("taken@example.com", "a-new-password1");

    // No account was created, so there is nothing to confirm — and mailing a
    // confirmation to an address that already belongs to somebody else's
    // account would be a way to spam an inbox on demand.
    expect(verification.calls).toEqual([]);
  });
});

describe("authorize() — verification is NOT a sign-in gate", () => {
  // The regression test for the one mistake that would quietly break every
  // existing user. `users.emailVerified` was written by nothing before this
  // feature, so every credentials account created earlier has a null there
  // forever and there is no honest way to backfill it. If `authorize()` ever
  // starts consulting the column, this test fails — and it should, because the
  // change it would be catching is "the whole userbase is locked out".
  it("signs in an account whose address was never confirmed", async () => {
    dbState.selectResults.push([
      {
        id: "u6",
        email: "vieja@example.com",
        passwordHash: realHash,
        name: "Vieja",
        image: null,
        emailVerified: null,
      },
    ]);

    const result = await authorize(
      { email: "vieja@example.com", password: REAL_PASSWORD },
      requestFrom("10.0.0.201"),
    );

    expect(result).toEqual({
      id: "u6",
      name: "Vieja",
      email: "vieja@example.com",
      image: null,
    });
  });

  it("treats a confirmed account exactly the same", async () => {
    dbState.selectResults.push([
      {
        id: "u7",
        email: "nueva@example.com",
        passwordHash: realHash,
        name: "Nueva",
        image: null,
        emailVerified: new Date(),
      },
    ]);

    const result = await authorize(
      { email: "nueva@example.com", password: REAL_PASSWORD },
      requestFrom("10.0.0.202"),
    );

    // Same shape, and notably no `emailVerified` in the session user: the column
    // is informational and nothing in the token depends on it.
    expect(result).toEqual({
      id: "u7",
      name: "Nueva",
      email: "nueva@example.com",
      image: null,
    });
  });
});

describe("authorize() — R0-3's rate limit", () => {
  it(
    "stops answering after enough attempts from the same address, even with the right password",
    async () => {
      const ip = "10.0.0.99"; // a bucket of its own, untouched by the tests above
      for (let i = 0; i < AUTH_RATE_LIMIT; i++) {
        dbState.selectResults.push([
          { id: "u4", email: "ana@example.com", passwordHash: realHash, name: "Ana", image: null },
        ]);
        const result = await authorize(
          { email: "ana@example.com", password: REAL_PASSWORD },
          requestFrom(ip),
        );
        expect(result, `attempt ${i + 1} should still succeed`).not.toBeNull();
      }

      // One more from the same address, still with the right password: the
      // limiter — not the credentials — is what has to say no now.
      dbState.selectResults.push([
        { id: "u4", email: "ana@example.com", passwordHash: realHash, name: "Ana", image: null },
      ]);
      const oneTooMany = await authorize(
        { email: "ana@example.com", password: REAL_PASSWORD },
        requestFrom(ip),
      );
      expect(oneTooMany).toBeNull();
    },
    // Repeated real bcrypt checks are CPU-bound; this is not a latency assertion.
    60_000,
  );

  it("keys the limit per address — a neighbour is unaffected", async () => {
    dbState.selectResults.push([
      { id: "u5", email: "ana@example.com", passwordHash: realHash, name: "Ana", image: null },
    ]);
    const result = await authorize(
      { email: "ana@example.com", password: REAL_PASSWORD },
      requestFrom("10.0.0.100"), // brand new bucket
    );
    expect(result).not.toBeNull();
  });
});

// Legacy repair utility: a password registered on someone else's address must not
// remain during an explicit owner-directed repair.
describe("revokeUnverifiedPassword() — legacy explicit repair", () => {
  it("clears the password and bumps the session version", async () => {
    await revokeUnverifiedPassword("victima@example.com");
    expect(dbState.updates).toHaveLength(1);
    const { set } = dbState.updates[0]!;
    expect(set.passwordHash).toBeNull();
    expect(set).toHaveProperty("sessionVersion");
  });

  it("does nothing without a database", async () => {
    dbState.isDatabaseConfigured.mockReturnValue(false);
    await revokeUnverifiedPassword("victima@example.com");
    expect(dbState.updates).toHaveLength(0);
  });
});

describe("canPromoteFromAllowlist() — who may pick up ADMIN_EMAILS", () => {
  it("trusts an OAuth provider's address", () => {
    expect(canPromoteFromAllowlist("google", null)).toBe(true);
  });

  it("refuses a password sign-in on an unconfirmed address", () => {
    expect(canPromoteFromAllowlist("credentials", null)).toBe(false);
  });

  it("accepts a password sign-in once the address is confirmed", () => {
    expect(canPromoteFromAllowlist("credentials", new Date())).toBe(true);
  });

  it("refuses when the provider is unknown", () => {
    expect(canPromoteFromAllowlist(undefined, new Date())).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// F02 / N4 — what a token resolves to
// ---------------------------------------------------------------------------

describe("session callback — F02: an erased or erasing account is signed out", () => {
  const session = () => ({ user: { id: "" }, expires: "2099-01-01T00:00:00.000Z" });
  const callback = () => hoisted.capturedConfig!.callbacks!.session!;

  it("signs out a token whose account row no longer exists", async () => {
    dbState.selectResults.push([]);
    const out = await callback()({ session: session(), token: { sub: "u1", sessionVersion: 0 } });
    expect(out.user.id).toBe("");
  });

  it("signs out a token whose account is marked for deletion", async () => {
    dbState.selectResults.push([{ sessionVersion: 0, deletedAt: new Date() }]);
    const out = await callback()({ session: session(), token: { sub: "u1", sessionVersion: 0 } });
    expect(out.user.id).toBe("");
  });

  it("keeps a live account whose version matches", async () => {
    dbState.selectResults.push([{ sessionVersion: 3, deletedAt: null }]);
    const out = await callback()({ session: session(), token: { sub: "u1", sessionVersion: 3 } });
    expect(out.user.id).toBe("u1");
  });

  it("signs out a token stamped before a revocation", async () => {
    dbState.selectResults.push([{ sessionVersion: 4, deletedAt: null }]);
    const out = await callback()({ session: session(), token: { sub: "u1", sessionVersion: 3 } });
    expect(out.user.id).toBe("");
  });

  it("leaves the session alone when the database cannot be asked", async () => {
    dbState.isDatabaseConfigured.mockReturnValue(false);
    const out = await callback()({ session: session(), token: { sub: "u1", sessionVersion: 3 } });
    expect(out.user.id).toBe("u1");
  });
});

// ---------------------------------------------------------------------------
// Wave 0 item 0.5 (A02) — a database that cannot be asked
// ---------------------------------------------------------------------------

describe("session callback — A02: a failing database neither accepts nor signs out", () => {
  const session = () => ({ user: { id: "" }, expires: "2099-01-01T00:00:00.000Z" });
  const callback = () => hoisted.capturedConfig!.callbacks!.session!;

  /** Auth.js's session read, reduced to what matters: run the real callback. */
  function authReads(token: { sub?: string; sessionVersion?: number | null }) {
    hoisted.authResult = () => callback()({ session: session(), token });
  }

  it("does not accept a revoked token while the query throws", async () => {
    // Stamped 3; the account was revoked to 4, but nobody can read that now.
    dbState.selectResults.push(new Error("ECONNREFUSED"));
    const out = await callback()({ session: session(), token: { sub: "u1", sessionVersion: 3 } });
    expect(out.user.id).toBe("");
    expect(out.sessionUnavailable).toBe(true);
  });

  it("getSession() refuses it as retryable — not a session, not signed out", async () => {
    authReads({ sub: "u1", sessionVersion: 3 });
    dbState.selectResults.push(new Error("ECONNREFUSED"));
    await expect(getSession()).rejects.toBeInstanceOf(SessionUnavailableError);
  });

  it("getSession() still returns a live, matching session when the database answers", async () => {
    authReads({ sub: "u1", sessionVersion: 3 });
    dbState.selectResults.push([{ sessionVersion: 3, deletedAt: null }]);
    const out = (await getSession()) as { user: { id: string }; sessionUnavailable?: true };
    expect(out.user.id).toBe("u1");
    expect(out.sessionUnavailable).toBeUndefined();
  });

  it("getSession() still reports a revoked token as signed out when the database answers", async () => {
    authReads({ sub: "u1", sessionVersion: 3 });
    dbState.selectResults.push([{ sessionVersion: 4, deletedAt: null }]);
    // Null, not a session with an empty id: `/cuenta` and Ajustes test
    // `if (session)` and must not show "Ya entraste" for a spent token.
    expect(await getSession()).toBeNull();
  });

  it("a refused token carries no name, address or picture out of the callback", async () => {
    const withProfile = () => ({
      user: { id: "", name: "Ana", email: "ana@example.com", image: "https://img.example/a.png" },
      expires: "2099-01-01T00:00:00.000Z",
    });
    // Revoked, database answering.
    dbState.selectResults.push([{ sessionVersion: 4, deletedAt: null }]);
    const revoked = await callback()({ session: withProfile(), token: { sub: "u1", sessionVersion: 3 } });
    expect(revoked.user).toEqual({ id: "" });
    // Database not answering.
    dbState.selectResults.push(new Error("ECONNREFUSED"));
    const unknown = await callback()({ session: withProfile(), token: { sub: "u1", sessionVersion: 3 } });
    expect(unknown.user).toEqual({ id: "" });
    expect(unknown.sessionUnavailable).toBe(true);
  });

  it("getSession() is null, not an error, with no token at all", async () => {
    expect(await getSession()).toBeNull();
  });

  it("a token stamped null during an outage is never accepted afterwards", async () => {
    // OAuth sign-in (no version on `user`) while the read throws: stamped null.
    dbState.selectResults.push(new Error("ECONNREFUSED"));
    const token = await hoisted.capturedConfig!.callbacks!.jwt!({ token: {}, user: { id: "u2" } });
    expect(token.sessionVersion).toBeNull();

    // Still down: refused as unavailable.
    dbState.selectResults.push(new Error("ECONNREFUSED"));
    const during = await callback()({ session: session(), token: { sub: "u2", sessionVersion: null } });
    expect(during.user.id).toBe("");
    expect(during.sessionUnavailable).toBe(true);

    // Back up: the null stamp matches no version, so it is signed out.
    dbState.selectResults.push([{ sessionVersion: 0, deletedAt: null }]);
    const after = await callback()({ session: session(), token: { sub: "u2", sessionVersion: null } });
    expect(after.user.id).toBe("");
    expect(after.sessionUnavailable).toBeUndefined();
  });
});

describe("jwt callback and authorize() — N4: the version checked is the version stamped", () => {
  it("authorize() returns the session version from the same row as the hash", async () => {
    dbState.selectResults.push([
      { id: "u7", email: "ana@example.com", passwordHash: realHash, name: "Ana", image: null, sessionVersion: 7, deletedAt: null },
    ]);
    const result = (await authorize(
      { email: "ana@example.com", password: REAL_PASSWORD },
      requestFrom("10.0.7.1"),
    )) as { sessionVersion?: number };
    expect(result.sessionVersion).toBe(7);
  });

  it("stamps that version without a second read after bcrypt", async () => {
    // A second read would see the post-revocation version (8) — the race N4
    // was about. Queue it to prove it is not consulted.
    dbState.selectResults.push([{ sessionVersion: 8, deletedAt: null }]);
    const token = await hoisted.capturedConfig!.callbacks!.jwt!({
      token: {},
      user: { id: "u7", sessionVersion: 7 },
    });
    expect(token.sessionVersion).toBe(7);
    expect(token.sub).toBe("u7");
  });

  it("authorize() refuses an account marked for deletion even with the right password", async () => {
    dbState.selectResults.push([
      { id: "u9", email: "gone@example.com", passwordHash: realHash, name: null, image: null, sessionVersion: 1, deletedAt: new Date() },
    ]);
    const result = await authorize(
      { email: "gone@example.com", password: REAL_PASSWORD },
      requestFrom("10.0.7.2"),
    );
    expect(result).toBeNull();
  });
});

// Exercise the actual configured provider options captured from buildConfig.
describe("OAuth ownership", () => {
  it("never automatically merges Google or Facebook into a different login method", () => {
    for (const id of ["google", "facebook"]) {
      const provider = hoisted.capturedConfig?.providers.find((item) => item.id === id);
      expect(provider, `${id} is configured in this regression`).toBeDefined();
      expect(provider?.options?.allowDangerousEmailAccountLinking).toBe(false);
    }
  });
});