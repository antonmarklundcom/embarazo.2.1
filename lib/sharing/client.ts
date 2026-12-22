"use client";

import { db, notDeleted } from "@/lib/db";
import { accountHeaders, ensureAccountLink, syncNow } from "@/lib/sync/client";
import { babyAge } from "@/lib/baby/age";
import { getCurrentWeek } from "@/lib/pregnancy";
import {
  buildSnapshot,
  type CompanionSnapshot,
  type MemberRole,
  type SharedTask,
} from "./fields";
import type { CheerId } from "./cheers";
import { MAX_BABY_AGE_WEEKS, type PublishPhase } from "./birth";
import { NOTHING_OPTIONAL, applyFieldChoices, parseFieldChoices, type ChoiceField, type FieldChoices } from "./choices";
import {
  SHARING_DEFAULTS,
  SHARING_LEVELS,
  SHARING_PENDING_KEY,
  applyLevels,
  emptyExtras,
  parsePreferences,
  withPendingOff,
  type SharedExtras,
  type SharingLevel,
  type SharingPreferences,
} from "./levels";

// BUILD-PLAN E1 — the owner's device is what publishes the companion view.
//
// The server cannot compute any of this: the week comes from an LMP that lives
// inside `syncRecords.payload`, which it never reads (§4.3). So the owner's
// device builds the snapshot and posts it, and that post is the only way any
// of these four values ever reaches the server in legible form.

const URL_PATH = "/api/v1/sharing";

export interface ReceivedCheer {
  cheerId: string;
  createdAt: number;
  seenAt: number | null;
}

export interface SharedView {
  pregnancyId: string;
  role: MemberRole;
  snapshot: CompanionSnapshot | null;
  members?: {
    userId: string;
    role: MemberRole;
    createdAt: string;
    /** K8 — the control this member said they would come to, if any. */
    accompanyingAt: number | null;
  }[];
  /** K8 — the caller's own "yo la acompaño" marker. Null on an owner view. */
  accompanyingAt?: number | null;
  /**
   * K2. Absent for a `family` member, and absent is not the same as empty: the
   * server declines to say whether anything is assigned, rather than saying
   * "nothing is".
   */
  tasks?: SharedTask[];
  /** K2. The owner's own inbox of ánimos; never present on a companion view. */
  cheers?: ReceivedCheer[];
  /**
   * K3. Present only on a `partner` view, and each field is null unless the
   * owner turned that level on. The server decides both — see
   * `readSnapshotFor`.
   */
  extras?: SharedExtras;
  /** 0.7. Owner view only: the server's levels and their revision. */
  sharing?: { revision: number; levels: SharingPreferences };
  /** Plan 2.9. Owner view only: which optional fields she shares. */
  fields?: FieldChoices;
}

/**
 * Build the snapshot from local data and send it.
 *
 * Reads only the fields it publishes. It deliberately does not take a
 * whole profile and pick fields out of it — the call site cannot accidentally
 * widen what gets sent, because there is nothing wider in scope.
 */
export async function publishCompanionSnapshot(): Promise<boolean> {
  try {
    // F01: this snapshot is built from the data on THIS phone. If that data
    // belongs to another account than the one signed in (a shared phone, an
    // account switch), publishing it would show one person's pregnancy to
    // another account's family. Same rule as sync (A6), same answer: nothing
    // is sent.
    const link = await ensureAccountLink();
    if (link.status !== "linked") return false;
    // 0.7: a switch-off the server has not confirmed goes first, always.
    await flushPendingSharing();
    // Stale revision: the 409 carried the server's levels (now stored), so
    // republish once with what the CURRENT levels allow. Plan 2.9: the same
    // when this phone did not know her field choices and has just learned them.
    let birthChecked = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      const result = await publishOnce(link.accountId, birthChecked);
      if (result === "ok" || result === "failed" || result === "held") return result === "ok";
      if (result === "check-birth") {
        // Plan 2.2: about to say something about a birth, or the family was
        // told of one this phone does not know. This phone may be behind (a
        // birth recorded or undone, or "Planeando", on another one). Sync
        // settles it; until it has, nothing is sent.
        if (birthChecked || (await syncNow({ waitForRunning: true })).outcome !== "ok") return false;
        birthChecked = true;
      }
    }
    return false;
  } catch {
    // No account, offline, or sharing not configured. All ordinary.
    return false;
  }
}

