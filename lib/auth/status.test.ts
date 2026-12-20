import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import {
  ACCOUNT_RECHECK_INTERVAL_MS,
  AUTH_STATUS_OBSERVED_EVENT,
  AUTH_STATUS_REUSE_MS,
  observedStatusRevokes,
  LOCAL_ONLY,
  accountRecheckDue,
  grantCarriesTo,
  routeDropsAccountGrant,
  type HeldAccountGrant,
  clearAuthStatusCache,
  fetchAuthStatus,
  fetchAuthStatusOrNull,
  parseAuthStatus,
} from "./status";

describe("parseAuthStatus", () => {
  it("reads configured providers and the signed-in caller's own identifier", () => {
    expect(parseAuthStatus({ providers: ["google"], credentialsAvailable: true, signedIn: true, accountId: "owner" })).toEqual({
      providers: ["google"], credentialsAvailable: true, signedIn: true, accountRequired: true, accountId: "owner",
    });
  });
  it("never exposes an identifier for a signed-out caller", () => {
    expect(parseAuthStatus({ providers: ["google", "facebook"], credentialsAvailable: true, signedIn: false, accountId: "stale" })).toEqual({
      providers: ["google", "facebook"], credentialsAvailable: true, signedIn: false, accountRequired: true, accountId: null,
    });
  });
  it("drops unknown providers and retains legacy password login", () => {
    expect(parseAuthStatus({ providers: ["google", "myspace", 7, null], signedIn: false })).toEqual({
      ...LOCAL_ONLY, providers: ["google"],
    });
    expect(parseAuthStatus({ credentialsAvailable: true })).toEqual({ ...LOCAL_ONLY, credentialsAvailable: true });
  });
  it("fails closed when the server is unavailable or unreadable", () => {
    for (const body of [null, undefined, "<!doctype html>", 42, [], {}, { providers: "google" }, { signedIn: "yes" }]) {
      expect(parseAuthStatus(body)).toEqual(LOCAL_ONLY);
    }
  });
  it("only an explicit test-preview false can permit guest mode", () => {
    for (const accountRequired of [undefined, null, 0, "false"]) {
      expect(parseAuthStatus({ accountRequired }).accountRequired).toBe(true);
    }
    expect(parseAuthStatus({ accountRequired: false }).accountRequired).toBe(false);
  });
  it("rejects invalid ownership identities even with a signed-in flag", () => {
    for (const accountId of [null, 42, "", " ", "x".repeat(129)]) {
      expect(parseAuthStatus({ signedIn: true, accountId }).accountId).toBeNull();
    }
  });
  it("never treats truthy values as sessions or credentials", () => {
    expect(parseAuthStatus({ credentialsAvailable: "true", signedIn: "true" }).signedIn).toBe(false);
    expect(parseAuthStatus({ credentialsAvailable: 1, signedIn: 1 }).credentialsAvailable).toBe(false);
  });
});

