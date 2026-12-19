import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MySqlDialect } from "drizzle-orm/mysql-core";

// Wave 0 item 0.7 (A19) — support acts on an invitation by its public id,
// never its code; extending matches unused AND unrevoked in the UPDATE itself,
// checks the affected rows before reporting success or auditing, never clears
// `revokedAt` and never shortens a live invitation.

interface Row { publicId: string; expiresAt: Date; acceptedAt: Date | null; revokedAt: Date | null }
const state = vi.hoisted(() => ({
  rows: [] as Row[],
  audits: [] as { action: string; meta: unknown }[],
  schemaBehind: false,
}));

const dialect = new MySqlDialect();
const fakeDb: Record<string, unknown> = {
  // PR 188: the change and its audit row are one transaction; a throw rolls
  // both back.
  transaction: async (work: (tx: unknown) => Promise<unknown>) => {
    const rows = state.rows.map((item) => ({ ...item }));
    const audits = [...state.audits];
    try {
      return await work(fakeDb);
    } catch (error) {
      state.rows = rows;
      state.audits = audits;
      throw error;
    }
  },
  update: () => ({
    set: (fields: Record<string, unknown>) => ({
      where: async (clause: unknown) => {
        if (state.schemaBehind) throw Object.assign(new Error("Failed query"), { cause: { errno: 1054 } });
        const { sql, params } = dialect.sqlToQuery(clause as never);
        const matches = state.rows.filter((row) => row.publicId === params[0]
          && (!sql.includes("`acceptedAt` is null") || row.acceptedAt === null)
          && (!sql.includes("`revokedAt` is null") || row.revokedAt === null));
        for (const row of matches) {
          if ("revokedAt" in fields) row.revokedAt = fields.revokedAt as Date;
          if ("expiresAt" in fields) {
            // The real statement is GREATEST(expiresAt, now + 7 days).
            expect(dialect.sqlToQuery(fields.expiresAt as never).sql).toContain("greatest(");
            const extended = new Date(Date.now() + 7 * 86_400_000);
            row.expiresAt = row.expiresAt > extended ? row.expiresAt : extended;
          }
        }
        return [{ affectedRows: matches.length }];
      },
    }),
  }),
};

vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("404"); } }));
vi.mock("@/lib/server/admin", () => ({
  requireAdmin: async () => ({ id: "admin-1" }),
  adminDb: () => fakeDb,
  recordAudit: async (_db: unknown, entry: { action: string; meta: unknown }) => { state.audits.push(entry); },
}));

import { extendInvite, revokeInvite } from "./actions";
import { AdminUserActions } from "@/components/admin/AdminUserActions";

const ID = "0123456789abcdef01234567";
const form = (inviteId: string) => { const data = new FormData(); data.set("inviteId", inviteId); return data; };
const row = (overrides: Partial<Row> = {}): Row => ({ publicId: ID, expiresAt: new Date(Date.now() - 1000), acceptedAt: null, revokedAt: null, ...overrides });

beforeEach(() => { state.rows = []; state.audits = []; state.schemaBehind = false; });

describe("0.7 — extending an invitation", () => {
  it("refuses a revoked invitation and it stays revoked; no audit row", async () => {
    const revokedAt = new Date(1);
    state.rows.push(row({ revokedAt }));
    expect(await extendInvite({}, form(ID))).toMatchObject({ error: expect.stringContaining("No se puede extender") });
    expect(state.rows[0]!.revokedAt).toBe(revokedAt);
    expect(state.audits).toEqual([]);
  });

  it("refuses a used invitation", async () => {
    state.rows.push(row({ acceptedAt: new Date(1) }));
    expect(await extendInvite({}, form(ID))).toHaveProperty("error");
    expect(state.audits).toEqual([]);
  });

  it("opposite: extends an expired, unused one and audits the id, not a code", async () => {
    state.rows.push(row());
    expect(await extendInvite({}, form(ID))).toHaveProperty("ok");
    expect(state.rows[0]!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * 86_400_000);
    expect(state.audits).toEqual([{ actorUserId: "admin-1", action: "invite_extended", meta: { inviteId: ID, days: 7 } }]);
  });

  it("never shortens a live invitation that has more than 7 days left", async () => {
    const later = new Date(Date.now() + 13 * 86_400_000);
    state.rows.push(row({ expiresAt: later }));
    await extendInvite({}, form(ID));
    expect(state.rows[0]!.expiresAt).toEqual(later);
  });

  it("refuses a code where an id is expected", async () => {
    expect(await extendInvite({}, form("ABCD234567"))).toEqual({ error: "Invitación inválida." });
  });

  it("before migration 0019: a calm error, no crash, no audit", async () => {
    state.schemaBehind = true;
    expect(await extendInvite({}, form(ID))).toEqual({ error: "Invitaciones no disponibles por ahora." });
    expect(await revokeInvite({}, form(ID))).toEqual({ error: "Invitaciones no disponibles por ahora." });
    expect(state.audits).toEqual([]);
  });
});

describe("0.7 — revoking an invitation from support", () => {
  it("revokes by id and audits the id", async () => {
    state.rows.push(row({ expiresAt: new Date(Date.now() + 86_400_000) }));
    expect(await revokeInvite({}, form(ID))).toHaveProperty("ok");
    expect(state.rows[0]!.revokedAt).not.toBeNull();
    expect(state.audits[0]).toMatchObject({ action: "invite_revoked", meta: { inviteId: ID } });
  });
});

describe("0.7 — no invitation code anywhere support can see", () => {
  it("the rendered invite forms carry the id only", () => {
    const html = renderToStaticMarkup(createElement(AdminUserActions, { kind: "invite", inviteId: ID }));
    expect(html).toContain(`name="inviteId" value="${ID}"`);
    expect(html).not.toContain('name="code"');
  });

  it("the page, the forms and the actions never read or send a code", () => {
    const page = readFileSync(join(process.cwd(), "app", "admin", "usuarios", "[id]", "page.tsx"), "utf8");
    const forms = readFileSync(join(process.cwd(), "components", "admin", "AdminUserActions.tsx"), "utf8");
    const actions = readFileSync(join(process.cwd(), "app", "admin", "actions.ts"), "utf8");
    const admin = readFileSync(join(process.cwd(), "lib", "server", "admin.ts"), "utf8");
    expect(page).not.toMatch(/invite\.code/);
    expect(forms).not.toMatch(/name="code"/);
    expect(actions).not.toMatch(/invites\.code\b/);
    expect(actions).not.toMatch(/meta: \{ code/);
    expect(admin).not.toMatch(/code: invites\.code/);
  });
});