interface OwnSnapshot {
  snapshot: CompanionSnapshot;
  /** She recorded a birth on this phone (or it arrived through sync). */
  born: boolean;
  planning: boolean;
}

/** The snapshot as this phone has it, before her choices. The preview and the publish both start here. */
async function readOwnSnapshot(): Promise<OwnSnapshot> {
  const profile = notDeleted(await db().profile.toArray())[0];
  const pregnancy = notDeleted(await db().pregnancy.toArray())[0];
  const birthDate = typeof pregnancy?.birthDate === "number" ? pregnancy.birthDate : undefined;
  const snapshot = buildSnapshot({
    week: pregnancy?.lmpDate ? getCurrentWeek(pregnancy.lmpDate) : null,
    dueDate: pregnancy?.dueDate ?? null,
    nextAppointmentAt: profile?.nextAppointment ?? null,
    babyName: firstBabyName(profile),
    // The date itself stops here: only whole weeks go any further.
    babyAgeWeeks: birthDate === undefined ? undefined : Math.min(MAX_BABY_AGE_WEEKS, babyAge(birthDate).weeks),
    now: Date.now(),
  });
  return { snapshot, born: birthDate !== undefined, planning: profile?.mode === "planeando" };
}

async function publishOnce(
  accountId: string,
  /** Sync has just confirmed that this phone's records are current. */
  birthChecked: boolean,
): Promise<"ok" | "again" | "check-birth" | "held" | "failed"> {
  {
    // K3, then 0.7. The device applies the levels too, so a value whose level
    // is off never leaves the phone. The levels it applies are the SERVER's,
    // as last confirmed, minus any switch-off still pending; with none known
    // yet, nothing is shared. The publish carries only the revision: it never
    // carries authority over the levels.
    const known = readSharingState(accountId);
    const state = known && known.revision !== UNKNOWN_REVISION ? known : null;
    const preferences = state ? withPendingOff(state.levels, state.pendingOff) : { ...SHARING_DEFAULTS };
    // Plan 2.9: a field she left out never leaves the phone either, and one
    // whose choice this phone does not know yet counts as left out.
    const choices = known?.fields ?? null;
    const own = await readOwnSnapshot();
    if (own.born) {
      // Plan 2.2: in "Planeando" nothing is said about a birth, or about the
      // pregnancy before it. Companions keep what they last had.
      if (own.planning) return "held";
      if (!choices) {
        // Whether she agreed to share the birth is unknown here: ask first.
        await fetchSharedViews();
        return readSharingState(accountId)?.fields ? "again" : "held";
      }
      if (!choices.birth) return "held";
      // Another phone may have undone the birth or switched to "Planeando":
      // sync first, then read this phone's rows again. No sync, no message.
      if (!birthChecked) return "check-birth";
    } else if (choices?.birth && !birthChecked) {
      return "check-birth";
    }
    const phase: PublishPhase | undefined = own.born ? "born" : birthChecked && !own.planning ? "pregnancy" : undefined;
    const snapshot = applyFieldChoices(choices ?? NOTHING_OPTIONAL, own.snapshot);
    // Plan 2.2: her levels were a yes for the pregnancy, not for after it.
    const extras = own.born ? emptyExtras() : applyLevels(preferences, await readShareableExtras());

    const res = await fetch(URL_PATH, {
      method: "POST",
      headers: accountHeaders(accountId),
      cache: "no-store",
      body: JSON.stringify({
        action: "publish",
        ...onTheWire(snapshot),
        ...(phase ? { phase } : {}),
        revision: state?.revision ?? 0,
        extras,
      }),
    });
    if (res.ok) {
      const body = (await res.json()) as { kept?: unknown } | null;
      await rememberServerLevels(accountId, body, state);
      if (body?.kept === true) return own.born ? "held" : "check-birth";
      if (choices) return "ok";
      // First contact: this publish left the optional fields out. Send them
      // now if the server says she shares them and there is a value to send.
      const learned = applyFieldChoices(readSharingState(accountId)?.fields ?? NOTHING_OPTIONAL, own.snapshot);
      return learned.babyName !== null || learned.nextAppointmentAt !== null ? "again" : "ok";
    }
    if (res.status === 409) {
      const body = (await res.json().catch(() => null)) as { reason?: unknown } | null;
      if (body?.reason === "revision-conflict") {
        await rememberServerLevels(accountId, body, state);
        return "again";
      }
    }
    return "failed";
  }
}

