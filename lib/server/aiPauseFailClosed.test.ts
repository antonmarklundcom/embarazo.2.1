import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Wave 0 item 0.5 (A22) — the AI spending pause fails closed.
//
// `flags.test.ts` covers the store with no database (local-only mode). This
// file gives it a database whose flag read can be made to succeed or throw,
// and checks the one thing that costs money: when the read throws, paid image
// generation does not run. Every other flag keeps falling back to its
// default, exactly as before.

const flagTable = vi.hoisted(() => ({
  rows: [] as { key: string; value: number }[],
  fail: false,
}));

vi.mock("./db", () => ({
  isDatabaseConfigured: () => true,
  db: () => {
    throw new Error("not used here");
  },
  dbOrNull: () => ({
    select: () => ({
      from: () =>
        flagTable.fail
          ? Promise.reject(new Error("ECONNREFUSED"))
          : Promise.resolve(flagTable.rows),
    }),
  }),
}));

import { getFlags, invalidateFlagCache, isAiBabyPaused } from "./flags";
import { generateBabyImage, type ImageModel, type QuotaStore } from "./aiBaby";
import { defaultFlags } from "@/lib/flags/keys";
import type { ParentPhoto } from "@/lib/ai/babyImage";

const PHOTOS: ParentPhoto[] = [{ mimeType: "image/jpeg", data: "/9j/AAAA" }];
const NOW = new Date("2026-12-18T10:00:00Z");
const env = process.env;

function memoryStore() {
  const reserved: string[] = [];
  const store: QuotaStore = {
    async reserve(row) { reserved.push(row.id); },
    async release() {},
    async finish() {},
    async fail() {},
    async countForUser() { return 0; },
    async monthSpend() { return { succeededMicros: 0, pendingCount: 0 }; },
  };
  return { store, reserved };
}

function countingModel() {
  const calls = { n: 0 };
  const model: ImageModel = async () => {
    calls.n += 1;
    return { mimeType: "image/png", data: "generated" };
  };
  return { model, calls };
}

beforeEach(() => {
  process.env = {
    ...env,
    AI_BABY_ENABLED: "true",
    GEMINI_API_KEY: "test-key",
  };
  flagTable.rows = [];
  flagTable.fail = false;
  invalidateFlagCache();
});

afterEach(() => {
  process.env = env;
  invalidateFlagCache();
});

describe("a flag read that throws", () => {
  it("counts as paused", async () => {
    flagTable.fail = true;
    expect(await isAiBabyPaused()).toBe(true);
  });

  it("makes no paid generation call and reserves nothing", async () => {
    flagTable.fail = true;
    const { store, reserved } = memoryStore();
    const { model, calls } = countingModel();
    const result = await generateBabyImage(store, "u1", PHOTOS, model, NOW);
    // The same calm answer a pause gives: "no está disponible ahora mismo".
    expect(result).toEqual({ ok: false, failure: "disabled" });
    expect(calls.n).toBe(0);
    expect(reserved).toHaveLength(0);
  });

  it("an injected pause check that throws also counts as paused", async () => {
    const { store } = memoryStore();
    const { model, calls } = countingModel();
    const result = await generateBabyImage(store, "u1", PHOTOS, model, NOW, async () => {
      throw new Error("flag store down");
    });
    expect(result).toEqual({ ok: false, failure: "disabled" });
    expect(calls.n).toBe(0);
  });

  it("leaves every other flag at its default, as before", async () => {
    flagTable.fail = true;
    expect(await getFlags()).toEqual(defaultFlags());
  });
});

describe("a flag read that works behaves as before", () => {
  it("not paused: generation runs", async () => {
    flagTable.rows = [{ key: "ai_baby_paused", value: 0 }];
    expect(await isAiBabyPaused()).toBe(false);
    const { store } = memoryStore();
    const { model, calls } = countingModel();
    const result = await generateBabyImage(store, "u1", PHOTOS, model, NOW);
    expect(result.ok).toBe(true);
    expect(calls.n).toBe(1);
  });

  it("no row at all: the default, not paused", async () => {
    expect(await isAiBabyPaused()).toBe(false);
  });

  it("paused: refused with the same shape, no call", async () => {
    flagTable.rows = [{ key: "ai_baby_paused", value: 1 }];
    expect(await isAiBabyPaused()).toBe(true);
    const { store } = memoryStore();
    const { model, calls } = countingModel();
    const result = await generateBabyImage(store, "u1", PHOTOS, model, NOW);
    expect(result).toEqual({ ok: false, failure: "disabled" });
    expect(calls.n).toBe(0);
  });
});
