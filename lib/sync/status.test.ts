import { describe, expect, it } from "vitest";
import { exportCompleteness, rejectedLine, syncStatusView } from "./status";

describe("honest account backup status", () => {
  it("does not claim a cloud copy is current after a failed pull with no local changes", () => {
    const view = syncStatusView({ running: false, pending: 0, lastSyncAt: 1, lastError: "HTTP 500" });
    expect(view.title).toContain("No pudimos");
    expect(view.description).toContain("incompleta");
    expect(view.retry).toBe(true);
  });
  it("distinguishes queued local records from active uploading", () => {
    const waiting = syncStatusView({ running: false, pending: 2 });
    expect(waiting.title).toContain("este teléfono");
    expect(waiting.title).not.toContain("Sincronizando");
    expect(syncStatusView({ running: true, pending: 2, lastError: "old" }).title).toContain("Sincronizando");
  });
  it("never calls an unread or never-synced store fully synchronized", () => {
    expect(syncStatusView({ running: false, pending: undefined }).title).toContain("Comprobando");
    expect(syncStatusView({ running: false, pending: 0 }).title).toContain("Todavía no");
  });
  it.each(["busy", "offline", "unavailable", "error"] as const)("requires a local-only choice for %s", outcome => {
    expect(exportCompleteness(outcome)).toBe("local-only");
  });
  it("refuses account mismatch and only marks a completed sync complete", () => {
    expect(exportCompleteness("account-mismatch")).toBe("refused");
    expect(exportCompleteness("ok")).toBe("complete");
  });
  it("calls a partial sync not complete, without making the export local-only (0.9)", () => {
    expect(exportCompleteness("partial")).toBe("partial");
  });
});

describe("records the account copy is missing (0.9)", () => {
  const done = { running: false, pending: 1, lastSyncAt: 1 };
  it("shows one line with the count, and offers the retry", () => {
    const view = syncStatusView({ ...done, rejected: { count: 1, byKind: { too_large: 1 } } });
    expect(view.rejected).toBe("Hay 1 registro que no pudimos guardar en tu cuenta.");
    expect(view.retry).toBe(true);
    expect(syncStatusView({ ...done, rejected: { count: 3, byKind: { invalid: 3 } } }).rejected)
      .toBe("Hay 3 registros que no pudimos guardar en tu cuenta.");
  });
  it("asks her to check the clock only for the clock kind", () => {
    expect(rejectedLine({ count: 2, byKind: { clock: 1, invalid: 1 } }))
      .toBe("Hay 2 registros que no pudimos guardar en tu cuenta. Revisá la fecha y hora del teléfono.");
    expect(rejectedLine({ count: 1, byKind: { too_large: 1 } })).not.toContain("fecha");
  });
  it("says nothing when nothing was refused, or while a sync runs (opposite failure)", () => {
    expect(syncStatusView({ running: false, pending: 0, lastSyncAt: 1 }).rejected).toBeUndefined();
    expect(syncStatusView({ running: false, pending: 0, lastSyncAt: 1 }).retry).toBe(false);
    expect(rejectedLine({ count: 0, byKind: {} })).toBeUndefined();
    expect(syncStatusView({ running: true, pending: 1, rejected: { count: 1, byKind: { clock: 1 } } }).rejected).toBeUndefined();
  });
});