// ---------------------------------------------------------------------------
// 0.7 (A07) — the levels: the server is the authority, a switch-off is a job
// ---------------------------------------------------------------------------
//
// `mibebe.sharing.pending` (SHARING_PENDING_KEY) holds, for ONE account and
// pregnancy: the server's last confirmed levels and revision, and the levels
// she switched off that the server has not confirmed yet. It is not synced.
//
// `profile.sharing` stays where it is as the phone's display copy, written
// from that state. A copy that arrives from another phone through sync is
// never an instruction to the server: no request is ever built from it.

/** The server's levels have not been seen yet on this phone: send nothing built from guesses. */
const UNKNOWN_REVISION = -1;

interface SharingState {
  accountId: string;
  pregnancyId: string | null;
  revision: number;
  levels: SharingPreferences;
  pendingOff: SharingLevel[];
  /** Plan 2.9: her field choices as the server last said, or null when it never has. */
  fields: FieldChoices | null;
}

function readSharingState(accountId?: string): SharingState | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(SHARING_PENDING_KEY) ?? "null") as Partial<SharingState> | null;
    if (!parsed || typeof parsed.accountId !== "string" || typeof parsed.revision !== "number") return null;
    if (accountId && parsed.accountId !== accountId) return null;
    return {
      accountId: parsed.accountId,
      pregnancyId: typeof parsed.pregnancyId === "string" ? parsed.pregnancyId : null,
      revision: parsed.revision,
      levels: parsePreferences(parsed.levels),
      pendingOff: Array.isArray(parsed.pendingOff)
        ? SHARING_LEVELS.filter((level) => parsed.pendingOff!.includes(level))
        : [],
      fields: parseFieldChoices(parsed.fields),
    };
  } catch {
    return null;
  }
}

function writeSharingState(state: SharingState): void {
  try {
    localStorage.setItem(SHARING_PENDING_KEY, JSON.stringify(state));
  } catch {
    // Storage blocked: the switch still applies to this publish.
  }
}

/** The phone's display copy (profile.sharing), from what may be shared now. */
async function writeDisplayCopy(levels: SharingPreferences): Promise<void> {
  const first = (await db().profile.toArray())[0];
  if (first?.id) await db().profile.update(first.id, { sharing: { ...levels } });
}

/** Is this phone still linked to `accountId`? A late answer after a wipe or account switch writes nothing. */
async function stillLinkedTo(accountId: string): Promise<boolean> {
  return (await db().syncState.get("default"))?.accountId === accountId;
}

function serverSharing(body: unknown): { pregnancyId: string | null; revision: number; levels: SharingPreferences; fields: FieldChoices | null } | null {
  const value = body as { sharing?: { revision?: unknown; levels?: unknown }; pregnancyId?: unknown; fields?: unknown } | null;
  const sharing = value?.sharing;
  if (!sharing || typeof sharing.revision !== "number") return null;
  return {
    pregnancyId: typeof value?.pregnancyId === "string" ? value.pregnancyId : null,
    revision: sharing.revision,
    levels: parsePreferences(sharing.levels),
    fields: parseFieldChoices(value?.fields),
  };
}

/**
 * Store the server's levels. A pending switch-off for the same account and
 * pregnancy is KEPT (only the server's confirmation clears it, in
 * `flushPendingSharing`). `before` is the state the request started from: if
 * it existed and is gone now (wiped, account deleted), nothing is recreated.
 */
async function rememberServerLevels(accountId: string, body: unknown, before: SharingState | null, pregnancyId?: string): Promise<void> {
  const server = serverSharing(body);
  if (!server) return;
  if (!(await stillLinkedTo(accountId))) return;
  const current = readSharingState(accountId);
  if (before && !current) return;
  const pregnancy = pregnancyId ?? server.pregnancyId ?? current?.pregnancyId ?? null;
  const samePregnancy = current && (current.pregnancyId === null || pregnancy === null || current.pregnancyId === pregnancy);
  const pendingOff = samePregnancy ? current.pendingOff : [];
  // An answer that does not mention the field choices leaves them as known.
  const fields = server.fields ?? (samePregnancy ? current.fields : null);
  writeSharingState({ accountId, pregnancyId: pregnancy, revision: server.revision, levels: server.levels, pendingOff, fields });
  await writeDisplayCopy(withPendingOff(server.levels, pendingOff));
}

