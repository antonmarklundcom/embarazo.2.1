import { describe, expect, it } from "vitest";

import { MAX_PAYLOAD_BYTES, partitionRecords } from "./protocol";

// N3 — one record the server will not take must not sink the whole batch.

const good = (recordId: string) => ({
  store: "weightEntries",
  recordId,
  updatedAt: 1_760_000_000_000,
  deletedAt: null,
  payload: { kg: 61 },
});

describe("partitionRecords", () => {
  it("keeps the valid records and rejects only the invalid one", () => {
    const { valid, rejected } = partitionRecords([
      good("a"),
      { ...good("pre-v5"), updatedAt: 0 },
      good("b"),
    ]);
    expect(valid.map((r) => r.recordId)).toEqual(["a", "b"]);
    expect(rejected).toEqual([
      { store: "weightEntries", recordId: "pre-v5", outcome: "rejected", reason: "registro inválido", reasonKind: "invalid" },
    ]);
  });

  it("rejects an oversized body on its own", () => {
    const big = { ...good("big"), payload: { note: "x".repeat(MAX_PAYLOAD_BYTES) } };
    const { valid, rejected } = partitionRecords([big, good("ok")]);
    expect(valid.map((r) => r.recordId)).toEqual(["ok"]);
    expect(rejected[0]?.recordId).toBe("big");
    expect(rejected[0]?.reasonKind).toBe("too_large");
  });

  // 0.9: the limit is in UTF-8 bytes. `{"note":"…"}` is 11 bytes of wrapping.
  const note = (text: string) => ({ ...good("accents"), payload: { note: text } });
  const WRAP = 11;

  it("rejects a body under the limit in characters but over it in bytes", () => {
    const text = "é".repeat((MAX_PAYLOAD_BYTES - WRAP - 1) / 2 + 1); // 32,763 "é": 65,537 bytes
    expect(JSON.stringify(note(text).payload).length).toBeLessThan(MAX_PAYLOAD_BYTES);
    expect(new TextEncoder().encode(JSON.stringify(note(text).payload)).byteLength).toBe(MAX_PAYLOAD_BYTES + 1);
    const { valid, rejected } = partitionRecords([note(text)]);
    expect(valid).toHaveLength(0);
    expect(rejected[0]).toMatchObject({ recordId: "accents", reasonKind: "too_large" });
  });

  it("accepts an accented body exactly at the limit in bytes (opposite failure)", () => {
    const text = "é".repeat((MAX_PAYLOAD_BYTES - WRAP - 1) / 2) + "a";
    expect(new TextEncoder().encode(JSON.stringify(note(text).payload)).byteLength).toBe(MAX_PAYLOAD_BYTES);
    const { valid, rejected } = partitionRecords([note(text)]);
    expect(rejected).toHaveLength(0);
    expect(valid).toHaveLength(1);
  });

  it("survives a record that is not even an object", () => {
    const { valid, rejected } = partitionRecords([null, 42, good("ok")]);
    expect(valid).toHaveLength(1);
    expect(rejected).toHaveLength(2);
  });
});
