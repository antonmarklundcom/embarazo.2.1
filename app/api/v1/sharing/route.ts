import { NextResponse, type NextRequest } from "next/server";
import { refuseCrossSite, refuseOtherAccount } from "@/lib/server/requestGuard";
import { z } from "zod";

import { getSession, isAuthAvailable } from "@/lib/server/auth";
import { answerSessionUnavailable } from "@/lib/server/sessionUnavailable";
import { dbOrNull } from "@/lib/server/db";
import { AccountWriteDenied, withAccountWrite } from "@/lib/server/accountWrite";
import { drizzleSharingBackend, isSchemaBehindError } from "@/lib/server/sharingBackend";
import { scheduleCheerPoke } from "@/lib/server/push";
import { drizzlePushBackend } from "@/lib/server/pushBackend";
import {
  acceptInvite,
  assignTask,
  createInvite,
  ensurePregnancyForOwner,
  markCheersSeen,
  membersOf,
  membershipsOf,
  publishSnapshot,
  changeSharingLevels,
  findInviteByCode,
  readSharingAuthority,
  readFieldChoices,
  setFieldChoice,
  revokeInviteById,
  readCheersFor,
  readSnapshotFor,
  readTasksFor,
  revokeInviteCode,
  liveMembership,
  revokeMembership,
  sendCheer,
  setAccompanying,
  setTaskDone,
  unassignTask,
} from "@/lib/server/sharing";
import {
  canCompleteSharedTask,
  isValidInviteCode,
  SHARED_TASK_KEYS,
} from "@/lib/sharing/fields";
import { MAX_BABY_AGE_WEEKS, PUBLISH_PHASES } from "@/lib/sharing/birth";
import { CHOICE_FIELDS } from "@/lib/sharing/choices";
import { CHEER_IDS } from "@/lib/sharing/cheers";
import { emptyExtras } from "@/lib/sharing/levels";
import { clientKeyFromHeaders, isRateLimited } from "@/lib/rateLimit";

// BUILD-PLAN E1 — family sharing.
//
// One route, four actions, because they share the same authorisation shape:
// everything needs a session, and everything that touches a pregnancy needs a
// live membership of it with the right role.
//
// The whole privacy argument lives in what this route CANNOT do: there is no
// action here that returns a record, a note, a photo or anything from
// `syncRecords`. A companion gets a `companionSnapshot` — week, due date, next
// appointment, baby name — and that is the entire surface.

export const dynamic = "force-dynamic";

const HEADERS = { "Cache-Control": "no-store" } as const;

// zod needs a non-empty tuple of literals; both lists are pinned in code and
// are never empty, and casting here rather than hand-copying them is what keeps
// the route's whitelist and the app's own vocabularies from drifting apart.
const TASK_KEYS = SHARED_TASK_KEYS as unknown as [string, ...string[]];
const CHEER_ID_VALUES = CHEER_IDS as unknown as [string, ...string[]];

const ActionSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("invite"),
      // Only the owner can invite, and only to a non-owner role — there is no
      // path here to hand somebody else ownership.
      role: z.enum(["partner", "family"]),
    })
    .strict(),
  z
    .object({
      action: z.literal("accept"),
      code: z.string().min(1).max(32),
    })
    .strict(),
  z
    .object({
      action: z.literal("revoke-member"),
      pregnancyId: z.string().min(1).max(64),
      userId: z.string().min(1).max(255),
    })
    .strict(),
  z
    .object({
      action: z.literal("revoke-invite"),
      pregnancyId: z.string().min(1).max(64),
      // 0.7: by the code in her own link, or by the invitation's public id.
      // Exactly one; checked in the handler.
      code: z.string().min(1).max(32).optional(),
      inviteId: z.string().regex(/^[0-9a-f]{24}$/).optional(),
    })
    .strict(),
  // 0.7 (A07) — changing the pareja's sharing levels is its own action,
  // applied only from the revision the phone last saw.
  z
    .object({
      action: z.literal("set-levels"),
      revision: z.number().int().min(0).max(2_147_483_647),
      levels: z
        .object({ peso: z.boolean(), pataditas: z.boolean(), fotos: z.boolean() })
        .strict(),
    })
    .strict(),
  // Plan 2.9 — leave the nickname or the control date out of what companions
  // see, or share it again. Plan 2.2 — say yes (or take back the yes) to
  // telling them the baby was born. One named field per request.
  z
    .object({
      action: z.literal("set-field"),
      field: z.enum(CHOICE_FIELDS),
      shared: z.boolean(),
    })
    .strict(),
  // K2 — shared checklist items. `itemKey` is a z.enum over the app's own
  // checklist keys, so the server can only ever store an id it already knows:
  // no label, no note, no prose an owner types. Same discipline as the
  // snapshot's shape whitelist, applied to a second table.
  z
    .object({
      action: z.literal("assign-task"),
      itemKey: z.enum(TASK_KEYS),
    })
    .strict(),
  z
    .object({
      action: z.literal("unassign-task"),
      itemKey: z.enum(TASK_KEYS),
    })
    .strict(),
  z
    .object({
      action: z.literal("complete-task"),
      pregnancyId: z.string().min(1).max(64),
      itemKey: z.enum(TASK_KEYS),
      done: z.boolean(),
    })
    .strict(),
  // K2 — "mandale ánimo". The whole message is an id from CHEERS; there is no
  // text field here, deliberately (see lib/sharing/cheers.ts).
  z
    .object({
      action: z.literal("cheer"),
      pregnancyId: z.string().min(1).max(64),
      cheerId: z.enum(CHEER_ID_VALUES),
    })
    .strict(),
  z.object({ action: z.literal("cheers-seen") }).strict(),
  // K8 — "yo la acompaño". Null clears it. The timestamp is the control the
  // companion is agreeing to, and it is checked against the real one on the
  // way out (`isAccompanying`) rather than trusted here: a companion cannot
  // invent an appointment, only agree to one.
  z
    .object({
      action: z.literal("accompany"),
      pregnancyId: z.string().min(1).max(64),
      appointmentAt: z.number().int().positive().nullable(),
    })
    .strict(),
  z
    .object({
      action: z.literal("publish"),
      // The owner's device pushing its snapshot. Every field is whitelisted
      // here as well as by the table, because this is the boundary a client
      // can actually post to.
      week: z.number().int().min(1).max(45).nullable(),
      dueDate: z.number().int().positive().nullable(),
      nextAppointmentAt: z.number().int().positive().nullable(),
      babyName: z.string().max(64).nullable(),
      // Plan 2.2: absent from an app that predates it. The age in weeks is all
      // the server ever learns about when the baby was born.
      phase: z.enum(PUBLISH_PHASES).optional(),
      babyAgeWeeks: z.number().int().min(0).max(MAX_BABY_AGE_WEEKS).optional(),
      // 0.7: the levels revision this phone holds. Without it (a client that
      // predates 0.7) the snapshot fields are accepted, `extras` is ignored and
      // `sharing` may only switch levels off. With a stale one the publish is
      // refused (409).
      revision: z.number().int().min(0).max(2_147_483_647).optional(),
      // K3, then 0.7: still accepted so older clients do not get a 400. Fix
      // round 1 (finding 6): from a client with no revision it may switch a
      // level OFF, never ON; with a revision it is ignored.
      sharing: z
        .object({
          peso: z.boolean(),
          pataditas: z.boolean(),
          fotos: z.boolean(),
        })
        .strict()
        .optional(),
      // Bounds, not just types: a weight is a person's weight and a kick count
      // is a count. 20–300 kg in grams, and a session nobody could have sat
      // through. Out-of-range is a 400 rather than a stored absurdity.
      extras: z
        .object({
          weightGrams: z.number().int().min(20_000).max(300_000).nullable(),
          weightAt: z.number().int().positive().nullable(),
          kickCount: z.number().int().min(0).max(1000).nullable(),
          kickAt: z.number().int().positive().nullable(),
        })
        .strict()
        .optional(),
    })
    .strict(),
]);

function unavailable() {
  return NextResponse.json(
    { error: "no disponible" },
    { status: 404, headers: HEADERS },
  );
}