describe("fetchAuthStatus sharing", () => {
  const signedIn = { providers: [], signedIn: true, accountId: "owner", accountRequired: true };
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

  beforeEach(() => {
    vi.useFakeTimers();
    clearAuthStatusCache();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    clearAuthStatusCache();
  });

  it("concurrent callers share one request", async () => {
    const fetchMock = vi.fn(async () => ok(signedIn));
    vi.stubGlobal("fetch", fetchMock);
    const [a, b, c] = await Promise.all([fetchAuthStatus(), fetchAuthStatus(), fetchAuthStatus()]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(a.accountId).toBe("owner");
    expect(b).toEqual(a);
    expect(c).toEqual(a);
  });

  it("reuses a successful answer inside the window, then asks again", async () => {
    const fetchMock = vi.fn(async () => ok(signedIn));
    vi.stubGlobal("fetch", fetchMock);
    await fetchAuthStatus();
    vi.advanceTimersByTime(AUTH_STATUS_REUSE_MS - 1);
    await fetchAuthStatus();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2);
    await fetchAuthStatus();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("never caches a failure: network error, non-2xx and bad body", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(new Response("nope", { status: 503 }))
      .mockResolvedValueOnce(new Response("<html>", { status: 200 }))
      .mockResolvedValue(ok(signedIn));
    vi.stubGlobal("fetch", fetchMock);
    expect(await fetchAuthStatus()).toEqual(LOCAL_ONLY);
    expect(await fetchAuthStatusOrNull()).toBeNull();
    expect(await fetchAuthStatusOrNull()).toBeNull();
    expect((await fetchAuthStatus()).signedIn).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("fresh bypasses the reuse window", async () => {
    let n = 0;
    const fetchMock = vi.fn(async () => ok({ ...signedIn, accountId: `acct-${++n}` }));
    vi.stubGlobal("fetch", fetchMock);
    expect((await fetchAuthStatus()).accountId).toBe("acct-1");
    expect((await fetchAuthStatus()).accountId).toBe("acct-1");
    expect((await fetchAuthStatus({ fresh: true })).accountId).toBe("acct-2");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("a request superseded by fresh cannot publish a stale answer", async () => {
    let release!: (r: Response) => void;
    const slow = new Promise<Response>((resolve) => { release = resolve; });
    const fetchMock = vi
      .fn()
      .mockReturnValueOnce(slow)
      .mockResolvedValue(ok({ providers: [], signedIn: false }));
    vi.stubGlobal("fetch", fetchMock);
    const stale = fetchAuthStatus();
    const current = await fetchAuthStatus({ fresh: true });
    expect(current.signedIn).toBe(false);
    release(ok(signedIn));
    expect((await stale).signedIn).toBe(true); // its own caller still gets its answer
    expect((await fetchAuthStatus()).signedIn).toBe(false); // but it did not become the shared one
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("clearAuthStatusCache drops the recent answer", async () => {
    const fetchMock = vi.fn(async () => ok(signedIn));
    vi.stubGlobal("fetch", fetchMock);
    await fetchAuthStatus();
    clearAuthStatusCache();
    await fetchAuthStatus();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("AccountEntryGate recheck policy (plan 1.3)", () => {
  const T = 1_800_000_000_000;
  const verified: HeldAccountGrant = { mode: "allowed", accountId: "owner", setupReady: true };

  it("a focus within 5 minutes of the last verification asks nothing", () => {
    expect(ACCOUNT_RECHECK_INTERVAL_MS).toBe(300_000);
    expect(accountRecheckDue(T, T)).toBe(false);
    expect(accountRecheckDue(T, T + 60_000)).toBe(false);
    expect(accountRecheckDue(T, T + 299_999)).toBe(false);
  });
  it("asks again after 5 minutes, before any verification, and when the clock is unreadable or went back", () => {
    expect(accountRecheckDue(T, T + 300_000)).toBe(true);
    expect(accountRecheckDue(0, T)).toBe(true);
    expect(accountRecheckDue(Number.NaN, T)).toBe(true);
    expect(accountRecheckDue(T, Number.NaN)).toBe(true);
    expect(accountRecheckDue(T, T - 1)).toBe(true);
  });
  it("carries a verified grant of the phone's owner to another private route", () => {
    expect(grantCarriesTo(verified, "owner", "/herramientas/diario")).toBe(true);
    expect(grantCarriesTo({ ...verified, mode: "offline" }, "owner", "/ajustes")).toBe(true);
    expect(grantCarriesTo({ ...verified, setupReady: false }, "owner", "/")).toBe(true);
  });
  it("never carries to a different or unknown owner, nor from an unverified state", () => {
    expect(grantCarriesTo(verified, "other", "/herramientas/diario")).toBe(false);
    expect(grantCarriesTo(verified, null, "/")).toBe(false);
    expect(grantCarriesTo(verified, undefined, "/")).toBe(false);
    for (const mode of ["checking", "rechecking", "mismatch", "unavailable"]) {
      expect(grantCarriesTo({ ...verified, mode }, "owner", "/")).toBe(false);
    }
    // Offline access always names an account; a null one is the test preview only.
    expect(grantCarriesTo({ ...verified, mode: "offline", accountId: null }, "owner", "/")).toBe(false);
    expect(grantCarriesTo({ ...verified, accountId: null }, null, "/ajustes")).toBe(true);
  });
  it("another screen hearing signed out or another account revokes; the same account or the preview does not", () => {
    expect(observedStatusRevokes({ ...LOCAL_ONLY }, "owner")).toBe(true);
    expect(observedStatusRevokes({ signedIn: true, accountId: "other", accountRequired: true }, "owner")).toBe(true);
    expect(observedStatusRevokes({ signedIn: true, accountId: null, accountRequired: true }, "owner")).toBe(true);
    expect(observedStatusRevokes({ signedIn: true, accountId: "owner", accountRequired: true }, "owner")).toBe(false);
    expect(observedStatusRevokes({ signedIn: false, accountRequired: false }, "owner")).toBe(false);
    expect(observedStatusRevokes({ ...LOCAL_ONLY }, null)).toBe(false);
    expect(observedStatusRevokes(null, "owner")).toBe(false);
  });
  it("announces each answer a screen receives, never a failed request", async () => {
    const seen: unknown[] = [];
    const target = new EventTarget();
    target.addEventListener(AUTH_STATUS_OBSERVED_EVENT, (event) => seen.push((event as CustomEvent).detail));
    vi.stubGlobal("window", target);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ signedIn: true, accountId: "owner" }), { status: 200 })));
    await fetchAuthStatusOrNull({ fresh: true });
    expect(seen).toEqual([expect.objectContaining({ signedIn: true, accountId: "owner" })]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 503 })));
    await fetchAuthStatusOrNull({ fresh: true });
    expect(seen).toHaveLength(1);
    vi.unstubAllGlobals();
    clearAuthStatusCache();
  });
  it("sends unfinished setup through the full check, and account pages drop the grant", () => {
    expect(grantCarriesTo({ ...verified, setupReady: false }, "owner", "/herramientas/diario")).toBe(false);
    for (const path of ["/cuenta", "/cuenta/verificar", "/borrar-cuenta"]) {
      expect(routeDropsAccountGrant(path)).toBe(true);
      expect(grantCarriesTo(verified, "owner", path)).toBe(false);
    }
    for (const path of ["/", "/guias", "/emergencia", "/cuentas-claras", "/borrar-cuenta-x"]) {
      expect(routeDropsAccountGrant(path)).toBe(false);
    }
  });
});
