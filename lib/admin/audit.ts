// BUILD-PLAN A7 — the vocabulary of audited admin actions.
//
// Pure and dependency-free so it can be asserted in a unit test without
// dragging `lib/server/*` (and therefore next-auth) into the test runner.
// `lib/server/admin.ts` re-exports it, so callers still import one thing.

/**
 * Every mutating admin action. Adding one is a decision, not a detail:
 * ARCHITECTURE.md §9 requires each to write an `adminAudit` row, and a test
 * pins this list so a new action cannot appear without someone noticing.
 */
export const ADMIN_ACTIONS = [
  "user_viewed",
  "user_deleted",
  "invite_revoked",
  "invite_extended",
  // K20. Deciding what the app publishes is an editorial act performed on
  // somebody else's words, so it is audited like any other admin action.
  "question_approved",
  "question_rejected",
  // I5/U1. Flipping a flag changes what production does for everyone, with no
  // deploy and no commit to point at afterwards. The audit row is the only
  // record that it happened, which makes it the reason `setFlag` writes both
  // or neither.
  "flag_changed",
  // I1/U6 — the support console's four repairs. Each one acts on somebody
  // else's account at their request over WhatsApp, which is exactly the kind
  // of access that needs a name attached to it afterwards.
  "member_revoked",
  "device_removed",
  "sessions_revoked",
  "resync_forced",
  "record_restored",
  // U9. Every AI draft attempt is audited, successful or not, because the
  // audit row IS the cost-control counter (`AI_DRAFT_DAILY_CAP`), not just a
  // record after the fact — see `lib/server/aiDraft.ts`.
  "draft_generated",
] as const;

export type AdminAction = (typeof ADMIN_ACTIONS)[number];

// ---------------------------------------------------------------------------
// The shape of `meta` (August 2026 review follow-up)
// ---------------------------------------------------------------------------
//
// `adminAudit` is the one table A5's deletion deliberately retains, which makes
// it the one place where a careless `meta: { ... }` outlives the user it
// describes. It was free-form json: nothing stopped a future action from
// putting an email, a symptom count or a note excerpt in there, and nothing
// would have failed.
//
// So the vocabulary of actions now comes with a vocabulary of payloads, in the
// same shape E1 uses for companion fields: an allowed list, a forbidden list,
// and a test that asserts both against the source rather than against a comment.

import "../zodJitless.ts";
import { z } from "zod";

/** How many rows deletion removed, per table — metadata about the deletion. */
const DeletionCountsSchema = z.record(z.string(), z.number().int().min(0));

/**
 * What each action may record. `.strict()` everywhere: an unexpected key is a
 * rejected write, not a stored surprise.
 */
export const AUDIT_META_SCHEMAS = {
  // Reading a user's support page records who looked, not what they saw.
  user_viewed: z.object({}).strict(),
  user_deleted: z.object({ counts: DeletionCountsSchema }).strict(),
  // 0.7 (A19): the invitation's public id, never its code. Rows written before
  // 0.7 hold `{ code }`; they are not rewritten here (an owner decision), and
  // `recentAudit` never hands their `meta` to the support console
  // (CODE_BEARING_AUDIT_ACTIONS).
  invite_revoked: z.object({ inviteId: z.string().regex(/^[0-9a-f]{24}$/) }).strict(),
  invite_extended: z
    .object({ inviteId: z.string().regex(/^[0-9a-f]{24}$/), days: z.number().int().positive() })
    .strict(),
  // K20: the question's id and nothing else. Not the question text, not the
  // answer, not who asked — the row itself holds all three, and copying any of
  // them here would put user-written words in the one table deletion keeps.
  question_approved: z.object({ questionId: z.string().min(1).max(64) }).strict(),
  question_rejected: z.object({ questionId: z.string().min(1).max(64) }).strict(),
  // I5/U1: which flag, and what it became. Nothing else — the key is one of
  // `FLAG_KEYS` and the value is a boolean, so this row can never carry a
  // user's anything. Typed as a plain string rather than an enum of the flag
  // keys so that this module stays dependency-free (`lib/flags/keys.ts` is
  // pure, but the audit vocabulary predates it and importing one pure module
  // into another to narrow a 64-char string buys nothing a test does not).
  flag_changed: z
    .object({ key: z.string().min(1).max(64), value: z.boolean() })
    .strict(),

  // I1/U6. Ids and a store name — never a record's contents, and never the
  // push endpoint, which is a bearer secret (see lib/server/support.ts).
  member_revoked: z
    .object({
      pregnancyId: z.string().min(1).max(64),
      memberUserId: z.string().min(1).max(255),
    })
    .strict(),
  device_removed: z.object({ subscriptionId: z.string().min(1).max(64) }).strict(),
  // Nothing to record beyond who did it to whom, which the row already holds.
  sessions_revoked: z.object({}).strict(),
  resync_forced: z.object({}).strict(),
  // The store is a category ("weightEntries"), not content — the panel already
  // says "Peso: 37 registros". The record id is opaque.
  record_restored: z
    .object({
      store: z.string().min(1).max(64),
      recordId: z.string().min(1).max(128),
    })
    .strict(),
  // U9: the question id and nothing else — never the question text, never the
  // generated draft. Same rule as `question_approved`/`question_rejected`
  // above: this is the table deletion retains.
  draft_generated: z.object({ questionId: z.string().min(1).max(64) }).strict(),
} as const satisfies Record<AdminAction, z.ZodType>;

/**
 * 0.7: the two actions whose rows written BEFORE 0.7 carry an invitation code
 * in `meta`. Their `meta` is never read back for the support console.
 */
export const CODE_BEARING_AUDIT_ACTIONS: readonly AdminAction[] = ["invite_revoked", "invite_extended"];

/** The `meta` support may read for an audit row: none for the code-bearing actions. */
export function readableAuditMeta(action: string, meta: unknown): unknown {
  return (CODE_BEARING_AUDIT_ACTIONS as readonly string[]).includes(action) ? null : meta;
}

/**
 * Keys that must never appear in an audit payload, whatever the action.
 *
 * The admin panel cannot read health content (A7), so none of these *can* be
 * populated today. The list exists for the same reason
 * `FORBIDDEN_COMPANION_FIELDS` does: it makes the next person's mistake a
 * failing test instead of a permanent row.
 */
export const FORBIDDEN_AUDIT_META_FIELDS = [
  "payload",
  "note",
  "notes",
  "photo",
  "symptom",
  "symptoms",
  "week",
  "dueDate",
  "lmpDate",
  "email",
  "phone",
  "name",
  "ip",
] as const;

export type AuditMeta<A extends AdminAction> = z.infer<(typeof AUDIT_META_SCHEMAS)[A]>;

/**
 * Validate a payload for an action.
 *
 * Throws rather than dropping the row: every mutating action must be audited
 * (§9), so "the audit failed" may not become "the audit is missing". Callers
 * build `meta` from literals, so a throw here is a programming error caught by
 * a test, not a runtime surprise for an administrator.
 */
export function parseAuditMeta(
  action: AdminAction,
  meta: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const result = AUDIT_META_SCHEMAS[action].safeParse(meta ?? {});
  if (!result.success) {
    throw new Error(
      `adminAudit.meta inválido para "${action}": ${result.error.issues
        .map((issue) => `${issue.path.join(".") || "(raíz)"} ${issue.message}`)
        .join("; ")}`,
    );
  }
  return result.data as Record<string, unknown>;
}