export interface SharingLevelsView {
  /** What the switches show: the server's levels with pending switch-offs applied. */
  levels: SharingPreferences;
  /** Switch-offs saved on this phone that the server has not confirmed yet. */
  pendingOff: SharingLevel[];
  /** Whether this phone has ever seen the server's levels (needed to switch ON). */
  known: boolean;
}

/**
 * What the switches show. From the stored state when there is one (so an
 * owner who opens the app offline still sees, and can switch off, her
 * levels); otherwise from the profile copy.
 */
export async function readSharingView(): Promise<SharingLevelsView> {
  const accountId = (await db().syncState.get("default").catch(() => undefined))?.accountId;
  const state = accountId ? readSharingState(accountId) : null;
  if (state) {
    return {
      levels: withPendingOff(state.levels, state.pendingOff),
      pendingOff: state.pendingOff,
      known: state.revision !== UNKNOWN_REVISION,
    };
  }
  return { levels: await readSharingPreferences(), pendingOff: [], known: false };
}

export type SharingLevelChange =
  /** The server confirmed it. */
  | "done"
  /** OFF only: applied on this phone at once, retried until the server confirms. */
  | "pending"
  /** ON only: the levels changed on another phone; the switches now show the server's. */
  | "conflict"
  /** ON only: needs the server's yes, and there is no connection. */
  | "needs-connection"
  /** This phone's data belongs to another account: nothing was sent. */
  | "account-mismatch"
  | "failed";

/**
 * Switch one level. OFF never waits for the network: the phone stops sharing
 * the value at once, the switch-off is stored, and it is retried on start, on
 * `online` and before every publish until the server confirms. ON needs the
 * server's yes first.
 */
export async function switchSharingLevel(level: SharingLevel, on: boolean): Promise<SharingLevelChange> {
  const accountId = (await db().syncState.get("default"))?.accountId;
  if (!on) {
    if (!accountId) return "failed";
    // With no stored state the server's levels are unknown: revision -1
    // means "fetch them before sending anything". The synced profile copy is
    // only what the switches show; it is never sent (review finding).
    const state = readSharingState(accountId) ?? {
      accountId, pregnancyId: null, revision: UNKNOWN_REVISION, levels: await readSharingPreferences(), pendingOff: [], fields: null,
    };
    const next = { ...state, pendingOff: [...new Set([...state.pendingOff, level])] };
    writeSharingState(next);
    // Storage blocked: the switch-off cannot be kept or retried. Say so.
    if (!readSharingState(accountId)?.pendingOff.includes(level)) return "failed";
    await writeDisplayCopy(withPendingOff(next.levels, next.pendingOff));
    return (await flushPendingSharing()) ? "done" : "pending";
  }

  const link = await ensureAccountLink();
  if (link.status === "mismatch") return "account-mismatch";
  if (link.status !== "linked") return "needs-connection";
  const state = readSharingState(link.accountId);
  if (!state || state.revision === UNKNOWN_REVISION) {
    // Never saw the server's levels: learn them first (an owner view).
    await fetchSharedViews();
    const learned = readSharingState(link.accountId);
    if (!learned || learned.revision === UNKNOWN_REVISION) return "needs-connection";
    return switchSharingLevel(level, on);
  }
  const wanted = { ...withPendingOff(state.levels, state.pendingOff), [level]: true };
  const result = await postLevels(link.accountId, state.revision, wanted);
  if (result.kind === "ok") {
    await settleLevels(link.accountId, result.body, state, wanted);
    // She switched it back on and the server said yes: her earlier OFF for
    // this level is superseded, not to be sent again (review finding).
    const after = readSharingState(link.accountId);
    if (after?.pendingOff.includes(level)) {
      writeSharingState({ ...after, pendingOff: after.pendingOff.filter((pending) => pending !== level) });
      await writeDisplayCopy(after.levels);
    }
    return "done";
  }
  if (result.kind === "conflict") {
    await rememberServerLevels(link.accountId, result.body, state);
    return "conflict";
  }
  if (result.kind === "mismatch") return "account-mismatch";
  return result.kind === "offline" ? "needs-connection" : "failed";
}

