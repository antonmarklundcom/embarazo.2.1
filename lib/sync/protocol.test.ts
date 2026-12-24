import { describe, expect, it } from "vitest";

import {
  MAX_PAYLOAD_BYTES,
  MAX_PULL_LIMIT,
  MAX_PUSH_RECORDS,
  PULL_ALLOWED_PARAMS,
  PULL_OVERLAP_MS,
  PullQuerySchema,
  PushRequestSchema,
  SyncRecordSchema,
  decodeCursor,
  encodeCursor,
  payloadBytes,
  pullSince,
  rejectionKind,
} from "./protocol";

// BUILD-PLAN A3, standing rule 4: new API surface gets a zod whitelist and
// tests. `/api/v1/sync` is the first route in this app that accepts a body, so
// the whitelist matters more here than on the read-only routes.

function record(over: Record<string, unknown> = {}) {
  return {
    store: "weightEntries",
    recordId: "w1",
    updatedAt: 1_000,
    payload: { kg: 61 },
    ...over,
  };
}

describe("push whitelist", () => {
  it("accepts a well-formed record", () => {
    expect(SyncRecordSchema.safeParse(record()).success).toBe(true);
  });

  it("rejects a store that does not sync", () => {
    // Photos never leave the device (§4.4) — the enum is what enforces it at
    // the boundary, so a client bug cannot upload one.
    expect(SyncRecordSchema.safeParse(record({ store: "photoEntries" })).success)
      .toBe(false);
    expect(SyncRecordSchema.safeParse(record({ store: "carnePhotos" })).success)
      .toBe(false);
  });

  it("rejects any field outside the envelope", () => {
    for (const extra of ["userId", "email", "role", "ip"]) {
      const parsed = SyncRecordSchema.safeParse(record({ [extra]: "x" }));
      expect(parsed.success, `${extra} must not be accepted`).toBe(false);
    }
  });

  it("rejects a non-positive or non-integer timestamp", () => {
    expect(SyncRecordSchema.safeParse(record({ updatedAt: 0 })).success).toBe(
      false,
    );
    expect(SyncRecordSchema.safeParse(record({ updatedAt: -1 })).success).toBe(
      false,
    );
    expect(SyncRecordSchema.safeParse(record({ updatedAt: 1.5 })).success).toBe(
      false,
    );
  });

  it("rejects an oversized payload", () => {
    const big = { note: "x".repeat(MAX_PAYLOAD_BYTES + 100) };
    expect(SyncRecordSchema.safeParse(record({ payload: big })).success).toBe(
      false,
    );
  });

  it("measures the payload in UTF-8 bytes, not characters (0.9)", () => {
    expect(payloadBytes({ n: "é" })).toBe(JSON.stringify({ n: "x" }).length + 1);
    expect(payloadBytes({ n: "🙂" })).toBe(JSON.stringify({ n: "x" }).length + 3);
    expect(payloadBytes(null)).toBe(0);
    // An emoji body: 21,846 emoji are 43,692 characters but 87,384 bytes.
    const emoji = { note: "🙂".repeat(21_846) };
    expect(JSON.stringify(emoji).length).toBeLessThan(MAX_PAYLOAD_BYTES);
    expect(SyncRecordSchema.safeParse(record({ payload: emoji })).success).toBe(false);
  });

  it("reads the reason kind, also from a server that sends none (0.9)", () => {
    expect(rejectionKind({ reasonKind: "too_large" })).toBe("too_large");
    expect(rejectionKind({ reason: "la fecha del dispositivo está muy adelantada" })).toBe("clock");
    expect(rejectionKind({ reason: "registro inválido" })).toBe("invalid");
    expect(rejectionKind({})).toBe("invalid");
    // A kind this phone does not know yet (a newer server) is not trusted.
    expect(rejectionKind({ reasonKind: "quota" as never })).toBe("invalid");
  });

  it("accepts a null payload — that is how a deletion travels", () => {
    const parsed = SyncRecordSchema.safeParse(
      record({ payload: null, deletedAt: 2_000 }),
    );
    expect(parsed.success).toBe(true);
  });

  it("caps how many records one request may carry", () => {
    const many = Array.from({ length: MAX_PUSH_RECORDS + 1 }, (_, i) =>
      record({ recordId: `w${i}` }),
    );
    expect(PushRequestSchema.safeParse({ records: many }).success).toBe(false);
  });

  it("rejects a body with anything other than `records`", () => {
    expect(
      PushRequestSchema.safeParse({ records: [], userId: "someone-else" })
        .success,
    ).toBe(false);
  });
});

describe("pull whitelist", () => {
  it("allows only since, limit and cursor", () => {
    expect([...PULL_ALLOWED_PARAMS].sort()).toEqual([
      "cursor",
      "limit",
      "since",
    ]);
  });

  it("rejects a limit above the cap", () => {
    expect(
      PullQuerySchema.safeParse({ since: 0, limit: MAX_PULL_LIMIT + 1 }).success,
    ).toBe(false);
  });

  it("coerces the numeric params, since they arrive as strings", () => {
    const parsed = PullQuerySchema.safeParse({ since: "1000", limit: "10" });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.since).toBe(1_000);
  });

  it("rejects an unknown param", () => {
    expect(
      PullQuerySchema.safeParse({ since: 0, department: "capital" }).success,
    ).toBe(false);
  });
});

describe("pull cursor", () => {
  it("round-trips", () => {
    const cursor = { updatedAt: 1_700, store: "weightEntries", recordId: "w1" };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
  });

  it("survives a record id containing a colon", () => {
    const cursor = {
      updatedAt: 5,
      store: "checklistState",
      recordId: "key:carne:v2",
    };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
  });

  it("returns null for junk rather than throwing", () => {
    for (const junk of ["", "abc", "1:", ":a:b", "x:store:id"]) {
      expect(decodeCursor(junk)).toBeNull();
    }
  });
});

describe("pullSince", () => {
  it("starts a fixed overlap behind the high-water mark, never below zero", () => {
    expect(PULL_OVERLAP_MS).toBe(30_000);
    expect(pullSince(0)).toBe(0);
    expect(pullSince(PULL_OVERLAP_MS - 1)).toBe(0);
    expect(pullSince(1_790_000_000_000)).toBe(
      1_790_000_000_000 - PULL_OVERLAP_MS,
    );
  });

  it("always yields a `since` the pull route accepts", () => {
    for (const mark of [0, 1, PULL_OVERLAP_MS, 1_790_000_000_000]) {
      expect(PullQuerySchema.safeParse({ since: pullSince(mark) }).success).toBe(
        true,
      );
    }
  });
});
