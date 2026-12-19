"use server";

import { revalidatePath } from "next/cache";
import { notFound } from "next/navigation";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "@/lib/server/db";
import { adminDb, recordAudit, requireAdmin } from "@/lib/server/admin";
import {
  forceResync,
  removeDevice,
  restoreRecord,
  revokeAllSessions,
  revokeMembership,
} from "@/lib/server/support";
import { drizzleSupportBackend } from "@/lib/server/supportBackend";
import { deleteAccountData, drizzleAccountExecutor } from "@/lib/server/account";
import { invites } from "@/lib/server/schema";
import { isSchemaBehindError } from "@/lib/server/sharingBackend";
import { approveQuestion, rejectQuestion } from "@/lib/server/questions";
import { drizzleQuestionsBackend } from "@/lib/server/questionsBackend";
import {
  ANSWER_MAX,
  ANSWER_MIN,
  answerSchema,
} from "@/lib/community/questions";

// BUILD-PLAN A7 — mutating admin actions.
//
// Each one does the same four things in the same order, and the order is the
// point: authorise (404 for anyone else), validate, act, audit. The audit
// write is not optional and not conditional — ARCHITECTURE.md §9 makes it the
// thing that justifies the access existing at all.
//
// Every action re-authorises. A server action is a POST endpoint like any
// other: it does not inherit the layout's guard just because the user reached
// it from a rendered page.

const UserIdSchema = z.object({ userId: z.string().min(1).max(255) }).strict();
// 0.7 (A19): support names an invitation by its public id, never by its code.
const InviteSchema = z.object({ inviteId: z.string().regex(/^[0-9a-f]{24}$/) }).strict();

export interface AdminActionState {
  error?: string;
  ok?: string;
}

/** 0.7: what support sees when migration 0019 has not run yet. */
const INVITES_UNAVAILABLE = "Invitaciones no disponibles por ahora.";

/** MySQL UPDATE: rows matched (mysql2 connects with CLIENT_FOUND_ROWS). */
function affectedRows(result: unknown): number {
  const header = Array.isArray(result) ? result[0] : result;
  const rows = (header as { affectedRows?: number } | undefined)?.affectedRows;
  return typeof rows === "number" ? rows : 0;
}

/**
 * 0.7 invite UPDATE inside PR 188's audited transaction: before migration
 * 0019 there is no public id to act on, so support gets the plain message
 * (correction 14) instead of the generic failure.
 */
async function inviteUpdate(run: () => Promise<unknown>): Promise<number> {
  try {
    return affectedRows(await run());
  } catch (error) {
    if (isSchemaBehindError(error)) throw new ActionRefused(INVITES_UNAVAILABLE);
    throw error;
  }
}

type AdminTransaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type AuditEntry = Parameters<typeof recordAudit>[1];

class ActionRefused extends Error {}

// Call only after authorization and validation. A failure anywhere, including
// audit validation or commit, leaves revalidation to a later successful call.
async function auditedChange(
  database: Database,
  action: AuditEntry["action"],
  change: (tx: AdminTransaction) => Promise<Omit<AuditEntry, "action">>,
): Promise<AdminActionState | null> {
  try {
    await database.transaction(async (tx) => {
      const entry = await change(tx);
      await recordAudit(tx, { ...entry, action });
    });
    return null;
  } catch (error) {
    if (error instanceof ActionRefused) return { error: error.message };
    // Database messages and stacks may include statement parameters.
    const errorClass = error instanceof Error ? error.constructor.name : "UnknownError";
    console.log(JSON.stringify({ action, errorClass }));
    return { error: "No se pudo guardar el cambio. Volvé a intentarlo." };
  }
}

/** Extra days a repaired invite gets. Long enough to be useful once. */
const INVITE_EXTENSION_DAYS = 7;

/**
 * Support-requested account deletion.
 *
 * Reuses A5's `deleteAccountData` rather than re-implementing it, so there is
 * exactly one answer to "what does deletion remove" and the coverage test that
 * protects it (`TABLE_DISPOSITION`) protects this path too.
 */
