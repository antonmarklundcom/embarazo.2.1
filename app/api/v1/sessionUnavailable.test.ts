import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";

// Wave 0 item 0.5 (A02) at the route edge.
//
// `lib/server/auth.test.ts` proves the chain up to `getSession()`: a revoked
// token presented while the database throws makes it throw
// `SessionUnavailableError` instead of resolving to a user. What is left is what
// the routes do with that — and the answer has to be a RETRYABLE refusal: not
// a 200 (the revoked token would be accepted) and not a 401 (the phone reads a
// 401/403 as "signed out" and drops its offline grant, components/
// AccountEntryGate.tsx). Every client treats a 5xx as "try later".
//
// NextAuth cannot be imported under vitest's node environment, so the auth
// module is stubbed (as in ai/baby/route.test.ts) — but the error class is the
// real one, from the module the routes import it from.

const session = vi.hoisted(() => ({
  read: (async () => null) as () => Promise<unknown>,
}));

vi.mock("@/lib/server/auth", () => ({
  isAuthAvailable: () => true,
  availableProviders: () => [],
  getSession: () => session.read(),
}));

import { SessionUnavailableError, answerSessionUnavailable } from "@/lib/server/sessionUnavailable";
import { GET as authStatusGET } from "./auth-status/route";
import { GET as syncGET } from "./sync/route";
import { GET as sharingGET } from "./sharing/route";
import { GET as questionsGET } from "./mis-preguntas/route";
import { GET as aiBabyGET } from "./ai/baby/route";

const env = process.env;
let ip = 0;

function req(path: string): NextRequest {
  // A fresh address per request, so no case trips another's rate limit.
  return new NextRequest(`http://localhost${path}`, {
    headers: { "x-forwarded-for": `10.5.0.${++ip}` },
  });
}

beforeEach(() => {
  process.env = {
    ...env,
    AI_BABY_ENABLED: "true",
    GEMINI_API_KEY: "k",
    // `dbOrNull()` builds a pool lazily; nothing here reaches a query.
    DATABASE_URL: "mysql://user:pass@127.0.0.1:3306/test",
  };
});

afterEach(() => {
  process.env = env;
  session.read = async () => null;
});

const ROUTES: Array<[string, () => Promise<Response>]> = [
  ["/api/v1/auth-status", () => authStatusGET(req("/api/v1/auth-status"))],
  // These two handlers are typed `Response | undefined` by inference.
  ["/api/v1/sync", async () => (await syncGET(req("/api/v1/sync")))!],
  ["/api/v1/sharing", async () => (await sharingGET(req("/api/v1/sharing")))!],
  ["/api/v1/mis-preguntas", () => questionsGET()],
  ["/api/v1/ai/baby", () => aiBabyGET(req("/api/v1/ai/baby"))],
];

describe("a session that cannot be checked is refused as retryable", () => {
  it.each(ROUTES)("%s answers 503 with Retry-After, not 200 and not 401", async (_path, call) => {
    session.read = async () => {
      throw new SessionUnavailableError();
    };
    const res = await call();
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("30");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("the opposite failure: real answers are unchanged", () => {
  it("a live session is still signed in", async () => {
    session.read = async () => ({ user: { id: "u1" }, expires: "2099-01-01T00:00:00.000Z" });
    const res = await authStatusGET(req("/api/v1/auth-status"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ signedIn: true, accountId: "u1" });
  });

  it("a revoked token the database DID check is still signed out (401 where it was)", async () => {
    session.read = async () => ({ user: { id: "" }, expires: "2099-01-01T00:00:00.000Z" });
    const status = await authStatusGET(req("/api/v1/auth-status"));
    expect(await status.json()).toMatchObject({ signedIn: false });
    expect((await syncGET(req("/api/v1/sync")))!.status).toBe(401);
  });

  it("no session at all is unchanged", async () => {
    const res = await authStatusGET(req("/api/v1/auth-status"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ signedIn: false });
    expect((await questionsGET()).status).toBe(200);
  });
});

describe("answerSessionUnavailable()", () => {
  it("passes every other error through untouched", async () => {
    const boom = new Error("boom");
    const wrapped = answerSessionUnavailable(async () => {
      throw boom;
    });
    await expect(wrapped()).rejects.toBe(boom);
  });

  it("passes a normal response through untouched", async () => {
    const ok = new Response("ok", { status: 200 });
    expect(await answerSessionUnavailable(async () => ok)()).toBe(ok);
  });
});

describe("every API route that reads a session is wrapped", () => {
  // A route added later that calls getSession() unwrapped would still fail
  // closed (a 500), but a 500 is not what the phone should see. These verbs
  // never read a session and are left as they were.
  const UNWRAPPED_BY_DESIGN = new Set(["push/route.ts GET", "push/route.ts DELETE"]);
  const root = join(process.cwd(), "app", "api");
  const routes = (readdirSync(root, { recursive: true }) as string[])
    .filter((file) => file.endsWith("route.ts"))
    .map((file) => ({ file: file.replaceAll("\\", "/"), source: readFileSync(join(root, file), "utf8") }))
    .filter(({ source }) => source.includes("getSession("));

  it("finds the routes it is about", () => {
    expect(routes.length).toBeGreaterThanOrEqual(8);
  });

  it.each(routes.map(({ file, source }) => [file, source]))("%s", (file, source) => {
    const plain = [...source.matchAll(/^export async function (GET|POST|PUT|PATCH|DELETE)\(/gm)]
      .map((match) => `${file.replace(/^v1\//, "")} ${match[1]}`)
      .filter((verb) => !UNWRAPPED_BY_DESIGN.has(verb));
    expect(plain, "export these as answerSessionUnavailable(handleVERB)").toEqual([]);
    // Every verb exported as a constant must be the wrapper itself. One
    // wrapped verb beside `export const POST = handlePOST` used to pass.
    const constants = [...source.matchAll(/^export const (GET|POST|PUT|PATCH|DELETE)\s*=\s*([^\n;]*)/gm)]
      .filter((match) => !UNWRAPPED_BY_DESIGN.has(`${file.replace(/^v1\//, "")} ${match[1]}`));
    const unwrapped = constants
      .filter((match) => !(match[2] ?? "").startsWith("answerSessionUnavailable("))
      .map((match) => match[1]);
    expect(unwrapped, "wrap these in answerSessionUnavailable()").toEqual([]);
    // No other way to export a verb (a re-export, a destructured export).
    expect(source).not.toMatch(/^export\s*\{/m);
    expect(plain.length + constants.length).toBeGreaterThan(0);
  });

  it("the check itself refuses a file with one wrapped and one bare verb", () => {
    const source = [
      "export const GET = answerSessionUnavailable(handleGET);",
      "export const POST = handlePOST;",
    ].join("\n");
    const bare = [...source.matchAll(/^export const (GET|POST|PUT|PATCH|DELETE)\s*=\s*([^\n;]*)/gm)]
      .filter((match) => !(match[2] ?? "").startsWith("answerSessionUnavailable("))
      .map((match) => match[1]);
    expect(bare).toEqual(["POST"]);
  });
});