type PostResult =
  | { kind: "ok"; body: unknown }
  | { kind: "conflict"; body: unknown }
  | { kind: "mismatch" }
  | { kind: "offline" }
  | { kind: "failed" };

async function postLevels(accountId: string, revision: number, levels: SharingPreferences): Promise<PostResult> {
  let res: Response;
  try {
    res = await fetch(URL_PATH, {
      method: "POST",
      headers: accountHeaders(accountId),
      cache: "no-store",
      body: JSON.stringify({ action: "set-levels", revision, levels }),
    });
  } catch {
    return { kind: "offline" };
  }
  const body = await res.json().catch(() => null) as { reason?: unknown } | null;
  if (res.ok) return { kind: "ok", body };
  // Two different 409s: a revision conflict carries the server's levels; an
  // account mismatch (F01) means this phone must send nothing at all.
  if (res.status === 409 && body?.reason === "revision-conflict") return { kind: "conflict", body };
  if (res.status === 409) return { kind: "mismatch" };
  return { kind: "failed" };
}

/**
 * The server confirmed `sent`: store its answer and clear every pending
 * switch-off it confirmed (a level the server now holds OFF). A switch-off
 * made on this phone while the request was in flight stays pending.
 */
async function settleLevels(accountId: string, body: unknown, before: SharingState, sent: SharingPreferences): Promise<void> {
  const server = serverSharing(body);
  if (!server || !(await stillLinkedTo(accountId))) return;
  const current = readSharingState(accountId);
  if (!current) return; // wiped or deleted meanwhile: never recreate it
  const pendingOff = current.pendingOff.filter((level) => server.levels[level] || sent[level]);
  writeSharingState({
    accountId,
    pregnancyId: server.pregnancyId ?? current.pregnancyId ?? before.pregnancyId,
    revision: server.revision,
    levels: server.levels,
    pendingOff,
    fields: server.fields ?? current.fields,
  });
  await writeDisplayCopy(withPendingOff(server.levels, pendingOff));
}

let flushing: Promise<boolean> | null = null;

/**
 * Send any pending switch-off until the server confirms it. On a revision
 * conflict the pending OFFs are applied on top of the server's CURRENT levels
 * and sent again (never a stale ON). Returns true when nothing is pending.
 */
export function flushPendingSharing(): Promise<boolean> {
  flushing ??= flushNow().finally(() => { flushing = null; });
  return flushing;
}

async function flushNow(): Promise<boolean> {
  try {
    const accountId = (await db().syncState.get("default"))?.accountId;
    if (!accountId) return true;
    let state = readSharingState(accountId);
    if (!state || state.pendingOff.length === 0) return true;
    const link = await ensureAccountLink();
    if (link.status !== "linked" || link.accountId !== accountId) return false;
    if (state.revision === UNKNOWN_REVISION) {
      // Learn the server's levels first; the pending OFFs are kept and then
      // applied on top of them.
      await fetchSharedViews();
      state = readSharingState(accountId);
      if (!state || state.revision === UNKNOWN_REVISION) return false;
    }
    for (let attempt = 0; attempt < 3 && state; attempt++) {
      const sent = withPendingOff(state.levels, state.pendingOff);
      const result = await postLevels(accountId, state.revision, sent);
      if (result.kind === "ok") {
        await settleLevels(accountId, result.body, state, sent);
        return (readSharingState(accountId)?.pendingOff.length ?? 0) === 0;
      }
      if (result.kind !== "conflict") return false;
      await rememberServerLevels(accountId, result.body, state);
      state = readSharingState(accountId);
    }
    return false;
  } catch {
    return false;
  }
}

let retryStarted = false;

/** Retry a pending switch-off on start and whenever the connection returns. */
export function startSharingRetry(): () => void {
  if (typeof window === "undefined" || retryStarted) return () => {};
  retryStarted = true;
  const onOnline = () => void flushPendingSharing();
  window.addEventListener("online", onOnline);
  void flushPendingSharing();
  return () => {
    retryStarted = false;
    window.removeEventListener("online", onOnline);
  };
}

// ---------------------------------------------------------------------------
// Plan 2.9 — what an invitation shares, and leaving a field out
// ---------------------------------------------------------------------------

