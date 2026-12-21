"use client";

import { useEffect, useState } from "react";

import { db } from "@/lib/db";
import { accountHeaders, ensureAccountLink } from "@/lib/sync/client";
import { PAUSE_CHANGED_EVENT, PAUSE_STATE_KEY } from "./state";

// Piece 0.13 — "Pausar el seguimiento", the phone half, rebuilt on the
// server-authority design (PR 186's review: the server only inferred the
// pause, so other phones kept notifying and an offline pause could leave the
// family seeing her week).
//
// `mibebe.pause.state` holds, for one account: the server's last confirmed
// pause (paused, revision) and a pause she tapped that the server has not
// confirmed yet (`pendingPauseId` and the revision she saw). Pausing applies
// on this phone at once and never waits for the network; it is retried on
// start, on `online` and before any publish until the server confirms.
// Resuming needs the server's yes. Not synced, not in the backup, cleared by
// device wipe and account deletion. A late response never recreates it.

const URL_PATH = "/api/v1/sharing";
/** The server's pause has not been seen on this phone yet. */
const UNKNOWN_REVISION = -1;

export interface PauseLocalState {
  /** Null for a phone with no account: then the pause is this phone's alone. */
  accountId: string | null;
  pregnancyId: string | null;
  /** The server's pause revision as last confirmed, or -1 when never seen. */
  revision: number;
  paused: boolean;
  /** A pause tapped here, not yet confirmed by the server. */
  pendingPauseId: string | null;
  /** The revision she saw when she tapped it (the server refuses a late pause). */
  pendingRevision: number | null;
  /** The server refused a pending pause because she resumed on another phone. */
  resumedElsewhere?: boolean;
}

export function readPauseState(): PauseLocalState | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(PAUSE_STATE_KEY) ?? "null") as Partial<PauseLocalState> | null;
    if (!parsed || typeof parsed.paused !== "boolean" || typeof parsed.revision !== "number") return null;
    return {
      accountId: typeof parsed.accountId === "string" ? parsed.accountId : null,
      pregnancyId: typeof parsed.pregnancyId === "string" ? parsed.pregnancyId : null,
      revision: parsed.revision,
      paused: parsed.paused,
      pendingPauseId: typeof parsed.pendingPauseId === "string" ? parsed.pendingPauseId : null,
      pendingRevision: typeof parsed.pendingRevision === "number" ? parsed.pendingRevision : null,
      resumedElsewhere: parsed.resumedElsewhere === true,
    };
  } catch {
    return null;
  }
}

function writePauseState(state: PauseLocalState): boolean {
  try {
    localStorage.setItem(PAUSE_STATE_KEY, JSON.stringify(state));
  } catch {
    return false;
  }
  // The screens listen for this; a missing listener never undoes the write.
  try {
    if (typeof window !== "undefined") window.dispatchEvent(new Event(PAUSE_CHANGED_EVENT));
  } catch {
    // no window (tests, workers)
  }
  return readPauseState()?.paused === state.paused;
}

/** Is tracking paused on this phone (server-confirmed or pending)? */
export function isPausedHere(): boolean {
  return readPauseState()?.paused === true;
}

/** React: the pause as this phone holds it, updated on every change. */
export function usePause(): { paused: boolean; pending: boolean; resumedElsewhere: boolean } {
  const [state, setState] = useState<PauseLocalState | null>(null);
  useEffect(() => {
    const read = () => setState(readPauseState());
    read();
    window.addEventListener(PAUSE_CHANGED_EVENT, read);
    window.addEventListener("storage", read);
    return () => {
      window.removeEventListener(PAUSE_CHANGED_EVENT, read);
      window.removeEventListener("storage", read);
    };
  }, []);
  return {
    paused: state?.paused === true,
    pending: Boolean(state?.pendingPauseId),
    resumedElsewhere: state?.resumedElsewhere === true,
  };
}

async function linkedAccount(): Promise<string | null> {
  try {
    return (await db().syncState.get("default"))?.accountId ?? null;
  } catch {
    return null;
  }
}

/**
 * What follows a change on this phone (push schedule, companion snapshot).
 * Wired by `components/SyncProvider.tsx`, so this module imports neither the
 * push nor the sharing client (both import it).
 */
let afterChange: (paused: boolean) => void = () => {};
export function onPauseChange(handler: (paused: boolean) => void): void {
  afterChange = handler;
}

export type PauseChange = "done" | "pending" | "failed";

