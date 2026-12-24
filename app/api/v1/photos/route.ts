import { NextResponse, type NextRequest } from "next/server";
import { refuseCrossSite, refuseOtherAccount } from "@/lib/server/requestGuard";
import { z } from "zod";

import { getSession, isAuthAvailable } from "@/lib/server/auth";
import { answerSessionUnavailable } from "@/lib/server/sessionUnavailable";
import { dbOrNull } from "@/lib/server/db";
import { AccountWriteDenied, withAccountWrite } from "@/lib/server/accountWrite";
import { CONFIRM_WINDOW_MS, isUploadIntentStore, uploadIntentStore } from "@/lib/server/photoUploadIntents";
import {
  allObjectKeys,
  deletePhoto,
  ensurePhotoConsent,
  forgetPhotoRow,
  isRetiredKey,
  listPhotos,
  PhotoConsentUnavailable,
  photoRow,
  readPhotoConsent,
  recordPhoto,
  switchPhotoBackupOff,
  switchPhotoBackupOn,
  uploadAllowed,
  type PhotoConsentState,
} from "@/lib/server/photos";
import { drizzlePhotosBackend, type PhotosBackend } from "@/lib/server/photosBackend";
import {
  deleteObject,
  downloadUrl,
  isPhotoStorageConfigured,
  uploadUrl,
} from "@/lib/server/photoStorage";
import { clientKeyFromHeaders, isRateLimited } from "@/lib/rateLimit";
import { MAX_PAYLOAD_BYTES } from "@/lib/sync/protocol";
import {
  ALLOWED_CONTENT_TYPES,
  MAX_PHOTO_BYTES,
  PHOTO_STORES,
  generationOfKey,
  objectKeyFor,
} from "@/lib/photos/keys";

// BUILD-PLAN K4 — opt-in photo backup (ARCHITECTURE.md §4.4, amended).
//
// The route never touches a photo's bytes. It issues **short-lived presigned
// URLs for one object each**, and it keeps the index of what exists. That split
// is the design: the credentials stay in `lib/server/photoStorage.ts`, the
// browser gets a capability that expires, and a Hostinger Node process is not
// asked to proxy 12 MB of image on a 3G upload.
//
// Three properties are enforced here rather than assumed:
//
//  1. **Every key is built from the session's user id**, never from the body.
//     A caller can name a `recordId`; it cannot name a user. `objectKeyFor`
//     then validates every segment, and `photoStorage` re-checks the prefix
//     before signing. A signed URL is a capability, and one issued for an
//     unvalidated key is a capability to write over somebody else's photo.
//  2. **The content type and size are whitelisted before signing**, so an
//     upload URL cannot become somewhere to park arbitrary content.
//  3. **Nothing here can read a photo's metadata.** It arrives as an opaque
//     payload and is stored as one (§4.3).
//
// Unconfigured is a supported deployment: with no `PHOTO_STORAGE_*` env vars
// this 404s, exactly like `/api/auth/*` without `AUTH_SECRET`.

export const dynamic = "force-dynamic";

const HEADERS = { "Cache-Control": "no-store" } as const;

const StoreSchema = z.enum(PHOTO_STORES);
const RecordIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const GenerationSchema = z.number().int().min(0).max(2_147_483_647);

const ActionSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("upload-url"),
      store: StoreSchema,
      recordId: RecordIdSchema,
      contentType: z.enum(ALLOWED_CONTENT_TYPES),
      bytes: z.number().int().positive().max(MAX_PHOTO_BYTES),
      // 0.6: the backup generation this phone agreed to. Optional so a client
      // installed before 0.6 gets a refusal it can live with, not a 400.
      generation: GenerationSchema.optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("confirm"),
      store: StoreSchema,
      recordId: RecordIdSchema,
      contentType: z.enum(ALLOWED_CONTENT_TYPES),
      bytes: z.number().int().positive().max(MAX_PHOTO_BYTES),
      generation: GenerationSchema.optional(),
      updatedAt: z.number().int().positive(),
      // Opaque. Never inspected — the server hands it back and nothing else.
      payload: z.unknown().optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("delete"),
      store: StoreSchema,
      recordId: RecordIdSchema,
    })
    .strict(),
  // The opt-out. Everything, now, objects included. 0.6: `generation` is the
  // generation being switched off; without it (a pre-0.6 client) the current.
  z.object({ action: z.literal("delete-all"), generation: GenerationSchema.optional() }).strict(),
  // 0.6: this phone agrees to upload. The answer carries the generation the
  // phone must name from now on. Fix round 1 (finding 1): it names the
  // generation it saw (from the list), so a delayed enable from before a newer
  // switch-off is refused. Only 0.6 phones send `enable`; all of them name it.
  z.object({ action: z.literal("enable"), generation: GenerationSchema }).strict(),
])
  // K14: "bounded in size" was a comment, not a rule. A `payload` is stored
  // verbatim and returned verbatim, so with no cap the `confirm` action was a
  // general-purpose key-value store that happened to live in the photo index —
  // authenticated, but unmetered. This is the same 64 KB bound
  // `lib/sync/protocol.ts` puts on a sync record's payload, and for the same
  // reason: generous for the handful of fields a photo has, hostile to
  // anything else.
  //
  // It hangs off the union rather than the `confirm` member because zod's
  // `discriminatedUnion` takes objects, not the `ZodEffects` a `.refine()`
  // produces — a member-level refine throws at module load.
  .refine(
    (value) =>
      !("payload" in value) ||
      value.payload == null ||
      JSON.stringify(value.payload).length <= MAX_PAYLOAD_BYTES,
    { message: "payload demasiado grande" },
  );