// K14 — every route that reads a session is throttled, copying the sync
// pattern. This one matters more than most: `accept` takes an invite code, and
// an unthrottled accept is an invite-code oracle. Six characters guessed at
// network speed is a stranger inside somebody's pregnancy.
async function context(req: NextRequest) {
  if (!isAuthAvailable()) return { error: unavailable() } as const;
  if (isRateLimited(`sharing:${clientKeyFromHeaders(req.headers)}`)) {
    return {
      error: NextResponse.json(
        { error: "demasiadas solicitudes" },
        { status: 429, headers: HEADERS },
      ),
    } as const;
  }
  const session = await getSession();
  const userId = session?.user?.id;
  if (!userId) {
    return {
      error: NextResponse.json(
        { error: "sesión requerida" },
        { status: 401, headers: HEADERS },
      ),
    } as const;
  }
  // F01: a snapshot built from another account's local data is refused.
  const otherAccount = refuseOtherAccount(req, userId);
  if (otherAccount) return { error: otherAccount } as const;
  const database = dbOrNull();
  if (!database) return { error: unavailable() } as const;
  // V2 — the rules in `lib/server/sharing.ts` take a `SharingBackend`, not a
  // `Database`. Constructed once per request, here, so this is the only place
  // in the app that knows family sharing is stored in MySQL at all.
  //
  // `push` is constructed beside it for `scheduleCheerPoke`, which is B5's
  // table and not one of sharing's.
  return {
    userId,
    database,
    push: drizzlePushBackend(database),
    sharing: drizzleSharingBackend(database),
  } as const;
}

/** What this user can currently see: their own pregnancy and any shared ones. */
async function handleGET(req: NextRequest) {
  const ctx = await context(req);
  if ("error" in ctx) return ctx.error;

  const memberships = await membershipsOf(ctx.sharing, ctx.userId);

  const views = await Promise.all(
    memberships.map(async (membership) => {
      const result = await readSnapshotFor(
        ctx.sharing,
        ctx.userId,
        membership.pregnancyId,
      );
      return {
        pregnancyId: membership.pregnancyId,
        role: membership.role,
        // K8. The caller's own "yo la acompaño" marker. On an owner view this
        // is always null — she is not accompanying herself — and who else is
        // coming reaches her through `members` below, by role only.
        // Plan 2.9: the marker IS the control's date, so it is only served
        // together with one; leaving the control out hides it here too.
        accompanyingAt: result?.snapshot?.nextAppointmentAt ? membership.accompanyingAt ?? null : null,
        snapshot: result?.snapshot ?? null,
        // K3. Null for everyone but the pareja, and null per field for every
        // level the owner has not turned on. `readSnapshotFor` decides both —
        // this route never sees an unfiltered row.
        extras: result?.extras ?? undefined,
        // The owner also gets the guest list, so "quién ve mi embarazo" is
        // answerable. A companion does not: who else is in a family is not
        // theirs to know.
        members:
          membership.role === "owner"
            ? await membersOf(ctx.sharing, membership.pregnancyId)
            : undefined,
        // 0.7: the owner's levels and their revision, as the server holds
        // them. The phone's switches show these; a companion never gets them.
        sharing:
          membership.role === "owner"
            ? await readSharingAuthority(ctx.sharing, membership.pregnancyId)
            : undefined,
        // Plan 2.9: which optional fields she shares. Owner only: a companion
        // is never told that something was left out.
        fields:
          membership.role === "owner"
            ? await readFieldChoices(ctx.sharing, membership.pregnancyId)
            : undefined,
        // K2. `readTasksFor` returns null — not [] — for a `family` member:
        // "there is nothing assigned" is itself an answer, and family is not
        // entitled to it. The owner sees her own list so she can manage it.
        tasks:
          (await readTasksFor(
            ctx.sharing,
            ctx.userId,
            membership.pregnancyId,
          )) ?? undefined,
        // Cheers are the owner's own inbox; a companion never sees who else
        // has been cheering.
        cheers:
          membership.role === "owner"
            ? ((await readCheersFor(
                ctx.sharing,
                ctx.userId,
                membership.pregnancyId,
              )) ?? undefined)
            : undefined,
      };
    }),
  );

  return NextResponse.json({ views }, { headers: HEADERS });
}

async function handlePOST(req: NextRequest) {
  // F08: only this app's own pages, and only JSON.
  const crossSite = refuseCrossSite(req);
  if (crossSite) return crossSite;
  const ctx = await context(req);
  if ("error" in ctx) return ctx.error;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { error: "cuerpo inválido" },
      { status: 400, headers: HEADERS },
    );
  }

  const parsed = ActionSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "pedido inválido" },
      { status: 400, headers: HEADERS },
    );
  }

  const now = Date.now();
  const data = parsed.data;

  if (data.action === "accept" && !isValidInviteCode(data.code.toUpperCase())) return unavailable();
  // Companions write into the owner's pregnancy too: both identities share
  // the erasure barrier. Re-read authorization through the locked transaction.
  const targetPregnancyId = data.action === "accept"
    ? (await findInviteByCode(ctx.sharing, data.code.toUpperCase()))?.pregnancyId
    : "pregnancyId" in data ? data.pregnancyId : undefined;
  const ownerUserId = targetPregnancyId
    ? await ctx.sharing.findPregnancyOwner(targetPregnancyId) : undefined;
  if ((data.action === "accept" && !targetPregnancyId) || (targetPregnancyId && !ownerUserId)) return unavailable();
  try {
    return await withAccountWrite(ctx.database, [ctx.userId, ...(ownerUserId ? [ownerUserId] : [])], async (transaction) =>
      performSharingAction({ userId: ctx.userId, sharing: drizzleSharingBackend(transaction), push: drizzlePushBackend(transaction) }, data, now),
    );
  } catch (error) {
    if (error instanceof AccountWriteDenied) return NextResponse.json(
      { error: "sesión requerida" }, { status: 401, headers: HEADERS },
    );
    throw error;
  }
}

