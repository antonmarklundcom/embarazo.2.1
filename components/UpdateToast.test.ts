import { describe, expect, it, vi } from "vitest";

import { watchForUpdates, type ContainerLike, type UpdateState } from "./UpdateToast";

// Plan item 1.4 — a new version waits, is offered, and is switched to only on
// her tap (or at the next cold start, which is the browser's job).

class FakeWorker {
  state: ServiceWorkerState = "installing";
  messages: unknown[] = [];
  private listeners: (() => void)[] = [];
  postMessage(message: unknown) { this.messages.push(message); }
  addEventListener(_type: string, listener: () => void) { this.listeners.push(listener); }
  become(state: ServiceWorkerState) { this.state = state; for (const l of this.listeners) l(); }
}

function setup({ controlled = true, waiting = false } = {}) {
  const updateFound: (() => void)[] = [];
  const registration = {
    waiting: null as FakeWorker | null,
    installing: null as FakeWorker | null,
    addEventListener: (_type: "updatefound", listener: () => void) => { updateFound.push(listener); },
  };
  if (waiting) {
    registration.waiting = new FakeWorker();
    registration.waiting.state = "installed";
  }
  const controllerListeners: (() => void)[] = [];
  const container = {
    controller: controlled ? {} : null,
    getRegistration: () => Promise.resolve(registration),
    ready: Promise.resolve(registration),
    addEventListener: (_type: "controllerchange", l: () => void) => { controllerListeners.push(l); },
    removeEventListener: vi.fn(),
  };
  const updates: UpdateState[] = [];
  const reload = vi.fn();
  const watcher = watchForUpdates(container as unknown as ContainerLike, (s) => updates.push(s), reload);
  return {
    registration, container, updates, reload, watcher,
    controllerChange: () => { for (const l of controllerListeners) l(); },
    newWorkerInstalls: () => {
      const worker = new FakeWorker();
      registration.installing = worker;
      for (const l of updateFound) l();
      worker.become("installed");
      registration.installing = null;
      registration.waiting = worker;
      return worker;
    },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("watchForUpdates", () => {
  it("offers a worker that was already waiting when the page opened", async () => {
    const t = setup({ waiting: true });
    await flush();
    expect(t.updates).toContain("waiting");
    expect(t.reload).not.toHaveBeenCalled();
  });

  it("offers a worker that finishes installing while she uses the app, and reloads nothing", async () => {
    const t = setup();
    await flush();
    expect(t.updates).toEqual([]);
    t.newWorkerInstalls();
    expect(t.updates).toEqual(["waiting"]);
    expect(t.reload).not.toHaveBeenCalled();
  });

  it("switches only on her tap: SKIP_WAITING, then one reload when control changes", async () => {
    const t = setup();
    await flush();
    const worker = t.newWorkerInstalls();
    t.watcher.apply();
    expect(worker.messages).toEqual([{ type: "SKIP_WAITING" }]);
    expect(t.reload).not.toHaveBeenCalled();
    t.controllerChange();
    t.controllerChange();
    expect(t.reload).toHaveBeenCalledTimes(1);
  });

  it("never reloads a tab when another tab switched; it offers a reload instead", async () => {
    const t = setup();
    await flush();
    t.newWorkerInstalls();
    t.registration.waiting = null; // the other tab's tap activated it
    t.controllerChange();
    expect(t.reload).not.toHaveBeenCalled();
    expect(t.updates).toEqual(["waiting", "activated"]);
    t.watcher.apply();
    expect(t.reload).toHaveBeenCalledTimes(1);
  });

  // The opposite failure: the first install is not an update.
  it("shows nothing on a first install", async () => {
    const t = setup({ controlled: false });
    await flush();
    t.newWorkerInstalls();
    t.container.controller = {};
    t.controllerChange();
    expect(t.updates).toEqual([]);
    expect(t.reload).not.toHaveBeenCalled();
  });

  it("does nothing after it is stopped", async () => {
    const t = setup();
    await flush();
    t.watcher.stop();
    t.newWorkerInstalls();
    t.controllerChange();
    expect(t.updates).toEqual([]);
    expect(t.reload).not.toHaveBeenCalled();
  });
});
