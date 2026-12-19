"use client";

import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";

import { recheckSyncSession, startSync } from "@/lib/sync/client";
import { startPhotoSync } from "@/lib/photos/client";
import { fetchSharedViews, publishCompanionSnapshot, startSharingRetry } from "@/lib/sharing/client";
import { applyPauseToPush } from "@/lib/push/client";
import { flushPendingPause, onPauseChange } from "@/lib/pausa/client";
import { db } from "@/lib/db";

/** 0.13: send a pending pause, then learn the server's pause (signed-in only). */
async function syncPauseFromServer(): Promise<void> {
  try {
    await flushPendingPause();
    // Only a phone already linked to an account asks; the link itself is made
    // by sync (claiming it here too raced the other callers).
    if ((await db().syncState.get("default"))?.accountId) await fetchSharedViews();
  } catch {
    // Offline or signed out: the next start or reconnect tries again.
  }
}

/**
 * BUILD-PLAN A3 — mounts the sync engine.
 *
 * It renders nothing and it asks nothing of the rest of the app. In
 * particular it does NOT need to know whether the user is signed in: finding
 * out server-side would mean reading the session cookie in a layout, which
 * would make every page dynamic and cost the 42 prerendered week pages. The
 * engine instead asks `/api/v1/auth-status` (a cheap, shared 200 answer) before
 * it ever touches `/api/v1/sync`, so a signed-out visitor on a public page
 * generates no 401. A phone that already carries a verified account goes
 * straight to sync as before. If a sign-in happens later in this tab (a soft
 * navigation does not remount this component) the route change below re-asks.
 */
export function SyncProvider() {
  useEffect(() => startSync(), []);
  const pathname = usePathname();
  const firstPath = useRef(pathname);
  useEffect(() => {
    // The mount above already ran the first check; only later route changes
    // can mean "just signed in". Free when a session is already confirmed.
    if (firstPath.current === pathname) return;
    firstPath.current = pathname;
    recheckSyncSession();
  }, [pathname]);
  // F10: photo backup runs by itself too — on open and on reconnect — so a new
  // phone restores and an offline photo uploads without touching the switch.
  // It asks for nothing when backup is off and no deletion is owed.
  useEffect(() => startPhotoSync(), []);
  // 0.7: a sharing level she switched off offline is retried on start and on
  // reconnect until the server confirms. Sends nothing when nothing is pending.
  useEffect(() => startSharingRetry(), []);
  // 0.13: what follows a pause or resume on this phone, and how every phone
  // of hers learns the server's pause (one sharing GET on start and on
  // reconnect, after any pending pause is sent). Until that answer arrives,
  // only the server's hold at dispatch protects her on this phone.
  useEffect(() => {
    onPauseChange((paused) => {
      void applyPauseToPush().catch(() => undefined);
      if (!paused) void publishCompanionSnapshot().catch(() => false);
    });
    const sync = () => void syncPauseFromServer();
    sync();
    window.addEventListener("online", sync);
    return () => window.removeEventListener("online", sync);
  }, []);
  return null;
}
