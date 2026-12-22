"use client";

import { useEffect } from "react";

import { pushResyncPending, refreshWeeklyTips, watchModeChange } from "@/lib/push/client";

/** Fallback delay where `requestIdleCallback` is missing (Safari before 18). */
export const IDLE_FALLBACK_MS = 1_000;
/** An idle callback runs by this time even on a phone that is never idle. */
export const IDLE_TIMEOUT_MS = 5_000;

type IdleWindow = Pick<Window, "addEventListener" | "removeEventListener" | "setTimeout" | "clearTimeout"> & {
  document: Pick<Document, "readyState">;
  requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
  cancelIdleCallback?: (handle: number) => void;
};

/**
 * Plan item 1.2 — run `task` once the first screen is usable: after the
 * window's `load` event, and then when the main thread is idle.
 *
 * Installing the worker downloads the whole precache. Started from a mount
 * effect, that download competed with the first screen's own scripts and
 * pictures on a slow phone and a prepaid plan. Returns a cancel function for
 * the effect's cleanup.
 */
export function afterLoadAndIdle(task: () => void, win: IdleWindow = window): () => void {
  let cancelled = false;
  let idleHandle: number | undefined;
  let timer: number | undefined;

  const run = () => {
    if (!cancelled) task();
  };
  const whenIdle = () => {
    if (cancelled) return;
    if (typeof win.requestIdleCallback === "function") {
      idleHandle = win.requestIdleCallback(run, { timeout: IDLE_TIMEOUT_MS });
    } else {
      timer = win.setTimeout(run, IDLE_FALLBACK_MS);
    }
  };

  if (win.document.readyState === "complete") whenIdle();
  else win.addEventListener("load", whenIdle, { once: true });

  return () => {
    cancelled = true;
    win.removeEventListener("load", whenIdle);
    if (idleHandle !== undefined) win.cancelIdleCallback?.(idleHandle);
    if (timer !== undefined) win.clearTimeout(timer);
  };
}

// next.config.ts builds public/sw.js in production only (Serwist is disabled
// in dev). Serwist's own automatic registration is turned off there
// (`register: false`), so this is the one place the worker is registered;
// UpdateToast listens for the resulting "controllerchange" event.
export function ServiceWorkerRegistration() {
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    if (process.env.NODE_ENV !== "production") return;
    return afterLoadAndIdle(() => {
      navigator.serviceWorker.register("/sw.js").catch(() => {
        // Best-effort: the app works fully online without it.
      });
    });
  }, []);

  // PR-5b — top up the weekly `consejos` queue.
  //
  // Twelve weeks are enqueued at a time, so without this the tips stop for
  // anyone who has not opened Ajustes in three months. Here rather than in a
  // settings screen because it has to run for people who never visit one, and
  // it is a no-op — not even a request — for the large majority with no push
  // subscription at all.
  //
  // Outside the production guard above: the guard is about `/sw.js`, which
  // only exists in a production build. A device that already has a
  // subscription has one in every environment.
  useEffect(() => {
    void refreshWeeklyTips();
    // A change made without internet (switching to "Planeando" above all)
    // must reach the server as soon as the phone is back, not at next start.
    const retry = () => { if (pushResyncPending()) void refreshWeeklyTips(); };
    window.addEventListener("online", retry);
    const unwatch = watchModeChange();
    return () => {
      window.removeEventListener("online", retry);
      unwatch();
    };
  }, []);

  return null;
}