export interface SharingPreview {
  /** What every companion is served: the real snapshot, with her choices applied. */
  snapshot: CompanionSnapshot;
  /** What only the pareja is served on top, with her levels applied. */
  extras: SharedExtras;
  levels: SharingPreferences;
  fields: FieldChoices;
  /**
   * Plan 2.2. `none`: no birth recorded. `told`: companions are served the
   * birth. `untold`: recorded, she has not agreed to share it, and nothing new
   * is sent. `held`: recorded, but in "Planeando" nothing new is sent.
   */
  birth: "none" | "told" | "untold" | "held";
}

/**
 * The preview, built by the same functions the publish uses. Null when this
 * phone does not know the server's choices: a guess would not be a preview.
 */
export async function readSharingPreview(): Promise<SharingPreview | null> {
  const accountId = (await db().syncState.get("default").catch(() => undefined))?.accountId;
  const state = accountId ? readSharingState(accountId) : null;
  if (!state?.fields) return null;
  const levels = withPendingOff(state.levels, state.pendingOff);
  const own = await readOwnSnapshot();
  return {
    snapshot: applyFieldChoices(state.fields, own.snapshot),
    // The server serves none of these after the birth.
    extras: own.born ? emptyExtras() : applyLevels(levels, await readShareableExtras()),
    levels,
    birth: !own.born ? "none" : own.planning ? "held" : state.fields.birth ? "told" : "untold",
    fields: state.fields,
  };
}

/**
 * Leave a field out, or share it again (plan 2.2: or say yes to telling them
 * about the birth, or take that back). The server's answer is what counts:
 * without it nothing changes, and the switch goes on showing what companions
 * still see. Nothing is queued, so an old request can never replay later.
 */
export async function switchSharedField(
  field: ChoiceField,
  shared: boolean,
): Promise<"done" | "needs-connection" | "account-mismatch" | "failed"> {
  try {
    const link = await ensureAccountLink();
    if (link.status === "mismatch") return "account-mismatch";
    if (link.status !== "linked") return "needs-connection";
    const before = readSharingState(link.accountId);
    let res: Response;
    try {
      res = await fetch(URL_PATH, {
        method: "POST",
        headers: accountHeaders(link.accountId),
        cache: "no-store",
        body: JSON.stringify({ action: "set-field", field, shared }),
      });
    } catch {
      return "needs-connection";
    }
    if (res.status === 409) return "account-mismatch";
    if (!res.ok) return "failed";
    await rememberServerLevels(link.accountId, await res.json(), before);
    if (readSharingState(link.accountId)?.fields?.[field] !== shared) return "failed";
    // Shared again: the server cleared the value, so send the current one.
    if (shared) await publishCompanionSnapshot();
    return "done";
  } catch {
    return "failed";
  }
}

/**
 * The values the levels can unlock, read from the device.
 *
 * Reads exactly the two stores K3 shares and nothing else, for the same reason
 * `buildSnapshot` takes plain values rather than a profile: there is no wider
 * object in scope for a call site to accidentally spread.
 */
async function readShareableExtras(): Promise<SharedExtras> {
  const extras = emptyExtras();

  const weights = notDeleted(await db().weightEntries.toArray()).sort(
    (a, b) => b.date - a.date,
  );
  const latestWeight = weights[0];
  if (latestWeight) {
    extras.weightGrams = Math.round(latestWeight.kg * 1000);
    extras.weightAt = latestWeight.date;
  }

  // Only a finished session: a counter that is still running is not a number
  // she has decided to stand behind.
  const kicks = notDeleted(await db().kickSessions.toArray())
    .filter((session) => session.completedAt)
    .sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0));
  const latestKicks = kicks[0];
  if (latestKicks) {
    extras.kickCount = latestKicks.count;
    extras.kickAt = latestKicks.completedAt ?? latestKicks.startedAt;
  }

  return extras;
}

/** Read the owner's stored levels off her profile row. */
export async function readSharingPreferences(): Promise<SharingPreferences> {
  try {
    const profile = notDeleted(await db().profile.toArray())[0];
    return parsePreferences(profile?.sharing);
  } catch {
    return { ...SHARING_DEFAULTS };
  }
}

/**
 * `updatedAt` is stamped by the server; sending it would be a 400. `born`
 * travels as `phase`, and the age only with it.
 */
function onTheWire(snapshot: CompanionSnapshot) {
  return {
    ...(snapshot.babyAgeWeeks === null ? {} : { babyAgeWeeks: snapshot.babyAgeWeeks }),
    week: snapshot.week,
    dueDate: snapshot.dueDate,
    nextAppointmentAt: snapshot.nextAppointmentAt,
    babyName: snapshot.babyName,
  };
}