/** Pause. Applies here at once; the server is told now or on the next retry. */
export async function pauseHere(): Promise<PauseChange> {
  const accountId = await linkedAccount();
  const current = readPauseState();
  const base = current && current.accountId === accountId ? current : {
    accountId, pregnancyId: null, revision: UNKNOWN_REVISION, paused: false,
    pendingPauseId: null, pendingRevision: null,
  };
  if (base.paused && !base.resumedElsewhere) return base.pendingPauseId ? "pending" : "done";
  const next: PauseLocalState = {
    ...base,
    paused: true,
    resumedElsewhere: false,
    pendingPauseId: accountId ? crypto.randomUUID() : null,
    pendingRevision: accountId ? base.revision : null,
  };
  if (!writePauseState(next)) return "failed";
  afterChange(true);
  if (!accountId) return "done"; // no account: this phone's pause only
  return (await flushPendingPause()) ? "done" : "pending";
}

export type ResumeChange = "done" | "needs-connection" | "conflict" | "failed";

/** Resume. Needs the server's yes; offline she stays paused and is told so. */
export async function resumeHere(): Promise<ResumeChange> {
  const state = readPauseState();
  if (!state?.paused) return "done";
  if (!state.accountId) {
    if (!writePauseState({ ...state, paused: false })) return "failed";
    afterChange(false);
    return "done";
  }
  const link = await ensureAccountLink();
  if (link.status === "no-session") {
    // Review: signed out, this phone no longer acts for the account, so the
    // pause must not be stuck here. Only this phone's copy is cleared; the
    // account's pause stays on the server and comes back on the next sign-in.
    if (!writePauseState({ ...state, accountId: null, paused: false, pendingPauseId: null, pendingRevision: null, revision: UNKNOWN_REVISION })) return "failed";
    afterChange(false);
    return "done";
  }
  if (link.status !== "linked" || link.accountId !== state.accountId) return "needs-connection";
  // A pause the server has not confirmed yet goes first, so the resume names it.
  if (state.pendingPauseId && !(await flushPendingPause())) return "needs-connection";
  const confirmed = readPauseState();
  if (!confirmed) return "failed";
  if (!confirmed.paused) return "done"; // the pause was refused (resumed elsewhere)
  let res: Response;
  try {
    res = await fetch(URL_PATH, {
      method: "POST",
      headers: accountHeaders(state.accountId),
      cache: "no-store",
      body: JSON.stringify({ action: "resume", revision: confirmed.revision }),
    });
  } catch {
    return "needs-connection";
  }
  const body = (await res.json().catch(() => null)) as { reason?: unknown; pause?: unknown; pregnancyId?: unknown } | null;
  if (res.ok) {
    await rememberServerPause(state.accountId, body, true);
    afterChange(false);
    return "done";
  }
  if (res.status === 409 && body?.reason === "pause-conflict") {
    await rememberServerPause(state.accountId, body, true);
    return "conflict";
  }
  return res.status === 409 ? "failed" : "needs-connection";
}

let flushing: Promise<boolean> | null = null;

/** Send a pending pause until the server confirms it. True when nothing is pending. */
export function flushPendingPause(): Promise<boolean> {
  flushing ??= flushNow().finally(() => { flushing = null; });
  return flushing;
}

