import { beforeEach, describe, expect, it, vi } from "vitest";

import { ERROR_REPORT_URL, reportClientError, resetErrorReportsForTests } from "./errorReport.client";

beforeEach(() => resetErrorReportsForTests());

describe("reportClientError", () => {
  it("sends three closed fields, without cookies, and nothing from the error", () => {
    const send = vi.fn(async () => new Response(null, { status: 204 }));
    const error = new Error("ana@example.com perdió el embarazo en la semana 12");
    error.stack = "at /semana/12?email=ana@example.com";
    expect(reportClientError(error, "render", "/semana/12?email=ana@example.com", send, "abc1234")).toBe(true);
    expect(send).toHaveBeenCalledOnce();
    const [url, init] = send.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(ERROR_REPORT_URL);
    expect(init.credentials).toBe("omit");
    expect(JSON.parse(init.body as string)).toEqual({ group: "semana", kind: "render", version: "abc1234" });
    expect(init.body as string).not.toMatch(/ana@|email|example|stack|perdió|\?/);
  });

  it("sends a (kind, group) once per page load, so a retry loop is not a request loop", () => {
    const send = vi.fn(async () => new Response(null));
    for (let i = 0; i < 10; i += 1) reportClientError(new Error("x"), "render", "/", send, "abc1234");
    expect(send).toHaveBeenCalledOnce();
  });

  it("caps distinct reports per page load", () => {
    const send = vi.fn(async () => new Response(null));
    for (const path of ["/", "/semana", "/ajustes", "/cuenta", "/familia", "/emergencia", "/privacidad"]) {
      reportClientError(new Error("x"), "render", path, send, "abc1234");
    }
    expect(send).toHaveBeenCalledTimes(5);
  });

  it("never throws into an error screen, whatever the network does", async () => {
    const rejects = vi.fn(async () => { throw new Error("offline"); });
    expect(() => reportClientError(new Error("x"), "root", "/", rejects, "abc1234")).not.toThrow();
    const throws = vi.fn(() => { throw new Error("sync"); }) as unknown as typeof fetch;
    expect(reportClientError(new Error("x"), "render", "/ajustes", throws, "abc1234")).toBe(false);
    expect(reportClientError(new Error("x"), "render", "/", null, "abc1234")).toBe(false);
    await Promise.resolve();
  });
});