function firstBabyName(profile: { babies?: unknown } | undefined): string | null {
  const babies = profile?.babies;
  if (!Array.isArray(babies)) return null;
  const first = babies[0] as { name?: unknown } | undefined;
  return typeof first?.name === "string" ? first.name : null;
}

export async function fetchSharedViews(): Promise<SharedView[]> {
  try {
    // K14: `no-store`, explicitly. K2's guarantee is that revoking a companion
    // cuts everything instantly, and that is only true if this answer is never
    // read from anywhere but the server. The service worker now refuses to
    // cache this path (`SESSION_BEARING_API` in app/sw.ts); this stops the
    // HTTP cache doing the same thing one layer down.
    const res = await fetch(URL_PATH, { cache: "no-store" });
    if (!res.ok) return [];
    const body = (await res.json()) as { views: SharedView[] };
    const views = body.views ?? [];
    // 0.7: the owner view carries the server's levels and revision. Store
    // them (keeping any pending switch-off) so the switches show the server's
    // state, and still work offline next time.
    const owner = views.find((view) => view.role === "owner");
    const accountId = (await db().syncState.get("default"))?.accountId;
    if (owner?.sharing && accountId) {
      await rememberServerLevels(accountId, { sharing: owner.sharing, fields: owner.fields }, null, owner.pregnancyId);
    }
    return views;
  } catch {
    return [];
  }
}

export async function createInviteCode(
  role: "partner" | "family",
): Promise<{ code: string; expiresAt: string } | null> {
  try {
    const res = await fetch(URL_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      body: JSON.stringify({ action: "invite", role }),
    });
    if (!res.ok) return null;
    return (await res.json()) as { code: string; expiresAt: string };
  } catch {
    return null;
  }
}

export async function acceptInviteCode(
  code: string,
): Promise<{ ok: boolean; reason?: string }> {
  try {
    const res = await fetch(URL_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      body: JSON.stringify({ action: "accept", code }),
    });
    return (await res.json()) as { ok: boolean; reason?: string };
  } catch {
    return { ok: false, reason: "offline" };
  }
}

export async function revokeMember(
  pregnancyId: string,
  userId: string,
): Promise<boolean> {
  try {
    const res = await fetch(URL_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      body: JSON.stringify({ action: "revoke-member", pregnancyId, userId }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// K2 — shared checklist items and ánimos
// ---------------------------------------------------------------------------

/**
 * Every call below returns a boolean rather than throwing, like the E1 calls
 * above it. A companion is on a phone in Paraguay: offline is the normal case,
 * not the error case, and the UI reverts its optimistic state instead of
 * showing a stack trace.
 */
async function post(body: unknown): Promise<boolean> {
  try {
    const res = await fetch(URL_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      body: JSON.stringify(body),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Owner: put a checklist item on the pareja's list. */
export function assignTaskToPartner(itemKey: string): Promise<boolean> {
  return post({ action: "assign-task", itemKey });
}

/** Owner: take it back off. */
export function unassignTaskFromPartner(itemKey: string): Promise<boolean> {
  return post({ action: "unassign-task", itemKey });
}

/** Partner: tick or un-tick an item the owner assigned. */
export function setSharedTaskDone(
  pregnancyId: string,
  itemKey: string,
  done: boolean,
): Promise<boolean> {
  return post({ action: "complete-task", pregnancyId, itemKey, done });
}

/** Companion: send one ánimo. */
export function sendCheer(
  pregnancyId: string,
  cheerId: CheerId,
): Promise<boolean> {
  return post({ action: "cheer", pregnancyId, cheerId });
}

/** Owner: acknowledge everything currently in the inbox. */
export function markCheersSeen(): Promise<boolean> {
  return post({ action: "cheers-seen" });
}

/**
 * K8 — companion: say you will be at this control, or take it back.
 *
 * The timestamp is the control being agreed to, not "the next one": if it
 * moves, the stored marker stops matching and everybody involved is told
 * nothing rather than something wrong.
 */
export function setAccompanying(
  pregnancyId: string,
  appointmentAt: number | null,
): Promise<boolean> {
  return post({ action: "accompany", pregnancyId, appointmentAt });
}