async function flushNow(): Promise<boolean> {
  try {
    let state = readPauseState();
    if (state?.paused && !state.accountId && !state.pendingPauseId) {
      // Paused before this phone knew its account (signed in later, or the
      // link was not made yet): once linked, the account is told, so her other
      // phones and the schedules stop too.
      const link = await ensureAccountLink();
      if (link.status !== "linked") return true;
      const current = readPauseState();
      if (!current?.paused || current.accountId || current.pendingPauseId) return true;
      writePauseState({ ...current, accountId: link.accountId, revision: UNKNOWN_REVISION,
        pendingPauseId: crypto.randomUUID(), pendingRevision: UNKNOWN_REVISION });
      state = readPauseState();
    }
    if (!state?.pendingPauseId || !state.accountId) return true;
    const link = await ensureAccountLink();
    if (link.status !== "linked" || link.accountId !== state.accountId) return false;
    if (state.pendingRevision === null || state.pendingRevision < 0) {
      // Fix round 1 (finding 10): never send a pause without a revision. Read
      // the server's pause first and store the revision WITH the pending
      // pause, before any send; every retry then names that revision, so a
      // pause that reached the server once (its answer lost) is refused as
      // late after a later pause and resume, instead of applied again.
      const pinned = await pinPendingRevision(state);
      if (pinned === "settled") return true;
      if (!pinned) return false;
      state = pinned;
    }
    const res = await fetch(URL_PATH, {
      method: "POST",
      headers: accountHeaders(state.accountId!),
      cache: "no-store",
      body: JSON.stringify({ action: "pause", pauseId: state.pendingPauseId, revision: state.pendingRevision }),
    });
    const body = (await res.json().catch(() => null)) as { reason?: unknown } | null;
    if (res.ok) {
      await settlePause(state, body, false);
      return true;
    }
    if (res.status === 409 && body?.reason === "pause-conflict") {
      // A resume happened after the view she tapped from: the pause is not
      // applied. Show the server's state and say why, so she can pause again.
      await settlePause(state, body, true);
      afterChange(false);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Learn the server's pause for a pending pause tapped without it. Already
 * paused on the server (another phone, or this one's earlier attempt): the
 * pause is settled as done. Otherwise the server's revision is stored with the
 * pending pause. Null when the server could not be read (retried later).
 */
async function pinPendingRevision(state: PauseLocalState): Promise<PauseLocalState | "settled" | null> {
  const res = await fetch(URL_PATH, { headers: accountHeaders(state.accountId!), cache: "no-store" });
  if (!res.ok) return null;
  const body = (await res.json().catch(() => null)) as { views?: { role?: unknown; pregnancyId?: unknown; pause?: unknown }[] } | null;
  const owner = body?.views?.find((view) => view.role === "owner");
  const server = serverPause(owner ? { pause: owner.pause, pregnancyId: owner.pregnancyId } : null);
  if (!server) return null;
  const current = readPauseState();
  if (!current || current.pendingPauseId !== state.pendingPauseId || current.accountId !== state.accountId) return null;
  if (server.paused) {
    await settlePause(current, { pause: { paused: true, revision: server.revision }, pregnancyId: server.pregnancyId }, false);
    return "settled";
  }
  const pinned = { ...current, revision: server.revision, pendingRevision: server.revision, pregnancyId: server.pregnancyId ?? current.pregnancyId };
  return writePauseState(pinned) ? pinned : null;
}

async function settlePause(before: PauseLocalState, body: unknown, refused: boolean): Promise<void> {
  const server = serverPause(body);
  if (!server || !before.accountId || (await linkedAccount()) !== before.accountId) return;
  const current = readPauseState();
  if (!current || current.pendingPauseId !== before.pendingPauseId) return; // wiped or superseded
  writePauseState({
    accountId: before.accountId,
    pregnancyId: server.pregnancyId ?? current.pregnancyId,
    revision: server.revision,
    paused: server.paused,
    pendingPauseId: null,
    pendingRevision: null,
    resumedElsewhere: refused,
  });
}

function serverPause(body: unknown): { paused: boolean; revision: number; pregnancyId: string | null } | null {
  const value = body as { pause?: { paused?: unknown; revision?: unknown }; pregnancyId?: unknown } | null;
  const pause = value?.pause;
  if (!pause || typeof pause.paused !== "boolean" || typeof pause.revision !== "number") return null;
  return { paused: pause.paused, revision: pause.revision, pregnancyId: typeof value?.pregnancyId === "string" ? value.pregnancyId : null };
}

/**
 * Store the server's pause, as another phone (or this one) left it. A pending
 * pause on this phone is kept: only the server's answer to it clears it.
 * `force` is for the answer to this phone's own resume.
 */
export async function rememberServerPause(accountId: string, body: unknown, force = false): Promise<void> {
  const server = serverPause(body);
  if (!server || (await linkedAccount()) !== accountId) return;
  const current = readPauseState();
  // Another account's state is never touched; a phone-only pause (no account)
  // is adopted by `flushPendingPause`, not overwritten here; a phone-only
  // "not paused" (after a sign-out) gives way to the account's state.
  if (current && (current.accountId ? current.accountId !== accountId : current.paused)) return;
  const known = current?.accountId ? current : null;
  // Review: an answer older than what this phone already holds (a GET sent
  // before a pause or resume committed, arriving after its answer) changes
  // nothing. Every change bumps the revision, so older means stale.
  if (!force && known && known.revision >= 0 && server.revision <= known.revision) return;
  if (known?.pendingPauseId && !force) {
    writePauseState({ ...known, revision: server.revision, pregnancyId: server.pregnancyId ?? known.pregnancyId });
    return;
  }
  // A phone that never stored a pause was not paused: learning "not paused"
  // for the first time is no change (no resume publish, no push resync).
  const changed = (current?.paused ?? false) !== server.paused;
  writePauseState({
    accountId,
    pregnancyId: server.pregnancyId ?? known?.pregnancyId ?? null,
    revision: server.revision,
    paused: server.paused,
    pendingPauseId: null,
    pendingRevision: null,
    resumedElsewhere: force ? false : known?.resumedElsewhere ?? false,
  });
  if (changed && !force) afterChange(server.paused);
}