export async function supportDeleteAccount(
  _previous: AdminActionState,
  formData: FormData,
): Promise<AdminActionState> {
  const actor = await requireAdmin();
  const database = adminDb();
  if (!database) notFound();

  const parsed = UserIdSchema.safeParse({ userId: formData.get("userId") });
  if (!parsed.success) return { error: "Pedido inválido." };

  const counts = await deleteAccountData(
    drizzleAccountExecutor(database),
    parsed.data.userId,
  );

  // The counts are metadata about the deletion, not content — how many rows
  // per table went, which is exactly what a support ticket needs to answer.
  await recordAudit(database, {
    actorUserId: actor.id,
    action: "user_deleted",
    targetUserId: parsed.data.userId,
    meta: { counts },
  });

  revalidatePath("/admin");
  return { ok: "Cuenta borrada. Queda registrado en la auditoría." };
}

export async function revokeInvite(
  _previous: AdminActionState,
  formData: FormData,
): Promise<AdminActionState> {
  const actor = await requireAdmin();
  const database = adminDb();
  if (!database) notFound();

  const parsed = InviteSchema.safeParse({ inviteId: formData.get("inviteId") });
  if (!parsed.success) return { error: "Invitación inválida." };

  const failure = await auditedChange(database, "invite_revoked", async (tx) => {
    // Checked inside the transaction, before the audit row is written.
    const changed = await inviteUpdate(() => tx
      .update(invites)
      .set({ revokedAt: new Date() })
      .where(
        and(eq(invites.publicId, parsed.data.inviteId), isNull(invites.revokedAt)),
      ));
    if (changed === 0) throw new ActionRefused("Esa invitación ya estaba anulada o no existe.");

    return {
      actorUserId: actor.id,
      meta: { inviteId: parsed.data.inviteId },
    };
  });
  if (failure) return failure;

  revalidatePath("/admin");
  return { ok: "Invitación anulada." };
}

/**
 * Repair an invite that expired before the person managed to use it.
 *
 * Extends rather than re-issues: the code is already in a WhatsApp message
 * somebody is looking at, and handing them a new one is how support tickets
 * turn into two support tickets.
 */
export async function extendInvite(
  _previous: AdminActionState,
  formData: FormData,
): Promise<AdminActionState> {
  const actor = await requireAdmin();
  const database = adminDb();
  if (!database) notFound();

  const parsed = InviteSchema.safeParse({ inviteId: formData.get("inviteId") });
  if (!parsed.success) return { error: "Invitación inválida." };

  const expiresAt = new Date(
    Date.now() + INVITE_EXTENSION_DAYS * 24 * 60 * 60 * 1000,
  );

  const failure = await auditedChange(database, "invite_extended", async (tx) => {
    // 0.7 (A19, correction 12): only an unused, unrevoked invitation, matched
    // in the UPDATE itself; `revokedAt` is never cleared (support cannot bring
    // back an invitation she revoked); and never shortened: a live invitation
    // with more than 7 days left keeps its date (GREATEST).
    const changed = await inviteUpdate(() => tx
      .update(invites)
      // sql.param with the column as encoder: the same UTC string the column
      // writes, not mysql2's local-time Date formatting.
      .set({ expiresAt: sql`greatest(${invites.expiresAt}, ${sql.param(expiresAt, invites.expiresAt)})` })
      .where(and(
        eq(invites.publicId, parsed.data.inviteId),
        isNull(invites.acceptedAt),
        isNull(invites.revokedAt),
      )));
    // Checked inside the transaction, BEFORE the audit row or any success.
    if (changed === 0) throw new ActionRefused("No se puede extender: la invitación fue anulada, ya se usó o no existe.");

    return {
      actorUserId: actor.id,
      meta: { inviteId: parsed.data.inviteId, days: INVITE_EXTENSION_DAYS },
    };
  });
  if (failure) return failure;

  revalidatePath("/admin");
  return { ok: `Invitación reactivada por ${INVITE_EXTENSION_DAYS} días.` };
}

// ---------------------------------------------------------------------------
// K20 — the two editorial decisions
// ---------------------------------------------------------------------------

const AnswerSchema = z
  .object({
    questionId: z.string().min(1).max(64),
    answer: answerSchema,
  })
  .strict();

const QuestionIdSchema = z
  .object({ questionId: z.string().min(1).max(64) })
  .strict();

/**
 * Publish a question, with its answer.
 *
 * One action, not two, because approval and the answer are one decision. A
 * separate "approve" button would create a window in which an approved row has
 * no answer — and the public query is one careless `filter` away from
 * publishing a bare question in that window. Writing them together means the
 * state never exists to get wrong.
 *
 * The audit row carries the question's id and nothing else: not the question,
 * not the answer. `adminAudit` is the table deletion keeps, and a user's words
 * must not survive there after her account is gone.
 */