async function performSharingAction(
  ctx: { userId: string; sharing: ReturnType<typeof drizzleSharingBackend>; push: ReturnType<typeof drizzlePushBackend> },
  data: z.infer<typeof ActionSchema>,
  now: number,
) {
  if (data.action === "accept") {
    // Shape-check before touching the database: a malformed code is a typo,
    // not a lookup.
    if (!isValidInviteCode(data.code.toUpperCase())) {
      return NextResponse.json(
        { ok: false, reason: "not-found" },
        { status: 404, headers: HEADERS },
      );
    }
    const outcome = await acceptInvite(
      ctx.sharing,
      data.code.toUpperCase(),
      ctx.userId,
      now,
    );
    return NextResponse.json(outcome, {
      status: outcome.ok ? 200 : 404,
      headers: HEADERS,
    });
  }

  // K2 — the two actions a COMPANION performs, on somebody else's pregnancy.
  // They are handled before `ensurePregnancyForOwner` on purpose: that call
  // creates a pregnancy for the caller, and a partner ticking off "llevá el
  // carné" must not silently acquire a pregnancy of their own. The pregnancy id
  // does come from the body here — there is no other way to name a pregnancy
  // you do not own — and it is authorised by a live-membership lookup inside
  // each function, which is also what makes a revoked companion's next tap fail
  // instantly rather than eventually.
  if (data.action === "complete-task") {
    const membership = await liveMembership(
      ctx.sharing,
      ctx.userId,
      data.pregnancyId,
    );
    if (!membership || !canCompleteSharedTask(membership.role)) {
      return NextResponse.json(
        { error: "no disponible" },
        { status: 404, headers: HEADERS },
      );
    }
    await setTaskDone(
      ctx.sharing,
      data.pregnancyId,
      data.itemKey,
      data.done,
      now,
    );
    return NextResponse.json({ ok: true }, { headers: HEADERS });
  }

  if (data.action === "accompany") {
    const marked = await setAccompanying(
      ctx.sharing,
      ctx.userId,
      data.pregnancyId,
      data.appointmentAt,
    );
    if (!marked) {
      return NextResponse.json(
        { error: "no disponible" },
        { status: 404, headers: HEADERS },
      );
    }
    return NextResponse.json({ ok: true }, { headers: HEADERS });
  }

  if (data.action === "cheer") {
    const ownerUserId = await sendCheer(
      ctx.sharing,
      ctx.userId,
      data.pregnancyId,
      data.cheerId,
      now,
    );
    if (!ownerUserId) {
      return NextResponse.json(
        { error: "no disponible" },
        { status: 404, headers: HEADERS },
      );
    }
    // PR-5b — cheers used to land silently, waiting for her to happen to open
    // the app. This is the only notification in the product whose *time* the
    // server has to choose, because it is the moment another person pressed a
    // button; the poke still carries no body and the service worker writes the
    // sentence. Awaited but never able to fail the request: the cheer is
    // already stored and already visible in her app.
    await scheduleCheerPoke(ctx.push, ownerUserId, now);
    return NextResponse.json({ ok: true }, { headers: HEADERS });
  }

  // Everything below acts on the caller's OWN pregnancy. It is resolved from
  // the session rather than taken from the body, so there is no id to tamper
  // with.
  const pregnancyId = await ensurePregnancyForOwner(
    ctx.sharing,
    ctx.userId,
    now,
  );

  if (data.action === "invite") {
    const invite = await createInvite(
      ctx.sharing,
      pregnancyId,
      ctx.userId,
      data.role,
      now,
    );
    return NextResponse.json(invite, { headers: HEADERS });
  }

  if (data.action === "set-levels") {
    const change = await changeSharingLevels(ctx.sharing, pregnancyId, data.revision, data.levels);
    return NextResponse.json({ ...change, pregnancyId }, { status: change.ok ? 200 : 409, headers: HEADERS });
  }

  if (data.action === "set-field") {
    const fields = await setFieldChoice(ctx.sharing, pregnancyId, data.field, data.shared, now);
    const sharing = await readSharingAuthority(ctx.sharing, pregnancyId);
    return NextResponse.json({ ok: true, fields, sharing, pregnancyId }, { headers: HEADERS });
  }

  if (data.action === "publish") {
    // "Born" without an age, or an age without "born", is a broken request.
    const born = data.phase === "born";
    if (born !== (data.babyAgeWeeks !== undefined)) {
      return NextResponse.json({ error: "pedido inválido" }, { status: 400, headers: HEADERS });
    }
    const outcome = await publishSnapshot(
      ctx.sharing,
      pregnancyId,
      {
        week: data.week,
        dueDate: data.dueDate,
        nextAppointmentAt: data.nextAppointmentAt,
        babyName: data.babyName?.trim() ? data.babyName.trim() : null,
        born,
        babyAgeWeeks: data.babyAgeWeeks ?? null,
        updatedAt: now,
      },
      // 0.7: the revision, never the levels; the server's levels decide the
      // flags, and the extras are filtered by them. Fix round 1 (finding 6):
      // from a client with no revision (pre-0.7), its `sharing` block may
      // only move a level toward OFF (`publishSnapshot`).
      data.revision,
      data.extras ?? emptyExtras(),
      data.revision === undefined ? data.sharing : undefined,
      data.phase,
    );
    // A stale revision: 409 with the current levels, so the phone can show
    // them and republish with what they allow. `fields` (plan 2.9) tells a
    // phone that did not know her choices yet what it may send.
    const fields = await readFieldChoices(ctx.sharing, pregnancyId);
    return NextResponse.json({ ...outcome, fields, pregnancyId }, { status: outcome.ok ? 200 : 409, headers: HEADERS });
  }

  if (data.action === "assign-task") {
    await assignTask(ctx.sharing, pregnancyId, data.itemKey, now);
    return NextResponse.json({ ok: true }, { headers: HEADERS });
  }

  if (data.action === "unassign-task") {
    await unassignTask(ctx.sharing, pregnancyId, data.itemKey);
    return NextResponse.json({ ok: true }, { headers: HEADERS });
  }

  if (data.action === "cheers-seen") {
    await markCheersSeen(ctx.sharing, pregnancyId, now);
    return NextResponse.json({ ok: true }, { headers: HEADERS });
  }

  // Revocation. Both forms check that the pregnancy in the body is the
  // caller's own, so an owner cannot revoke somebody out of a pregnancy they
  // do not own.
  if (data.pregnancyId !== pregnancyId) {
    return NextResponse.json(
      { error: "no disponible" },
      { status: 404, headers: HEADERS },
    );
  }

  if (data.action === "revoke-member") {
    await revokeMembership(ctx.sharing, pregnancyId, data.userId);
  } else if (data.code !== undefined && data.inviteId === undefined) {
    await revokeInviteCode(ctx.sharing, pregnancyId, data.code.toUpperCase());
  } else if (data.inviteId !== undefined && data.code === undefined) {
    await revokeInviteById(ctx.sharing, pregnancyId, data.inviteId);
  } else {
    return NextResponse.json({ error: "pedido inválido" }, { status: 400, headers: HEADERS });
  }

  return NextResponse.json({ ok: true }, { headers: HEADERS });
}

// A02 (wave 0 item 0.5): a session that cannot be checked against the
// database answers 503 + Retry-After, never "signed out" and never accepted.
//
// 0.7 (correction 14): code deployed before migration 0019 meets a column that
// does not exist yet. Sharing then answers the same calm "no disponible" an
// unconfigured deployment gives, never a 500 loop; login never touches these
// columns.
function failClosedWhenSchemaBehind<R>(handler: (req: NextRequest) => Promise<R>) {
  return async (req: NextRequest) => {
    try {
      return await handler(req);
    } catch (error) {
      if (isSchemaBehindError(error)) return unavailable();
      throw error;
    }
  };
}

export const GET = answerSessionUnavailable(failClosedWhenSchemaBehind(handleGET));
export const POST = answerSessionUnavailable(failClosedWhenSchemaBehind(handlePOST));
