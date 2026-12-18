import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// K14 — properties of `/api/v1/push`, asserted against its source.
//
// The handler imports `lib/server/auth.ts` (and therefore next-auth), which
// does not load under vitest — the same constraint `lib/photos/
// routeContract.test.ts` works around. `endpoints.test.ts` proves the
// predicate is right; this proves the route actually uses it, on both verbs,
// which is the half a passing predicate would never notice being dropped.

const ROUTE = readFileSync(
  join(process.cwd(), "app", "api", "v1", "push", "route.ts"),
  "utf8",
);

const PUSH_SERVER = readFileSync(
  join(process.cwd(), "lib", "server", "push.ts"),
  "utf8",
);

const PUSH_BACKEND = readFileSync(
  join(process.cwd(), "lib", "server", "pushBackend.ts"),
  "utf8",
);

describe("the endpoint is whitelisted before it is stored", () => {
  it("refines both schemas, not just the subscribe one", () => {
    // DELETE takes an endpoint too. An unvalidated one there is a different
    // shape of the same mistake: a string that reaches a database query.
    const refinements = ROUTE.match(/\.refine\(isAllowedPushEndpoint/g) ?? [];
    expect(refinements.length).toBe(2);
  });

  it("does not accept a bare URL string anywhere", () => {
    // `z.string().url()` on its own is what the route used to do, and it is
    // exactly as happy with http://169.254.169.254/ as with FCM.
    const bare = ROUTE.match(/z\.string\(\)\.url\(\)\.max\(512\)(?!\s*\.refine)/g);
    expect(bare, "an endpoint field is parsed but not whitelisted").toBeNull();
  });
});

describe("the route is throttled on every verb that writes", () => {
  it("checks the limiter in POST and DELETE", () => {
    for (const verb of ["POST", "DELETE"]) {
      // POST is wrapped for A02 (`answerSessionUnavailable(handlePOST)`).
      const start = Math.max(
        ROUTE.indexOf(`export async function ${verb}(`),
        ROUTE.indexOf(`async function handle${verb}(`),
      );
      expect(start, verb).toBeGreaterThan(-1);
      const body = ROUTE.slice(start, start + 400);
      expect(body, verb).toContain("throttled(req)");
    }
  });

  it("keys the limiter per route, not globally", () => {
    // A shared key would let a device syncing hard lock itself out of its own
    // notifications, which is a bug that looks like a broken feature.
    expect(ROUTE).toContain("`push:${clientKeyFromHeaders(req.headers)}`");
  });
});

describe("an anonymous replay cannot un-own a subscription", () => {
  // W5: the storage half of `saveSubscription` moved to `pushBackend.ts`, the
  // same cut V2 gave `sharing.ts` (a `PushBackend` interface, no Drizzle in
  // `push.ts` itself). The SQL text this test watches moved with it — the
  // `ON DUPLICATE KEY UPDATE` is now inside `drizzlePushBackend`'s
  // `upsertSubscription`. The property is unchanged: an incoming `null`
  // userId never overwrites a stored, non-null owner.
  it("coalesces userId on duplicate key instead of overwriting it", () => {
    const start = PUSH_BACKEND.indexOf("async upsertSubscription");
    const body = PUSH_BACKEND.slice(start, PUSH_BACKEND.indexOf("\n    },", start));
    const update = body.slice(body.indexOf("onDuplicateKeyUpdate"));
    expect(update).toContain("coalesce(");
    // The bug, spelled out: a plain assignment here is what let an anonymous
    // POST carrying a known endpoint null out that row's owner — and a
    // subscription with a null userId is one A5's account deletion can never
    // find again.
    expect(update).not.toMatch(/userId:\s*input\.userId/);
  });

  it("still writes the userId on the initial insert", () => {
    // Coalescing on update must not be mistaken for "never store the owner".
    const start = PUSH_BACKEND.indexOf("async upsertSubscription");
    const values = PUSH_BACKEND.slice(start, PUSH_BACKEND.indexOf("onDuplicateKeyUpdate", start));
    expect(values).toContain("userId: input.userId");
  });
});

// ---------------------------------------------------------------------------
// PR-5b — two device-scheduled categories
// ---------------------------------------------------------------------------

describe("the route schedules only what the device may schedule", () => {
  it("never lets a client name the category", () => {
    // The body carries two named fields — `reminders` and `consejos` — rather
    // than a `{category, times}` list. A client that could name a category
    // could enqueue `avisos` for one device, or `mimos` for itself, and the
    // send-time opt-in check would happily let both through.
    const calls = ROUTE.match(/scheduleReminders\([^)]*\)/gs) ?? [];
    expect(calls.length).toBe(2);
    // W5: the route constructs a `PushBackend` (`backend`) instead of passing
    // `database` straight through — the same wiring change V2 made in
    // `/api/v1/sharing`. The property this pins is unchanged: the category is
    // always a fixed literal, never something the client's body named.
    expect(ROUTE).toContain('scheduleReminders(backend, endpoint, "recordatorios"');
    expect(ROUTE).toContain('scheduleReminders(backend, endpoint, "consejos"');
    expect(ROUTE).not.toMatch(/scheduleReminders\([^)]*(category|parsed\.data\.category)/s);
  });

  it("bounds both schedules, not just the one that existed first", () => {
    // An unbounded list is how one request enqueues a year of pokes.
    const post = ROUTE.slice(ROUTE.indexOf("async function handlePOST("));
    for (const field of ["reminders", "consejos"]) {
      expect(post, field).toContain(`bounded(${field})`);
    }
    expect(post).toContain("MAX_SCHEDULE_AHEAD_MS");
  });

  it("leaves a category alone when its field is absent", () => {
    // Load-bearing: `refreshWeeklyTips` posts `consejos` and no `reminders`
    // precisely so that topping up the tips on every app open cannot cancel
    // the K8 companion control reminder, which is scheduled from data that
    // call site does not have.
    const post = ROUTE.slice(ROUTE.indexOf("async function handlePOST("));
    expect(post).toMatch(/if \(reminders\) \{/);
    expect(post).toMatch(/if \(consejos\) \{/);
  });
});

describe("the poke still carries no body", () => {
  it("sends headers only, on every path", () => {
    // B5's whole architecture: the server pokes, the service worker writes the
    // words. A `body:` here would mean this table starts carrying text, and
    // the next feature would put a name in it.
    const sender = PUSH_SERVER.slice(PUSH_SERVER.indexOf("export const fetchSender"));
    expect(sender).toContain("headers: vapidHeaders(");
    expect(sender).not.toMatch(/body:/);
  });

  it("schedules a cheer poke without recording what it is about", () => {
    const start = PUSH_SERVER.indexOf("export async function scheduleCheerPoke");
    expect(start).toBeGreaterThan(-1);
    const body = PUSH_SERVER.slice(start);
    // An endpoint, a category and a time. No cheer id, no sender, no text.
    expect(body).not.toMatch(/cheerId|fromUserId|text/);
  });
});

// Owner acceptance — "Probar avisos" (`/api/v1/push/test`).
const TEST_ROUTE = readFileSync(
  join(process.cwd(), "app", "api", "v1", "push", "test", "route.ts"),
  "utf8",
);

describe("the test-poke route cannot be aimed at somebody else's phone", () => {
  it("whitelists the endpoint like the subscribe route", () => {
    expect(TEST_ROUTE).toContain(".refine(isAllowedPushEndpoint");
  });

  it("requires a session and refuses another account's data", () => {
    const post = TEST_ROUTE.slice(TEST_ROUTE.indexOf("async function handlePOST("));
    expect(post.indexOf("getSession()")).toBeGreaterThan(-1);
    expect(post).toContain("refuseOtherAccount(req, userId)");
    expect(post).toContain("refuseCrossSite(req)");
  });

  it("checks ownership before scheduling the delayed form", () => {
    const post = TEST_ROUTE.slice(TEST_ROUTE.indexOf("async function handlePOST("));
    expect(post.indexOf("subscriptionEndpointsOf(userId)")).toBeLessThan(post.indexOf("after("));
  });

  it("is throttled per account, tighter than the subscribe route", () => {
    expect(TEST_ROUTE).toContain("isRateLimited(`push-test:${userId}`");
    expect(TEST_ROUTE).toMatch(/TEST_LIMIT_PER_MINUTE = [1-5];/);
  });

  it("sends no body: the service worker writes the words", () => {
    expect(TEST_ROUTE).not.toMatch(/title|body:\s*JSON/);
  });
});

// `pushsubscriptionchange` — `/api/v1/push/rotate`, called by the service worker.
const ROTATE_ROUTE = readFileSync(
  join(process.cwd(), "app", "api", "v1", "push", "rotate", "route.ts"),
  "utf8",
);

describe("the rotate route cannot be used to plant or hijack a subscription", () => {
  it("whitelists BOTH endpoint fields through one refined field", () => {
    // Old endpoint: a database key. New endpoint: stored, then fetched by our
    // own server on a schedule (SSRF if unchecked).
    expect(ROTATE_ROUTE.match(/\.refine\(isAllowedPushEndpoint/g)?.length).toBe(1);
    expect(ROTATE_ROUTE).toMatch(/oldEndpoint:\s*endpointField/);
    expect(ROTATE_ROUTE).toMatch(/\bendpoint:\s*endpointField/);
    // No second, unrefined URL field.
    expect(ROTATE_ROUTE.match(/\.url\(\)/g)?.length).toBe(1);
  });

  it("takes exactly three fields, strictly, and nothing that names an owner or a category", () => {
    expect(ROTATE_ROUTE.match(/\.strict\(\)/g)?.length).toBe(2);
    const schema = ROTATE_ROUTE.slice(
      ROTATE_ROUTE.indexOf("const RotateSchema"),
      ROTATE_ROUTE.indexOf("function unavailable"),
    );
    expect(schema).not.toMatch(/userId|categories|reminders|consejos/);
    // Owner and opt-ins come from the stored row, never from the request.
    expect(ROTATE_ROUTE).not.toMatch(/getSession\s*\(|session\.user/);
  });

  it("refuses cross-site requests before reading the body", () => {
    const post = ROTATE_ROUTE.slice(ROTATE_ROUTE.indexOf("export async function POST("));
    expect(post).toContain("refuseCrossSite(req)");
    expect(post.indexOf("refuseCrossSite(req)")).toBeLessThan(post.indexOf("req.json()"));
  });

  it("is throttled, on a key of its own, before touching the database", () => {
    const post = ROTATE_ROUTE.slice(ROTATE_ROUTE.indexOf("export async function POST("));
    expect(post).toContain("isRateLimited(`push-rotate:${clientKeyFromHeaders(req.headers)}`)");
    expect(post.indexOf("isRateLimited(")).toBeLessThan(post.indexOf("dbOrNull()"));
  });

  it("404s when push is unconfigured, and never caches", () => {
    const post = ROTATE_ROUTE.slice(ROTATE_ROUTE.indexOf("export async function POST("));
    expect(post.indexOf("isPushConfigured()")).toBeLessThan(post.indexOf("refuseCrossSite(req)"));
    expect(ROTATE_ROUTE).toContain("status: 404");
    expect(ROTATE_ROUTE).toContain('"Cache-Control": "no-store"');
    // Every response carries the headers, not just the happy path.
    expect(ROTATE_ROUTE.match(/headers: HEADERS/g)?.length).toBeGreaterThanOrEqual(5);
  });

  it("is covered by the service worker's never-cache rule", () => {
    const SW = readFileSync(join(process.cwd(), "app", "sw.ts"), "utf8");
    const start = SW.indexOf("export const SESSION_BEARING_API");
    const pattern = SW.slice(start, SW.indexOf(";", start));
    expect(pattern).toContain("|push|");
    expect(SW).toContain("/api/v1/push/rotate");
  });
});

describe("the subscribe body stays times-only (device-half features add no field)", () => {
  it("is strict and names exactly the five known fields", () => {
    const start = ROUTE.indexOf("const SubscriptionSchema");
    const schema = ROUTE.slice(start, ROUTE.indexOf("const UnsubscribeSchema"));
    expect(schema.trimEnd().endsWith(".strict();")).toBe(true);
    const fields = [...schema.matchAll(/^ {4}(\w+): /gm)].map((m) => m[1]);
    expect(fields).toEqual(["endpoint", "keys", "categories", "reminders", "consejos"]);
  });

  it("has no lapse, week or due-date field: the 14-day nudge and companion turnover send only epoch times", () => {
    const start = ROUTE.indexOf("const SubscriptionSchema");
    const schema = ROUTE.slice(start, ROUTE.indexOf("const UnsubscribeSchema"));
    expect(schema).not.toMatch(/lapse|lastOpen|dueDate|week\w*:/i);
  });
});