export async function answerQuestion(
  _previous: AdminActionState,
  formData: FormData,
): Promise<AdminActionState> {
  const actor = await requireAdmin();
  const database = adminDb();
  if (!database) notFound();

  const parsed = AnswerSchema.safeParse({
    questionId: formData.get("questionId"),
    answer: formData.get("answer"),
  });
  if (!parsed.success) {
    return {
      error: `La respuesta tiene que tener entre ${ANSWER_MIN} y ${ANSWER_MAX} caracteres.`,
    };
  }

  const failure = await auditedChange(database, "question_approved", async (tx) => {
    const done = await approveQuestion(
      drizzleQuestionsBackend(tx),
      parsed.data.questionId,
      actor.id,
      parsed.data.answer,
    );
    if (!done) throw new ActionRefused("No encontramos esa pregunta.");

    return {
      actorUserId: actor.id,
      meta: { questionId: parsed.data.questionId },
    };
  });
  if (failure) return failure;

  revalidatePath("/admin/preguntas");
  return { ok: "Publicada." };
}

/**
 * Decline to publish.
 *
 * The row stays, unanswered, and the asker is told. A question that vanishes
 * silently reads as a bug and gets asked again — and "we are not answering
 * this here" is genuinely useful when the honest answer is "ask your doctor".
 */
export async function declineQuestion(
  _previous: AdminActionState,
  formData: FormData,
): Promise<AdminActionState> {
  const actor = await requireAdmin();
  const database = adminDb();
  if (!database) notFound();

  const parsed = QuestionIdSchema.safeParse({
    questionId: formData.get("questionId"),
  });
  if (!parsed.success) return { error: "Pedido inválido." };

  const failure = await auditedChange(database, "question_rejected", async (tx) => {
    const done = await rejectQuestion(
      drizzleQuestionsBackend(tx),
      parsed.data.questionId,
      actor.id,
    );
    if (!done) throw new ActionRefused("No encontramos esa pregunta.");

    return {
      actorUserId: actor.id,
      meta: { questionId: parsed.data.questionId },
    };
  });
  if (failure) return failure;

  revalidatePath("/admin/preguntas");
  return { ok: "No publicada." };
}

// ---------------------------------------------------------------------------
// BUILD-PLAN I1 / U6 — the five support repairs
// ---------------------------------------------------------------------------
//
// Same four steps in the same order as everything above — authorise, validate,
// act, audit — and the same reason for each: a server action is a POST
// endpoint that inherits nothing from the page somebody reached it from, and
// §9 makes the audit row the thing that justifies the access.
//
// Every one of these acts on a user id that comes from the FORM. That is safe
// only because `requireAdmin()` has already run and the actor comes from the
// session, never from the request — the id in the form says which account is
// being repaired, and the audit row records who repaired it.

const MembershipSchema = z.object({ id: z.string().min(1).max(64) }).strict();
const DeviceSchema = z
  .object({
    userId: z.string().min(1).max(255),
    subscriptionId: z.string().min(1).max(64),
  })
  .strict();
const RestoreSchema = z
  .object({
    userId: z.string().min(1).max(255),
    store: z.string().min(1).max(64),
    recordId: z.string().min(1).max(128),
  })
  .strict();

/** "Sacá a mi ex del embarazo." E1 makes this immediate — nothing is cached. */
export async function supportRevokeMembership(
  _previous: AdminActionState,
  formData: FormData,
): Promise<AdminActionState> {
  const actor = await requireAdmin();
  const database = adminDb();
  if (!database) notFound();

  const parsed = MembershipSchema.safeParse({ id: formData.get("id") });
  if (!parsed.success) return { error: "Pedido inválido." };

  const failure = await auditedChange(database, "member_revoked", async (tx) => {
    const revoked = await revokeMembership(drizzleSupportBackend(tx), parsed.data.id);
    if (!revoked) throw new ActionRefused("Esa membresía ya no existe.");

    return {
      actorUserId: actor.id,
      targetUserId: revoked.memberUserId,
      meta: {
        pregnancyId: revoked.pregnancyId,
        memberUserId: revoked.memberUserId,
      },
    };
  });
  if (failure) return failure;

  revalidatePath("/admin");
  return { ok: "Acceso cortado. Deja de ver todo ahora mismo." };
}

