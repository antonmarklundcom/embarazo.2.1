import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// Plan item 1.6 — sync limits per account, not per address.
//
// NextAuth cannot be imported under vitest's node environment, so the auth
// module is stubbed (as in ../sessionUnavailable.test.ts). No DATABASE_URL is
// set, so a request that gets past both limits answers 404 "sync no
// disponible" and nothing here can reach a database: anything that is not a
// 429 got through the limiter.

const session = vi.hoisted(() => ({ userId: null as string | null }));

vi.mock("@/lib/server/auth", () => ({
  isAuthAvailable: () => true,
  availableProviders: () => [],
  getSession: async () => (session.userId ? { user: { id: session.userId } } : null),
}));

import { GET } from "./route";
import { ACCOUNT_SYNC_LIMIT, CHEAP_READ_LIMIT } from "@/lib/rateLimit";

const env = process.env;
let run = 0;

beforeEach(() => {
  run += 1;
  process.env = { ...env };
  delete process.env.DATABASE_URL;
});

afterEach(() => {
  process.env = env;
  session.userId = null;
});

/** One pull as `userId` (or signed out) from `address`. */
async function pull(address: string, userId: string | null): Promise<number> {
  session.userId = userId;
  const res = await GET(new NextRequest("http://localhost/api/v1/sync?since=0", {
    headers: { "x-forwarded-for": address },
  }));
  return res!.status;
}

describe("/api/v1/sync limits per account (1.6)", () => {
  it("uses the plan's numbers", () => {
    expect(ACCOUNT_SYNC_LIMIT).toBe(30);
    expect(CHEAP_READ_LIMIT).toBe(300);
  });

  it("two users behind one address: neither is throttled by the other", async () => {
    const address = `10.16.${run}.1`;
    const ana = `ana-${run}`;
    const bea = `bea-${run}`;
    for (let i = 0; i < ACCOUNT_SYNC_LIMIT; i += 1) {
      expect(await pull(address, ana)).not.toBe(429);
    }
    // Ana has used her whole minute; Bea, on the same wifi, has used none of hers.
    expect(await pull(address, bea)).not.toBe(429);
    for (let i = 1; i < ACCOUNT_SYNC_LIMIT; i += 1) {
      expect(await pull(address, bea)).not.toBe(429);
    }
  });

  it("still throttles one account past its limit, from any address (opposite failure)", async () => {
    const user = `carla-${run}`;
    for (let i = 0; i < ACCOUNT_SYNC_LIMIT; i += 1) {
      expect(await pull(`10.16.${run}.${i + 10}`, user)).not.toBe(429);
    }
    expect(await pull(`10.16.${run}.200`, user)).toBe(429);
  });

  it("keeps a per-address limit before the session check (opposite failure)", async () => {
    const address = `10.16.${run}.2`;
    // Generous: far more than 30 signed-out requests are answered 401, not 429.
    for (let i = 0; i < CHEAP_READ_LIMIT; i += 1) {
      expect(await pull(address, null)).toBe(401);
    }
    // But a flood from one address is cut off, session or not.
    expect(await pull(address, null)).toBe(429);
    expect(await pull(address, `dora-${run}`)).toBe(429);
  });
});
