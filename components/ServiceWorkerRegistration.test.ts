import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/push/client", () => ({ refreshWeeklyTips: vi.fn() }));

import { IDLE_FALLBACK_MS, IDLE_TIMEOUT_MS, afterLoadAndIdle } from "./ServiceWorkerRegistration";

// Plan item 1.2 — the worker is registered after the first screen is usable.

function fakeWindow(readyState: DocumentReadyState, withIdle: boolean) {
  const listeners = new Map<string, () => void>();
  const idle: { callback: () => void; options?: { timeout: number } }[] = [];
  const timers: { callback: () => void; ms: number }[] = [];
  const win = {
    document: { readyState },
    addEventListener: vi.fn((type: string, listener: () => void) => listeners.set(type, listener)),
    removeEventListener: vi.fn((type: string) => listeners.delete(type)),
    setTimeout: vi.fn((callback: () => void, ms: number) => timers.push({ callback, ms })),
    clearTimeout: vi.fn(),
    ...(withIdle
      ? {
          requestIdleCallback: vi.fn((callback: () => void, options?: { timeout: number }) => idle.push({ callback, options })),
          cancelIdleCallback: vi.fn(),
        }
      : {}),
  };
  return {
    win: win as unknown as Parameters<typeof afterLoadAndIdle>[1],
    load: () => listeners.get("load")?.(),
    hasLoadListener: () => listeners.has("load"),
    idle,
    timers,
  };
}

describe("afterLoadAndIdle", () => {
  it("does nothing before the window has loaded", () => {
    const task = vi.fn();
    const fake = fakeWindow("interactive", true);
    afterLoadAndIdle(task, fake.win);
    expect(task).not.toHaveBeenCalled();
    expect(fake.idle).toHaveLength(0);
    expect(fake.hasLoadListener()).toBe(true);
  });

  it("waits for load, then for idle time", () => {
    const task = vi.fn();
    const fake = fakeWindow("loading", true);
    afterLoadAndIdle(task, fake.win);
    fake.load();
    expect(task).not.toHaveBeenCalled();
    expect(fake.idle).toHaveLength(1);
    expect(fake.idle[0]!.options).toEqual({ timeout: IDLE_TIMEOUT_MS });
    fake.idle[0]!.callback();
    expect(task).toHaveBeenCalledTimes(1);
  });

  it("goes straight to idle when the page has already loaded", () => {
    const task = vi.fn();
    const fake = fakeWindow("complete", true);
    afterLoadAndIdle(task, fake.win);
    expect(fake.hasLoadListener()).toBe(false);
    fake.idle[0]!.callback();
    expect(task).toHaveBeenCalledTimes(1);
  });

  // The opposite failure: a browser without requestIdleCallback must still
  // register the worker, or it never works offline.
  it("still runs where requestIdleCallback is missing", () => {
    const task = vi.fn();
    const fake = fakeWindow("complete", false);
    afterLoadAndIdle(task, fake.win);
    expect(fake.timers).toHaveLength(1);
    expect(fake.timers[0]!.ms).toBe(IDLE_FALLBACK_MS);
    fake.timers[0]!.callback();
    expect(task).toHaveBeenCalledTimes(1);
  });

  it("never runs after the effect is cleaned up", () => {
    const task = vi.fn();
    const before = fakeWindow("loading", true);
    afterLoadAndIdle(task, before.win)();
    before.load();
    expect(task).not.toHaveBeenCalled();

    const during = fakeWindow("complete", true);
    const cancel = afterLoadAndIdle(task, during.win);
    cancel();
    during.idle[0]!.callback();
    expect(task).not.toHaveBeenCalled();
  });
});
