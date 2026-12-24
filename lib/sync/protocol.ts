// BUILD-PLAN A3 — the wire contract for /api/v1/sync.
//
// Shared by the route handler and the client engine so there is exactly one
// definition of what a sync request looks like. Standing rule 4: new API
// surface gets a zod whitelist and tests, and `.strict()` here means an
// unexpected field is a 400 rather than something quietly stored.

import "../zodJitless.ts";
import { z } from "zod";
import { SYNCED_STORES } from "./stores";

/** Records accepted in a single push. Keeps one request bounded. */
export const MAX_PUSH_RECORDS = 200;
/** Records returned by a single pull page. */
export const DEFAULT_PULL_LIMIT = 500;
export const MAX_PULL_LIMIT = 1000;
/**
 * Serialised payload cap, per record. Generous for text, hostile to blobs.
 *
 * Counted in UTF-8 BYTES of `JSON.stringify(payload)` (0.9), on both the phone
 * and the server, with `payloadBytes` below. It used to be the string length,
 * which counts "é" as one and an emoji as two while the request carries two
 * and four bytes. Bytes are never fewer than string length, so a phone that
 * checks bytes never sends what an older server (checking length) refuses.
 */
export const MAX_PAYLOAD_BYTES = 64 * 1024;

const utf8 = new TextEncoder();

/** UTF-8 size of a payload as it travels. A missing payload is 0 bytes. */
export function payloadBytes(payload: unknown): number {
  if (payload == null) return 0;
  return utf8.encode(JSON.stringify(payload)).byteLength;
}

export function payloadTooLarge(payload: unknown): boolean {
  return payloadBytes(payload) > MAX_PAYLOAD_BYTES;
}

/**
 * Why the server would not take a record (0.9). Optional on the wire: a server
 * built before 0.9 sends none, and the phone then reads the record as
 * `invalid` (or `clock` for that server's own clock message).
 * - `too_large`: the payload is over MAX_PAYLOAD_BYTES. Not sent again until edited.
 * - `clock`: `updatedAt` is more than MAX_CLOCK_SKEW_MS ahead of the server.
 * - `invalid`: anything else the schema refuses.
 */
export const REJECT_REASON_KINDS = ["too_large", "clock", "invalid"] as const;
export type RejectReasonKind = (typeof REJECT_REASON_KINDS)[number];

/**
 * How far into the future a client-authored `updatedAt` may be.
 *
 * `updatedAt` comes from the device clock, and a device whose clock is a year
 * fast would win every last-write-wins comparison forever — including against
 * writes the user makes afterwards on a correct device. Rejecting the record
 * is better than silently accepting a poisoned timestamp.
 */
export const MAX_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

const timestampSchema = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER);

/** The record's shape, before the size rule. */
const SyncRecordShape = z
  .object({
    store: z.enum(SYNCED_STORES),
    recordId: z.string().min(1).max(128),
    updatedAt: timestampSchema,
    deletedAt: timestampSchema.nullable().optional(),
    // Opaque to the server. Validated for shape and size only — never for
    // content, and never queried into (ARCHITECTURE.md §4.3).
    // zod 4 removed the single-argument `z.record(valueSchema)` form; the key
    // schema is now required. `z.string()` is the same key contract v3 applied
    // implicitly, so the accepted wire shape is unchanged.
    payload: z.record(z.string(), z.unknown()).nullable().optional(),
    // Populated by E1 (family sharing). Accepted now so adding sharing does
    // not change the wire format; the A3 client always leaves it unset.
    pregnancyId: z.string().min(1).max(64).nullable().optional(),
  })
  .strict();

export const SyncRecordSchema = SyncRecordShape.refine(
  (r) => !payloadTooLarge(r.payload),
  { message: "payload demasiado grande" },
);

export type SyncRecordInput = z.infer<typeof SyncRecordSchema>;

export const PushRequestSchema = z
  .object({
    records: z.array(SyncRecordSchema).max(MAX_PUSH_RECORDS),
  })
  .strict();

export type PushRequest = z.infer<typeof PushRequestSchema>;

