import { MySqlDialect } from "drizzle-orm/mysql-core";
import { NextRequest } from "next/server";

import { memoryPhotosBackend, type MemoryPhotosBackend } from "./memoryPhotosBackend";

// Wave 0 item 0.6 (correction 12) — what the photo tests need to run the REAL
// `/api/v1/photos` handlers: a database whose only real behaviour is the
// account lock (`withAccountWrite` locks the user row; here that is a FIFO
// mutex, so requests are ordered exactly as the lock orders them), the shared
// Map backend, and a Map bucket that records whether storage was ever called
// while the lock was held (correction 5: it must not be).
//
// The test file owns the `vi.mock` calls and points them at one of these.

export interface PhotoRouteFixture {
  session: string | null;
  users: Map<string, { id: string; deletedAt: Date | null }>;
  backend: MemoryPhotosBackend;
  bucket: Map<string, Uint8Array>;
  /** Object keys whose provider DELETE fails. */
  failDeletes: Set<string>;
  /** Every provider DELETE, in order. */
  deletes: string[];
  /** Every key an upload URL was signed for. */
  signed: string[];
  /** Storage calls made while the account lock was held. */
  storageInLock: number;
  inLock: boolean;
  failAll?: boolean;
  /** Runs inside a provider DELETE: what another request does meanwhile. */
  during?: (key: string) => void;
  database: unknown;
}

export function photoRouteFixture(): PhotoRouteFixture {
  const fixture: PhotoRouteFixture = {
    session: "u1",
    users: new Map(),
    backend: memoryPhotosBackend(),
    bucket: new Map(),
    failDeletes: new Set(),
    deletes: [],
    signed: [],
    storageInLock: 0,
    inLock: false,
    database: undefined,
  };
  const transaction = {
    select: () => ({ from: () => ({ where: (clause: unknown) => ({ limit: () => ({ for: async () => {
      const id = new MySqlDialect().sqlToQuery(clause as never).params[0] as string;
      const row = fixture.users.get(id);
      return row ? [{ ...row }] : [];
    } }) }) }) }),
  };
  let tail: Promise<void> = Promise.resolve();
  fixture.database = {
    transaction: <T,>(run: (tx: unknown) => Promise<T>): Promise<T> => {
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((done) => { release = done; });
      return previous.then(async () => {
        fixture.inLock = true;
        try {
          return await run(transaction);
        } finally {
          fixture.inLock = false;
          release();
        }
      });
    },
  };
  return fixture;
}

export function addUser(fixture: PhotoRouteFixture, id: string): void {
  fixture.users.set(id, { id, deletedAt: null });
}

/** A same-origin JSON request, as the app's own pages send it. */
export function photoRequest(method: "GET" | "POST", path: string, body?: unknown, account?: string): NextRequest {
  const headers: Record<string, string> = { "Sec-Fetch-Site": "same-origin" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (account) headers["X-Mibebe-Account"] = account;
  return new NextRequest(`http://app.test${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
