import { describe, expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/mysql2";
import type { Connection } from "mysql2/promise";
import { schema } from "./schema";
import { dbOrNull } from "./db";
import { revalidatePath } from "next/cache";
import * as actions from "@/app/admin/actions";

vi.mock("./db", () => ({
  dbOrNull: vi.fn(),
  db: () => dbOrNull(),
  isDatabaseConfigured: () => true,
}));
vi.mock("./auth", () => ({
  getSession: async () => ({ user: { id: "actor" } }),
  isAuthAvailable: () => true,
}));
vi.mock("./account", () => ({}));
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("404"); } }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

// ARCHITECTURE.md §9, asserted rather than promised.
//
// "Admin sees metadata, never health content. `sync_records.payload` is not
// rendered anywhere in the panel — not for support, not for debugging. The
// panel can say '37 registros de síntomas'; it cannot say what they are."
//
// `lib/server/admin.ts` has claimed since A7 that "`admin.test.ts` fails the
// build if the word appears anywhere under `app/admin` or in this module".
// K14 found that `admin.test.ts` did not exist. The comment was the only thing
// enforcing the rule, and a comment enforces nothing.
//
// Why a source scan and not a behavioural test: the property is about what the
// panel *can* do, not what one page did on one render. A query that selects
// `payload` and then happens not to print it still puts a user's journal notes
// in a server response and one `JSON.stringify` away from a log line. The only
// version of this rule worth having is "the identifier does not appear", and
// that is a question about source text.

const ADMIN_MODULE = join(process.cwd(), "lib", "server", "admin.ts");
// K16 added a second server module behind the panel. It is on this list from
// the day it was written, which is the only time adding it is free.
const METRICS_MODULE = join(process.cwd(), "lib", "server", "adminMetrics.ts");
// K15 and D4 added two more modules read by the panel. Same rule, same day.
const CLICKS_MODULE = join(process.cwd(), "lib", "server", "placementClicks.ts");
const CONTENT_MODULE = join(process.cwd(), "lib", "server", "contentDebt.ts");
// I1/U6 added a fifth. Same rule, same day — the convention K16 set is that a
// new server module behind the panel joins this list when it is written, which
// is the only moment adding it is free. It matters more here than for the
// others: this is the module that can clear a tombstone, so "it may not read
// one" is the assertion that keeps restore an un-delete rather than a peek.
const SUPPORT_MODULE = join(process.cwd(), "lib", "server", "support.ts");
const ADMIN_ROUTES = join(process.cwd(), "app", "admin");

/** The server modules behind the panel. They are what is gated, not a gate. */
const SERVER_MODULES = [
  ADMIN_MODULE,
  METRICS_MODULE,
  CLICKS_MODULE,
  CONTENT_MODULE,
  SUPPORT_MODULE,
];

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...filesUnder(full));
    else if (/\.(ts|tsx)$/.test(entry)) out.push(full);
  }
  return out;
}

