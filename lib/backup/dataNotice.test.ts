import { describe, expect, it } from "vitest";

import { dataNoticeReason } from "./dataNotice";

describe("dataNoticeReason", () => {
  it.each([
    [{ standalone: false, persisted: true, dismissed: false }, "notInstalled"],
    [{ standalone: false, persisted: false, dismissed: false }, "notInstalled"],
    [{ standalone: true, persisted: false, dismissed: false }, "notPersistent"],
    [{ standalone: null, persisted: false, dismissed: false }, "notPersistent"],
    // Opposite failures: installed and persistent, or unknown, is silence.
    [{ standalone: true, persisted: true, dismissed: false }, null],
    [{ standalone: true, persisted: null, dismissed: false }, null],
    [{ standalone: null, persisted: null, dismissed: false }, null],
    // Dismissed once, gone.
    [{ standalone: false, persisted: false, dismissed: true }, null],
  ] as const)("%o -> %s", (input, reason) => {
    expect(dataNoticeReason(input)).toBe(reason);
  });
});
