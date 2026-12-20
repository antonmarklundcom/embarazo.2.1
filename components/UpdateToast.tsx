"use client";

import { useEffect, useRef, useState } from "react";

// Plan item 1.4 — calm updates.
//
// The service worker no longer calls skipWaiting (app/sw.ts). A new version
// installs in the background and WAITS while this tab is open, and this toast
// offers it: "Hay una versión nueva · Actualizar". Nothing reloads on its own,
// so a half-typed note or a running contraction timer is never thrown away.
//
// - Her tap posts SKIP_WAITING to the waiting worker. When it takes control
//   ("controllerchange") this tab reloads, once, onto the new build.
// - Another tab tapped first: this tab is now controlled by the new worker but
//   still runs the previous build's JavaScript. It shows the same toast, and
//   the tap only reloads. It never reloads by itself.
// - She never taps: the waiting worker takes over at the next cold start,
//   when no tab of the app is left open. That is the browser's own rule.
// - First install: the first "controllerchange" is not an update (there was no
//   controller before), so it shows nothing.

type WorkerLike = Pick<ServiceWorker, "state" | "postMessage" | "addEventListener">;
type RegistrationLike = {
  waiting: WorkerLike | null;
  installing: WorkerLike | null;
  addEventListener: (type: "updatefound", listener: () => void) => void;
};
export type ContainerLike = {
  controller: unknown;
  getRegistration: () => Promise<RegistrationLike | undefined>;
  ready: Promise<RegistrationLike>;
  addEventListener: (type: "controllerchange", listener: () => void) => void;
  removeEventListener: (type: "controllerchange", listener: () => void) => void;
};

export type UpdateState = "waiting" | "activated";

export interface UpdateWatcher {
  /** Her tap on "Actualizar". */
  apply: () => void;
  stop: () => void;
}

/** Watches for a new service worker and switches to it only when asked. */
export function watchForUpdates(
  container: ContainerLike,
  onUpdate: (state: UpdateState) => void,
  reload: () => void,
): UpdateWatcher {
  let stopped = false;
  let hadController = !!container.controller;
  let tapped = false;
  let reloaded = false;
  let registration: RegistrationLike | undefined;
  const tracked = new Set<RegistrationLike>();

  const offerIfWaiting = (worker: WorkerLike | null) => {
    if (!stopped && worker && worker.state === "installed" && container.controller) onUpdate("waiting");
  };
  const track = (found: RegistrationLike | undefined) => {
    if (!found || stopped) return;
    registration = found;
    if (tracked.has(found)) return;
    tracked.add(found);
    offerIfWaiting(found.waiting);
    found.addEventListener("updatefound", () => {
      const worker = found.installing;
      worker?.addEventListener("statechange", () => offerIfWaiting(worker));
    });
  };

  const onControllerChange = () => {
    if (stopped) return;
    if (!hadController) {
      hadController = true;
      return;
    }
    if (tapped) {
      if (!reloaded) {
        reloaded = true;
        reload();
      }
      return;
    }
    onUpdate("activated");
  };

  container.addEventListener("controllerchange", onControllerChange);
  void container.getRegistration().then(track, () => undefined);
  // The worker is registered after load and idle (ServiceWorkerRegistration),
  // so the registration may not exist yet when this mounts.
  void container.ready.then(track, () => undefined);

  return {
    apply() {
      tapped = true;
      const waiting = registration?.waiting;
      if (waiting) waiting.postMessage({ type: "SKIP_WAITING" });
      else if (!reloaded) {
        // Already switched by another tab: only this page is out of date.
        reloaded = true;
        reload();
      }
    },
    stop() {
      stopped = true;
      container.removeEventListener("controllerchange", onControllerChange);
    },
  };
}

export function UpdateToast() {
  const [visible, setVisible] = useState(false);
  const watcher = useRef<UpdateWatcher | null>(null);

  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const current = watchForUpdates(
      navigator.serviceWorker as unknown as ContainerLike,
      () => setVisible(true),
      () => window.location.reload(),
    );
    watcher.current = current;
    return () => {
      current.stop();
      watcher.current = null;
    };
  }, []);

  if (!visible) return null;

  return (
    <div
      className="fixed inset-x-4 z-50 flex items-center justify-between gap-3 rounded-tile border border-line bg-white p-3.5 shadow-soft"
      style={{ bottom: "calc(env(safe-area-inset-bottom) + 88px)" }}
      role="status"
    >
      <p className="text-sm font-semibold text-ink">Hay una versión nueva</p>
      <button
        type="button"
        onClick={() => watcher.current?.apply()}
        className="shrink-0 rounded-full bg-terracotta px-4 py-2 text-sm font-extrabold text-white transition active:scale-95"
      >
        Actualizar
      </button>
    </div>
  );
}