/**
 * N3 — the envelope of a push, without judging each record yet.
 *
 * `PushRequestSchema` validated the whole batch as one, so a single record the
 * server would not take (a pre-v5 row whose backfilled `updatedAt` is 0, a body
 * over MAX_PAYLOAD_BYTES) made every push from that phone a 400 — forever,
 * since the record stays dirty — and the client then skipped its pull too.
 * The route now takes the batch with this, and judges records one by one with
 * `partitionRecords`.
 */
export const PushBatchSchema = z
  .object({
    records: z.array(z.unknown()).max(MAX_PUSH_RECORDS),
  })
  .strict();

/** Split a batch into records to store and per-record rejections. */
export function partitionRecords(records: unknown[]): {
  valid: SyncRecordInput[];
  rejected: PushResult[];
} {
  const valid: SyncRecordInput[] = [];
  const rejected: PushResult[] = [];
  for (const record of records) {
    const parsed = SyncRecordShape.safeParse(record);
    const tooLarge = parsed.success && payloadTooLarge(parsed.data.payload);
    if (parsed.success && !tooLarge) {
      valid.push(parsed.data);
      continue;
    }
    const raw = (record ?? {}) as { store?: unknown; recordId?: unknown };
    rejected.push({
      store: typeof raw.store === "string" ? raw.store : "",
      recordId: typeof raw.recordId === "string" ? raw.recordId : "",
      outcome: "rejected",
      reason: tooLarge ? "registro demasiado grande" : "registro inválido",
      reasonKind: tooLarge ? "too_large" : "invalid",
    });
  }
  return { valid, rejected };
}

/**
 * Per-record outcome of a push.
 *
 * `stale` is not an error: the server simply holds a newer version, and the
 * client clears its dirty flag either way because the next pull brings the
 * winner. Treating `stale` as a failure is how a client ends up pushing the
 * same losing record forever.
 */
export type PushOutcome = "accepted" | "stale" | "rejected";

export interface PushResult {
  store: string;
  recordId: string;
  outcome: PushOutcome;
  /** Present when `rejected`, in plain Spanish. */
  reason?: string;
  /** Present when `rejected` on a server built after 0.9. See REJECT_REASON_KINDS. */
  reasonKind?: RejectReasonKind;
}

/** Old message from a server built before 0.9 (lib/server/sync.ts). */
const LEGACY_CLOCK_REASON = "la fecha del dispositivo está muy adelantada";

/** The reason kind of a rejected result, also from a server that sends none. */
export function rejectionKind(result: Pick<PushResult, "reason" | "reasonKind">): RejectReasonKind {
  if (result.reasonKind && (REJECT_REASON_KINDS as readonly string[]).includes(result.reasonKind)) {
    return result.reasonKind;
  }
  return result.reason === LEGACY_CLOCK_REASON ? "clock" : "invalid";
}

export interface PushResponse {
  results: PushResult[];
  /** Server clock, so the client can measure its own drift. */
  serverTime: number;
  /**
   * I1/U6 — the account's sync epoch. See `PullResponse.epoch`.
   *
   * OPTIONAL on the wire, in both directions, and that is the compatibility
   * contract: a client built before U6 ignores a field it does not know, and a
   * server built before U6 sends none, which this client reads as "unchanged".
   * Neither half needs the other to be deployed first.
   */
  epoch?: number;
  /**
   * Which account this session belongs to (A6). The client's own user id —
   * it already rides in the session cookie, so this discloses nothing new —
   * and it is what lets a device notice that the data it is holding belongs
   * to a *different* account and refuse to upload it.
   */
  accountId: string;
}

/**
 * A record as it comes back from a pull.
 *
 * `serverUpdatedAt` is added by the server and is the only value the client
 * may advance its `since` cursor to. It is deliberately NOT part of
 * `SyncRecordSchema`: a client cannot set it, and sending it would be a 400.
 */
export type PulledRecord = SyncRecordInput & { serverUpdatedAt: number };