function unavailable() {
  return NextResponse.json(
    { error: "no disponible" },
    { status: 404, headers: HEADERS },
  );
}

async function context(req: NextRequest) {
  // K14 — throttled like sync and sharing. This route mints presigned URLs,
  // so an unthrottled caller is one who can mint them as fast as the network
  // allows.
  if (isRateLimited(`photos:${clientKeyFromHeaders(req.headers)}`)) {
    return {
      error: NextResponse.json(
        { error: "demasiadas solicitudes" },
        { status: 429, headers: HEADERS },
      ),
    } as const;
  }
  // Photo backup needs an account (whose photos are these?) AND a database
  // (where is the index?) AND a bucket. Any of the three missing is "this
  // deployment does not have the feature", not an error.
  if (!isAuthAvailable() || !isPhotoStorageConfigured()) {
    return { error: unavailable() } as const;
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
  // F01: a phone holding another account's photos must not list, upload into
  // or delete from this one, even if its cookie changed after it checked.
  const otherAccount = refuseOtherAccount(req, userId);
  if (otherAccount) return { error: otherAccount } as const;
  const database = dbOrNull();
  if (!database) return { error: unavailable() } as const;
  return { userId, database, photos: drizzlePhotosBackend(database) } as const;
}

/**
 * What this account has stored, with a download URL for each live photo.
 *
 * `?since=` lets a second device pull only what changed, the same cursor idea
 * A3's sync uses. Tombstones are returned too — that is how a device learns a
 * photo was deleted elsewhere instead of re-uploading it forever.
 */
async function handleGET(req: NextRequest) {
  const ctx = await context(req);
  if ("error" in ctx) return ctx.error;

  for (const key of req.nextUrl.searchParams.keys()) {
    if (key !== "since") {
      return NextResponse.json(
        { error: `parámetro no permitido: ${key}` },
        { status: 400, headers: HEADERS },
      );
    }
  }

  const rawSince = req.nextUrl.searchParams.get("since");
  const since = rawSince === null ? 0 : Number(rawSince);
  if (!Number.isFinite(since) || since < 0) {
    return NextResponse.json(
      { error: "since inválido" },
      { status: 400, headers: HEADERS },
    );
  }

  const consent = await readPhotoConsent(ctx.photos, ctx.userId);
  // 0.6: copies of a switched-off generation are logically deleted even while
  // their storage deletion is still being retried. They are not listed, so no
  // download URL is ever signed for them again.
  const rows = (await listPhotos(ctx.photos, ctx.userId, since))
    .filter((row) => !isRetiredKey(row.objectKey, consent));

  return NextResponse.json(
    {
      // 0.6: the server's switch, so a phone learns a switch-off made on
      // another phone. Null when this deployment cannot record it yet.
      backup: consent,
      photos: rows.map((row) => ({
        store: row.store,
        recordId: row.recordId,
        contentType: row.contentType,
        bytes: row.bytes,
        payload: row.payload,
        updatedAt: row.updatedAt,
        deletedAt: row.deletedAt,
        serverUpdatedAt: row.serverUpdatedAt,
        // Only for a live photo, and only for the caller's own object.
        downloadUrl: row.deletedAt
          ? null
          : downloadUrl(ctx.userId, row.objectKey),
      })),
      serverTime: Date.now(),
    },
    { headers: HEADERS },
  );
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

  const data = parsed.data;
  const now = Date.now();

  try {
    // 0.6: EVERY action, deletions and the switch-off included, is ordered by
    // the same account lock, so a switch-off that has returned is final for
    // everything that started before it. Storage calls never happen inside
    // the lock: the decision and its cleanup obligations commit first, then
    // `after` does the network work.
    const decided = await withAccountWrite(ctx.database, ctx.userId, async (transaction) =>
      decidePhotoAction({ userId: ctx.userId, photos: drizzlePhotosBackend(transaction), pool: ctx.photos }, data, now));
    return decided.after ? await decided.after() : decided.response;
  } catch (error) {
    if (error instanceof AccountWriteDenied) return NextResponse.json(
      { error: "sesión requerida" }, { status: 401, headers: HEADERS },
    );
    throw error;
  }
}

interface Decision {
  response: NextResponse;
  /** Storage work to run after the lock is released; returns the real response. */
  after?: () => Promise<NextResponse>;
}

const answer = (response: NextResponse): Decision => ({ response });

/** `photos` runs inside the account lock; `pool` only after it (in `after`). */
type ActionContext = { userId: string; photos: PhotosBackend; pool: PhotosBackend };

async function decidePhotoAction(
  ctx: ActionContext,
  data: z.infer<typeof ActionSchema>,
  now: number,
): Promise<Decision> {
  try {
    return await performPhotoAction(ctx, data, now);
  } catch (error) {
    // Migration 0018 has not run: refuse to sign, confirm or enable, and say
    // so in a way no client reads as "deleted" or "signed out".
    if (error instanceof PhotoConsentUnavailable) return answer(backupUnavailable());
    throw error;
  }
}

/** Delete these objects; a row is forgotten only once ITS object is gone. */
async function deleteObjects(userId: string, keys: readonly string[]): Promise<number> {
  let pending = 0;
  for (const key of keys) if (!(await deleteObject(userId, key))) pending += 1;
  return pending;
}

async function performPhotoAction(
  ctx: ActionContext,
  data: z.infer<typeof ActionSchema>,
  now: number,
): Promise<Decision> {
  if (data.action === "enable") {
    const switched = await switchPhotoBackupOn(ctx.photos, ctx.userId, data.generation, now);
    if (!switched.ok) {
      return answer(NextResponse.json(
        { error: "generación vieja", reason: "stale-generation", backup: switched.consent },
        { status: 409, headers: HEADERS },
      ));
    }
    return answer(NextResponse.json({ ok: true, backup: switched.consent }, { headers: HEADERS }));
  }

  if (data.action === "delete-all") {
    // The opt-out. 0.6: OFF and the new generation commit first, under the
    // lock; from that moment nothing of the old generation is signed,
    // confirmed or listed again, whatever storage says next. Without the
    // consent table OFF cannot be recorded: signing and confirming are refused
    // anyway, so the deletion still proceeds, but it is answered 503 (below).
    let consent: PhotoConsentState | null = null;
    let cutoff = Number.POSITIVE_INFINITY;
    try {
      const switched = await switchPhotoBackupOff(ctx.photos, ctx.userId, data.generation, now);
      if (!switched) {
        return answer(NextResponse.json({ error: "generación desconocida" }, { status: 400, headers: HEADERS }));
      }
      consent = switched.consent;
      cutoff = switched.cutoff;
    } catch (error) {
      if (!(error instanceof PhotoConsentUnavailable)) throw error;
    }
    // Only copies of the generations being switched off: a delayed retry of
    // an old switch-off never touches what a newer generation stored.
    const rows = (await allObjectKeys(ctx.photos, ctx.userId))
      .filter((row) => generationOfKey(row.objectKey) <= cutoff);
    const backup = consent;
    return {
      response: NextResponse.json({ ok: true }, { headers: HEADERS }),
      // Objects first — an orphaned row is recoverable, an orphaned object is
      // not — and a row goes only once ITS object is confirmed gone (F03). A
      // failed object keeps its row, the answer is 503 with the count still
      // pending, and the device retries; maintenance retries it too
      // (`retryRetiredGenerations`). OFF stays stored either way.
      after: async () => {
        let deleted = 0;
        // One DELETE per object: a photo row and its upload intent share a key.
        const outcome = new Map<string, boolean>();
        for (const row of rows) {
          if (!outcome.has(row.objectKey)) outcome.set(row.objectKey, await deleteObject(ctx.userId, row.objectKey));
        }
        const pending = [...outcome.values()].filter((gone) => !gone).length;
        for (const row of rows) {
          if (outcome.get(row.objectKey)) {
            if (isUploadIntentStore(row.store)) continue; // Durable retry key; no photo payload.
            // A tombstone or deletion marker is final: its object goes, the
            // row stays, so a late confirm of a photo she deleted is still
            // refused after a switch-off (record ids are never reused).
            if (row.deletedAt !== null) continue;
            // Outside the lock: only while the row still points at the object
            // just deleted, never at a newer generation's copy of the record.
            if (await forgetPhotoRow(ctx.pool, ctx.userId, row.store, row.recordId, row.objectKey)) deleted += 1;
          }
        }
        // Fix round 1 (finding 3): before migration 0018 OFF could not be
        // stored, so the opt-out is not durable yet. The copies are deleted
        // anyway, but the answer is never a success: the phone keeps its
        // delete-all queued and its retry after the migration records OFF.
        if (backup === null) {
          return NextResponse.json(
            { ok: false, reason: "backup-unavailable", deleted, pending, backup },
            { status: 503, headers: HEADERS },
          );
        }
        if (pending > 0) {
          return NextResponse.json(
            { ok: false, deleted, pending, backup },
            { status: 503, headers: HEADERS },
          );
        }
        return NextResponse.json({ ok: true, deleted, pending: 0, backup }, { headers: HEADERS });
      },
    };
  }

  // Every key is built here, from the session's user id. A caller can name a
  // record; it cannot name a user.
  if (!objectKeyFor(ctx.userId, data.store, data.recordId)) {
    return answer(NextResponse.json(
      { error: "pedido inválido" },
      { status: 400, headers: HEADERS },
    ));
  }

  if (data.action === "delete") {
    // A tombstone (or, before any confirm, a payload-free marker) first, then
    // the objects, after the lock. The row keeps the key, so an interruption
    // leaves a row that still knows what to delete and the device's retry (it
    // keeps the deletion queued until it hears 200) finishes the job. The row
    // survives so a second device learns the photo is gone rather than
    // re-uploading it forever; its payload does not.
    // A marker carries the CURRENT generation's key (never an older one), so
    // no retired-generation sweep can ever mistake it for an old copy. Without
    // the consent table the generation is 0.
    const generation = (await readPhotoConsent(ctx.photos, ctx.userId))?.generation ?? 0;
    const markerKey = objectKeyFor(ctx.userId, data.store, data.recordId, generation)!;
    const keys = await deletePhoto(ctx.photos, ctx.userId, data.store, data.recordId, markerKey, now);
    return {
      response: NextResponse.json({ ok: true }, { headers: HEADERS }),
      after: async () => (await deleteObjects(ctx.userId, keys)) > 0
        ? NextResponse.json({ ok: false, pending: 1 }, { status: 503, headers: HEADERS })
        : NextResponse.json({ ok: true }, { headers: HEADERS }),
    };
  }

  // Signing and confirming: only while backup is on for the account AND the
  // request names the current generation (0.6).
  const consent = await ensurePhotoConsent(ctx.photos, ctx.userId, now);
  if (!uploadAllowed(consent, data.generation)) {
    const refused = answer(backupOff(consent));
    // Delete a refused confirm's object only with proof it is not a valid
    // copy: its key names a generation older than the current one, which can
    // never be listed again. A request with no generation (pre-0.6 client)
    // proves nothing, so nothing is deleted here; its signed-upload intent
    // stays as the cleanup pointer maintenance retries.
    if (data.action === "confirm" && data.generation !== undefined && data.generation < consent.generation) {
      const staleKey = objectKeyFor(ctx.userId, data.store, data.recordId, data.generation);
      if (staleKey) return { ...refused, after: async () => { await deleteObjects(ctx.userId, [staleKey]); return refused.response; } };
    }
    return refused;
  }
  const objectKey = objectKeyFor(ctx.userId, data.store, data.recordId, consent.generation);
  if (!objectKey) {
    return answer(NextResponse.json({ error: "pedido inválido" }, { status: 400, headers: HEADERS }));
  }

  if (data.action === "upload-url") {
    // F03: a record deleted on any device is never uploaded into again. Ids
    // are never reused for a new photo, so this is always a stale upload.
    const existing = await photoRow(ctx.photos, ctx.userId, data.store, data.recordId);
    // A tombstone is final whatever generation its key names (0.6).
    if (existing?.deletedAt != null) return answer(gone());
    // `bytes` is signed as Content-Length, so the PUT must be exactly the size
    // the schema above just bounded — see `uploadUrl`.
    const mintedAt = Date.now();
    const url = uploadUrl(ctx.userId, objectKey, data.contentType, data.bytes, new Date(mintedAt));
    if (!url) return answer(unavailable());
    // Before the URL leaves: the durable cleanup pointer for THIS generation.
    await ctx.photos.rememberIntent(ctx.userId, data.store, data.recordId, objectKey, consent.generation, mintedAt);
    return answer(NextResponse.json({ url, contentType: data.contentType, generation: consent.generation }, { headers: HEADERS }));
  }

  // confirm. 0.6 (correction 1): only for an upload this server signed in the
  // current generation, recently. A confirm with no matching intent indexes
  // nothing; the object is left alone (it may be a valid copy) and the phone
  // signs again on its next run.
  const intent = await ctx.photos.findIntent(ctx.userId, uploadIntentStore(data.store, consent.generation), data.recordId);
  if (!intent || intent.objectKey !== objectKey || intent.updatedAt + CONFIRM_WINDOW_MS <= now) {
    return answer(NextResponse.json(
      { error: "subida vencida", reason: "upload-expired" },
      { status: 409, headers: HEADERS },
    ));
  }
  const before = await photoRow(ctx.photos, ctx.userId, data.store, data.recordId);
  // A live copy of a switched-off generation is about to be re-pointed. Keep
  // a durable cleanup pointer for its object first (a photo uploaded before
  // upload intents existed has none), so a failed delete below is retried by
  // maintenance instead of leaving bytes nothing points to.
  if (before && before.deletedAt === null && before.objectKey !== objectKey && isRetiredKey(before.objectKey, consent)) {
    await ctx.photos.rememberIntent(ctx.userId, data.store, data.recordId, before.objectKey, generationOfKey(before.objectKey), now);
  }
  {
    await recordPhoto(
      ctx.photos,
      ctx.userId,
      {
        store: data.store,
        recordId: data.recordId,
        objectKey,
        contentType: data.contentType,
        bytes: data.bytes,
        payload: data.payload ?? null,
        updatedAt: data.updatedAt,
      },
      now,
    );
  }
  // A tombstone is final (the upsert never replaces one, 0.6 A06), so a row
  // still deleted after it means this upload finished after the photo was
  // deleted, or after a deletion marker. Its bytes are a late PUT nobody will
  // ever list: remove them, after the lock.
  const stored = await photoRow(ctx.photos, ctx.userId, data.store, data.recordId);
  if (stored?.deletedAt != null) {
    const refused = gone();
    return { response: refused, after: async () => { await deleteObjects(ctx.userId, [objectKey]); return refused; } };
  }
  // A live copy from a switched-off generation was just replaced: its object
  // is logically deleted and must not lose its last pointer silently.
  const replaced = before && before.objectKey !== objectKey && isRetiredKey(before.objectKey, consent) ? before.objectKey : null;
  const ok = NextResponse.json({ ok: true }, { headers: HEADERS });
  return replaced ? { response: ok, after: async () => { await deleteObjects(ctx.userId, [replaced]); return ok; } } : answer(ok);
}

/** F03: this record was deleted; it takes no more uploads. */
function gone() {
  return NextResponse.json(
    { error: "foto borrada", reason: "deleted" },
    { status: 410, headers: HEADERS },
  );
}

/**
 * 0.6: backup is off for this account, or this phone names an old generation
 * (or none: a client installed before 0.6). 409, NOT 410: installed clients
 * read every 410 as "this photo was deleted" and never offer it again, so a
 * 410 here would silently end their backup of photos she still has. A pre-0.6
 * client reads 409 as "not now" and keeps the photo pending. A 0.6 client
 * reads `reason` and the server's state.
 */
function backupOff(consent: PhotoConsentState) {
  return NextResponse.json(
    { error: "copia apagada", reason: "backup-off", backup: consent },
    { status: 409, headers: HEADERS },
  );
}

/** 0.6: migration 0018 has not run. Never a 500 loop, never "deleted". */
function backupUnavailable() {
  return NextResponse.json(
    { error: "copia no disponible", reason: "backup-unavailable" },
    { status: 503, headers: HEADERS },
  );
}

// A02 (wave 0 item 0.5): a session that cannot be checked against the
// database answers 503 + Retry-After, never "signed out" and never accepted.
export const GET = answerSessionUnavailable(handleGET);
export const POST = answerSessionUnavailable(handlePOST);