/** A lost phone: forget the device so it stops receiving notifications. */
export async function supportRemoveDevice(
  _previous: AdminActionState,
  formData: FormData,
): Promise<AdminActionState> {
  const actor = await requireAdmin();
  const database = adminDb();
  if (!database) notFound();

  const parsed = DeviceSchema.safeParse({
    userId: formData.get("userId"),
    subscriptionId: formData.get("subscriptionId"),
  });
  if (!parsed.success) return { error: "Pedido inválido." };

  const failure = await auditedChange(database, "device_removed", async (tx) => {
    const removed = await removeDevice(
      drizzleSupportBackend(tx),
      parsed.data.userId,
      parsed.data.subscriptionId,
    );
    if (!removed) throw new ActionRefused("Ese dispositivo ya no está.");

    return {
      actorUserId: actor.id,
      targetUserId: parsed.data.userId,
      meta: { subscriptionId: parsed.data.subscriptionId },
    };
  });
  if (failure) return failure;

  revalidatePath("/admin");
  return { ok: "Dispositivo quitado. No recibe más avisos." };
}

/** A stolen phone: end every session the account has open, everywhere. */
export async function supportRevokeSessions(
  _previous: AdminActionState,
  formData: FormData,
): Promise<AdminActionState> {
  const actor = await requireAdmin();
  const database = adminDb();
  if (!database) notFound();

  const parsed = UserIdSchema.safeParse({ userId: formData.get("userId") });
  if (!parsed.success) return { error: "Pedido inválido." };

  const failure = await auditedChange(database, "sessions_revoked", async (tx) => {
    await revokeAllSessions(drizzleSupportBackend(tx), parsed.data.userId);

    return {
      actorUserId: actor.id,
      targetUserId: parsed.data.userId,
    };
  });
  if (failure) return failure;

  revalidatePath("/admin");
  return {
    ok: "Se cerraron todas las sesiones. Puede volver a entrar con su contraseña.",
  };
}

/** "Perdí mis datos": tell every device to pull the whole account again. */
export async function supportForceResync(
  _previous: AdminActionState,
  formData: FormData,
): Promise<AdminActionState> {
  const actor = await requireAdmin();
  const database = adminDb();
  if (!database) notFound();

  const parsed = UserIdSchema.safeParse({ userId: formData.get("userId") });
  if (!parsed.success) return { error: "Pedido inválido." };

  const failure = await auditedChange(database, "resync_forced", async (tx) => {
    await forceResync(drizzleSupportBackend(tx), parsed.data.userId);

    return {
      actorUserId: actor.id,
      targetUserId: parsed.data.userId,
    };
  });
  if (failure) return failure;

  revalidatePath("/admin");
  return {
    ok: "Listo. Cada dispositivo vuelve a bajar todo en su próxima sincronización.",
  };
}

/**
 * Un-delete one record.
 *
 * What comes back is the record, not necessarily its contents: a delete drops
 * the body (`toPayload`, lib/sync/merge.ts), so this can only restore on a
 * device that still holds it locally. The screen says so; see
 * `restoreRecord` for why that is safe rather than destructive.
 */
export async function supportRestoreRecord(
  _previous: AdminActionState,
  formData: FormData,
): Promise<AdminActionState> {
  const actor = await requireAdmin();
  const database = adminDb();
  if (!database) notFound();

  const parsed = RestoreSchema.safeParse({
    userId: formData.get("userId"),
    store: formData.get("store"),
    recordId: formData.get("recordId"),
  });
  if (!parsed.success) return { error: "Pedido inválido." };

  const failure = await auditedChange(database, "record_restored", async (tx) => {
    const restored = await restoreRecord(
      drizzleSupportBackend(tx),
      parsed.data.userId,
      parsed.data.store,
      parsed.data.recordId,
      Date.now(),
    );
    if (!restored) throw new ActionRefused("Ese registro ya no figura como borrado.");

    return {
      actorUserId: actor.id,
      targetUserId: parsed.data.userId,
      meta: { store: parsed.data.store, recordId: parsed.data.recordId },
    };
  });
  if (failure) return failure;

  revalidatePath("/admin");
  return {
    ok: "Restaurado. Vuelve a aparecer en el próximo sync de un teléfono que todavía lo tenga.",
  };
}