export interface PullResponse {
  records: PulledRecord[];
  serverTime: number;
  /** Which account this session belongs to (A6). See PushResponse. */
  accountId: string;
  /**
   * I1/U6 — a counter support can bump to mean "pull everything again".
   *
   * The device stores it alongside its cursor. When the value it receives
   * differs from the one it stored, it resets the cursor to 0 and re-pulls the
   * whole account. Last-write-wins makes that idempotent: every record is
   * still compared on its own `updatedAt`, so a full re-pull cannot overwrite
   * anything newer, and pressing the button twice costs bandwidth and nothing
   * else.
   */
  epoch?: number;
  /**
   * Opaque continuation token. Present when more records are waiting; pass it
   * back as `?cursor=` to get the next page.
   */
  nextCursor?: string;
}

// ---------------------------------------------------------------------------
// Pull query
// ---------------------------------------------------------------------------

/**
 * The pull cursor is `serverUpdatedAt:store:recordId`.
 *
 * A plain `since=<ms>` cursor cannot page correctly: if more records share one
 * millisecond than fit in a page, advancing `since` past that millisecond drops
 * them and not advancing it loops forever. Ordering by the full sort key and
 * remembering where the page stopped has neither failure mode.
 */
export interface PullCursor {
  /** A server-clock value (`serverUpdatedAt`), never a client `updatedAt`. */
  updatedAt: number;
  store: string;
  recordId: string;
}

export function encodeCursor(cursor: PullCursor): string {
  return `${cursor.updatedAt}:${cursor.store}:${cursor.recordId}`;
}

export function decodeCursor(raw: string): PullCursor | null {
  const firstSep = raw.indexOf(":");
  if (firstSep < 0) return null;
  const secondSep = raw.indexOf(":", firstSep + 1);
  if (secondSep < 0) return null;

  const rawUpdatedAt = raw.slice(0, firstSep);
  const store = raw.slice(firstSep + 1, secondSep);
  const recordId = raw.slice(secondSep + 1);

  // `Number("")` is 0, so an empty numeric part has to be rejected explicitly.
  if (!/^\d+$/.test(rawUpdatedAt)) return null;
  const updatedAt = Number(rawUpdatedAt);
  if (!Number.isSafeInteger(updatedAt)) return null;
  if (!store || !recordId) return null;

  return { updatedAt, store, recordId };
}

/**
 * How far behind its high-water mark a device starts each pull.
 *
 * `serverUpdatedAt` is stamped from `Date.now()` when a push *arrives*, before
 * the handler awaits its reads and its upsert. So two pushes can commit out of
 * stamp order: a push stamped 10:00:00.000 that is still waiting on MySQL
 * commits after one stamped 10:00:00.040, and a device pulling in between
 * receives only the later one, advances its high-water mark to .040, and then
 * asks for `since=.040` forever — the earlier record is never delivered to it.
 *
 * Re-reading a trailing window closes that gap without a server change. It is
 * safe because applying a pulled record is idempotent last-write-wins
 * (`mergeIncoming` in ./merge.ts): a re-delivered record carries the same
 * `updatedAt` the device already holds and is ignored as `same-timestamp`, and
 * an older one is ignored as `local-newer`. The price is re-downloading
 * whatever was written in the last thirty seconds, which for one family's
 * health log is a handful of rows. Thirty seconds is far longer than any push
 * spends between being stamped and committing — one round trip to the
 * database — so it is not a figure anyone should need to tune.
 */
export const PULL_OVERLAP_MS = 30_000;

/**
 * The `since` a device should send, given the highest `serverUpdatedAt` it has
 * actually received. Never below zero, because the route rejects a negative
 * `since` with a 400.
 */
export function pullSince(highWater: number): number {
  return Math.max(0, highWater - PULL_OVERLAP_MS);
}

export const PullQuerySchema = z
  .object({
    since: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    limit: z.coerce.number().int().min(1).max(MAX_PULL_LIMIT).optional(),
    cursor: z.string().max(256).optional(),
  })
  .strict();

/** The only query params /api/v1/sync accepts. Anything else is a 400. */
export const PULL_ALLOWED_PARAMS = new Set(["since", "limit", "cursor"]);
