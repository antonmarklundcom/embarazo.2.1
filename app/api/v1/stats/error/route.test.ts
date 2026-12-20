import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const state = vi.hoisted(() => ({
  database: vi.fn(),
  record: vi.fn(),
  limited: vi.fn(() => false),
}));
vi.mock("@/lib/server/db", () => ({ dbOrNull: state.database }));
vi.mock("@/lib/server/errorStats", () => ({ recordError: state.record }));
vi.mock("@/lib/server/revision", () => ({ getRevision: () => "abc1234" }));
vi.mock("@/lib/rateLimit", () => ({
  clientKeyFromHeaders: () => "203.0.113.9",
  isRateLimited: state.limited,
}));

import { POST } from "./route";

const VALID = { group: "hoy", kind: "render", version: "abc1234" };

function post(body: unknown, headers: Record<string, string> = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return POST(new NextRequest("https://example.test/api/v1/stats/error", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: text,
  }));
}

beforeEach(() => {
  vi.resetAllMocks();
  state.limited.mockReturnValue(false);
  state.database.mockReturnValue({ fake: true });
  state.record.mockResolvedValue(undefined);
});

describe("POST /api/v1/stats/error", () => {
  it("counts a valid report with an empty 204 and the server's revision", async () => {
    const response = await post(VALID);
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect(state.record).toHaveBeenCalledWith({ fake: true }, VALID, "abc1234");
  });

  it("keys its own rate-limit bucket and answers 429 without counting", async () => {
    state.limited.mockReturnValue(true);
    expect((await post(VALID)).status).toBe(429);
    expect(state.limited).toHaveBeenCalledWith("errors:203.0.113.9");
    expect(state.record).not.toHaveBeenCalled();
  });

  it.each([
    ["a message", { ...VALID, message: "secret ana@example.com" }],
    ["a stack", { ...VALID, stack: "at /semana/12" }],
    ["a URL as group", { ...VALID, group: "/semana/12?u=ana" }],
    ["an arbitrary version", { ...VALID, version: "secret!" }],
    ["not JSON", "secret ana@example.com"],
  ])("refuses %s with a constant body that echoes nothing", async (_label, body) => {
    const response = await post(body);
    expect(response.status).toBe(400);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ error: "cuerpo inválido" });
    expect(text).not.toMatch(/secret|ana|semana/);
    expect(state.record).not.toHaveBeenCalled();
  });

  it("refuses an oversized body before parsing it", async () => {
    const big = { ...VALID, pad: "x".repeat(1000) };
    expect((await post(big)).status).toBe(400);
    expect((await post(VALID, { "content-length": "100000" })).status).toBe(400);
    expect(state.record).not.toHaveBeenCalled();
  });

  it("refuses a cross-site sender and a non-JSON content type (no simple CORS POST)", async () => {
    expect((await post(VALID, { "sec-fetch-site": "cross-site" })).status).toBe(400);
    expect((await post(VALID, { "sec-fetch-site": "same-site" })).status).toBe(400);
    expect((await post(VALID, { "content-type": "text/plain" })).status).toBe(400);
    expect(state.record).not.toHaveBeenCalled();
    // Opposite failure: the app's own request (same-origin, JSON) still counts,
    // and so does a client that sends no Sec-Fetch-Site at all.
    expect((await post(VALID, { "sec-fetch-site": "same-origin" })).status).toBe(204);
    expect((await post(VALID, { "content-type": "application/json; charset=utf-8" })).status).toBe(204);
    expect(state.record).toHaveBeenCalledTimes(2);
  });

  it("cuts off a body with no length header once it passes the cap", async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new TextEncoder().encode("x".repeat(200))); },
    });
    const response = await POST(new NextRequest("https://example.test/api/v1/stats/error", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      duplex: "half",
    } as ConstructorParameters<typeof NextRequest>[1]));
    expect(response.status).toBe(400);
    expect(state.record).not.toHaveBeenCalled();
  });

  it("answers a calm 204 before the migration (missing table) and with no database", async () => {
    state.record.mockRejectedValueOnce(Object.assign(new Error("Table 'errorStats' doesn't exist"), { code: "ER_NO_SUCH_TABLE", errno: 1146 }));
    const missing = await post(VALID);
    expect(missing.status).toBe(204);
    expect(await missing.text()).toBe("");
    state.database.mockReturnValue(null);
    expect((await post(VALID)).status).toBe(204);
  });

  it("answers 204, not 500, when the database is down", async () => {
    state.record.mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
    expect((await post(VALID)).status).toBe(204);
  });

  it("has no GET: the numbers are only on /admin/errores", async () => {
    const route = await import("./route");
    expect("GET" in route).toBe(false);
  });

  it("reads no session", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("./route.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/getSession|requireAdmin|cookies\(/);
  });
});