/** Strip comments so the prose above a rule cannot satisfy or violate it. */
function code(path: string): string {
  return readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

const ADMIN_SOURCES = [...SERVER_MODULES, ...filesUnder(ADMIN_ROUTES)];

describe("the admin panel cannot reach health content", () => {
  it("scans a real, non-empty set of admin sources", () => {
    // Guards the guard: a rename that emptied this list would turn every
    // assertion below into a vacuous pass.
    expect(ADMIN_SOURCES.length).toBeGreaterThanOrEqual(5);
    expect(ADMIN_SOURCES.some((p) => p.endsWith("admin.ts"))).toBe(true);
    expect(ADMIN_SOURCES.some((p) => p.endsWith("adminMetrics.ts"))).toBe(true);
    expect(ADMIN_SOURCES.some((p) => p.endsWith("placementClicks.ts"))).toBe(true);
    expect(ADMIN_SOURCES.some((p) => p.endsWith("contentDebt.ts"))).toBe(true);
    expect(ADMIN_SOURCES.some((p) => p.endsWith("support.ts"))).toBe(true);
    expect(ADMIN_SOURCES.some((p) => p.endsWith("page.tsx"))).toBe(true);
  });

  it("never names `payload` anywhere in the panel or its module", () => {
    for (const path of ADMIN_SOURCES) {
      expect(code(path), path).not.toMatch(/\bpayload\b/);
    }
  });

  it("never names a photo object, which /admin may not reach at all", () => {
    // ARCHITECTURE.md §4.4: "/admin cannot reach a photo at all, asserted
    // against the admin source by test." This is that test.
    for (const path of ADMIN_SOURCES) {
      const source = code(path);
      expect(source, path).not.toMatch(/\bphotoBlobs\b/);
      expect(source, path).not.toMatch(/\bdownloadUrl\b/);
      expect(source, path).not.toMatch(/\bobjectKey\b/i);
    }
  });

  it("never names the tables that carry a companion's shared values", () => {
    // K2/K3 put real numbers — a weight, a kick count — into
    // `companionSnapshots`. They are health content wherever they are stored.
    for (const path of ADMIN_SOURCES) {
      const source = code(path);
      expect(source, path).not.toMatch(/\bcompanionSnapshots\b/);
      expect(source, path).not.toMatch(/\bweightGrams\b/);
      expect(source, path).not.toMatch(/\bkickCount\b/);
    }
  });

  it("gates every admin surface behind requireAdmin", () => {
    // A 404 for a non-admin (§9) is only true if something checks. Each page
    // and the actions module must call it; the layout alone is not enough,
    // because a route segment can be rendered without its parent layout's
    // work being awaited in the same request.
    for (const path of ADMIN_SOURCES) {
      // The server modules are the thing being gated, not a gate.
      if (SERVER_MODULES.includes(path)) continue;
      expect(code(path), path).toContain("requireAdmin");
    }
  });
});

// Exercise the actions, role read, storage adapters and audit validator over a
// synthetic MySQL driver. The disposable-DB suite checks durable row contents.
const repairs = [
  ["revokeInvite", "invite_revoked"],
  ["extendInvite", "invite_extended"],
  ["answerQuestion", "question_approved"],
  ["declineQuestion", "question_rejected"],
  ["supportRevokeMembership", "member_revoked"],
  ["supportRemoveDevice", "device_removed"],
  ["supportRevokeSessions", "sessions_revoked"],
  ["supportForceResync", "resync_forced"],
  ["supportRestoreRecord", "record_restored"],
] as const;

function actionFixture(fail?: "change" | "audit" | "authorization") {
  const events: string[] = [];
  const entries: unknown[][] = [];
  const form = new FormData();
  const answer = "Una respuesta de prueba con suficiente texto para la validación.";
  for (const [key, value] of Object.entries({
    // 0.7 (A19): support names an invitation by its public id, never a code.
    inviteId: "0123456789abcdef01234567", userId: "target", id: "membership", questionId: "question", answer,
    subscriptionId: "device", store: "weightEntries", recordId: "record",
  })) form.set(key, value);

  const client = {
    async query({ sql }: { sql: string }, params: unknown[] = []) {
      if (sql.startsWith("select")) {
        if (sql.includes("from `users`")) {
          events.push("authorize");
          return [[["actor", "actor@example.test", fail === "authorization" ? "user" : "admin"]], []];
        }
        if (sql.includes("from `pregnancyMembers`")) return [[["membership", "pregnancy", "target"]], []];
        return [[["id"]], []];
      }
      const step = sql.startsWith("insert into `adminAudit`") ? "audit"
        : /^(update|delete)/.test(sql) ? "change" : sql;
      events.push(step);
      if (step === fail) throw new Error("synthetic database failure");
      if (step === "audit") entries.push(params);
      return [{ affectedRows: 1 }, []];
    },
  };
  const database = drizzle(client as unknown as Connection, { schema, mode: "default" });
  vi.mocked(dbOrNull).mockReturnValue(database);
  vi.mocked(revalidatePath).mockImplementation(() => { events.push("revalidate"); });
  return { events, entries, form, answer };
}

describe.each(repairs)("%s", (name, action) => {
  it("commits one change and one metadata-only audit before revalidation", async () => {
    const { events, entries, form, answer } = actionFixture();
    expect((await actions[name]({}, form)).ok).toBeTruthy();
    expect(events).toEqual(["authorize", "begin", "change", "audit", "commit", "revalidate"]);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual(expect.arrayContaining(["actor", action]));
    expect(JSON.stringify(entries)).not.toContain(answer);
  });

  it.each(["change", "audit"] as const)("rolls back a failing %s and returns a safe error", async (failure) => {
    const { events, entries, form } = actionFixture(failure);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const result = await actions[name]({}, form);
      expect(result.error).toBeTruthy();
      expect(result.error).not.toContain("synthetic");
      expect(log.mock.calls).toEqual([[JSON.stringify({ action, errorClass: "DrizzleQueryError" })]]);
    } finally {
      log.mockRestore();
    }
    expect(events).toEqual(["authorize", "begin", "change", ...(failure === "audit" ? ["audit"] : []), "rollback"]);
    expect(entries).toEqual([]);
  });

  it("propagates a non-admin 404 before starting the transaction", async () => {
    const { events, form } = actionFixture("authorization");
    await expect(actions[name]({}, form)).rejects.toThrow("404");
    expect(events).toEqual(["authorize"]);
  });
});
