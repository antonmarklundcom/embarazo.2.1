import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as authClient from "@/lib/auth/access.client";
import { clearOfflineAccess, rememberVerifiedAccount, VERIFIED_KEY } from "@/lib/auth/access.client";
import { db, softDelete } from "@/lib/db";
import {
  EMERGENCY_CONSENT_KEY, emergencyDetails, observePublicPageAccess,
  saveEmergencyContact, setEmergencyConsent, type OwnerAccess,
} from "./usePublicPageAccess";

const linked = (accountId: string) => db().syncState.put({ key: "default", lastPulledAt: 0, accountId });
const online = () => Response.json({ signedIn: true, accountId: "owner" });
const offline = () => { throw new TypeError("offline"); };
const signedOut = () => Response.json({ signedIn: false, accountId: null });
let stop: () => void;
const publish = vi.fn<Parameters<typeof observePublicPageAccess>[0]>();
const latest = () => publish.mock.lastCall?.[0];
const mode = () => latest()?.mode;

function start(reply: (init: RequestInit) => Response | Promise<Response>) {
  const request = vi.fn(async (_url: string, init: RequestInit) => reply(init));
  vi.stubGlobal("fetch", request);
  stop = observePublicPageAccess(publish);
  return request;
}
async function ownerAccess(): Promise<OwnerAccess> {
  await vi.waitFor(() => expect(mode()).toBe("owner"));
  const access = latest();
  if (access?.mode !== "owner") throw new Error("missing owner");
  return access;
}
function otherTabSignsOut() {
  localStorage.removeItem(VERIFIED_KEY);
  window.dispatchEvent(Object.assign(new Event("storage"), { key: VERIFIED_KEY, newValue: null }));
}

beforeEach(async () => {
  publish.mockClear();
  const values = new Map<string, string>();
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  await linked("owner");
});

afterEach(async () => {
  stop?.();
  vi.restoreAllMocks();
  vi.useRealTimers();
  await db().profile.clear();
  await db().clinical.clear();
  vi.unstubAllGlobals();
});

describe("public page access subscription", () => {
  it.each([401, 403, 503, "offline", "timeout"])("allows only consented details after %s", async failure => {
    localStorage.setItem(EMERGENCY_CONSENT_KEY, "owner");
    if (failure === 401 || failure === 403) rememberVerifiedAccount("owner");
    if (failure === "timeout") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const request = start(({ signal }) => {
      if (failure === "offline") return offline();
      if (failure === "timeout") return new Promise<Response>((_, reject) => {
        signal!.addEventListener("abort", () => reject(new DOMException("timeout", "AbortError")));
      });
      return new Response(null, { status: Number(failure) });
    });
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    if (failure === "timeout") await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(latest()).toEqual({ mode: "consented", accountId: "owner" }));
    expect(localStorage.getItem(VERIFIED_KEY)).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each(["owner", "consented"])("preserves the %s subtree through overlapping focus and online checks", async initial => {
    localStorage.setItem(EMERGENCY_CONSENT_KEY, "owner");
    const request = start(initial === "owner" ? online : signedOut);
    await vi.waitFor(() => expect(mode()).toBe(initial));
    const before = latest();
    publish.mockClear();
    let finish!: (reply: Response) => void;
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    request.mockReturnValue(pending);
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("online"));
    expect(publish.mock.calls.some(([state]) => state.mode === "public")).toBe(false);
    if (before?.mode === "owner") expect(before.current()).toBe(true);
    finish(initial === "owner" ? online() : signedOut());
    await vi.waitFor(() => expect(mode()).toBe(initial));
    expect(publish.mock.calls.every(([state]) => state.mode === initial)).toBe(true);
    if (before?.mode === "owner") {
      expect(before.current()).toBe(true);
      clearOfflineAccess();
      expect(before.signal.aborted).toBe(true);
    }
  });

  it("keeps the owner's offline grant when IndexedDB throws during binding", async () => {
    rememberVerifiedAccount("owner");
    const cached = localStorage.getItem(VERIFIED_KEY);
    const bind = vi.spyOn(authClient, "bindVerifiedDeviceAccount").mockRejectedValueOnce(new Error("storage"));
    start(online);
    await vi.waitFor(() => expect(bind).toHaveBeenCalled());
    expect(localStorage.getItem(VERIFIED_KEY)).toBe(cached);
    await ownerAccess();
  });

  it("does not revoke a bound device's grant for the gate's account-free preview", async () => {
    rememberVerifiedAccount("owner");
    const cached = localStorage.getItem(VERIFIED_KEY);
    const request = start(() => Response.json({ accountRequired: false, signedIn: false }));
    await vi.waitFor(() => expect(request).toHaveBeenCalled());
    expect(localStorage.getItem(VERIFIED_KEY)).toBe(cached);
    expect(mode()).toBe("public");
  });

  it.each(["storage", "same-tab"])("rechecks after %s revocation without waiting for focus", async event => {
    localStorage.setItem(EMERGENCY_CONSENT_KEY, "owner");
    const request = start(online);
    const editor = await ownerAccess();
    request.mockImplementation(async () => signedOut());
    if (event === "storage") {
      localStorage.removeItem(VERIFIED_KEY);
      localStorage.removeItem(EMERGENCY_CONSENT_KEY);
      window.dispatchEvent(Object.assign(new Event("storage"), { key: null }));
    } else clearOfflineAccess();
    expect(editor.signal.aborted).toBe(true);
    await vi.waitFor(() => {
      expect(request).toHaveBeenCalledTimes(2);
      expect(mode()).toBe(event === "storage" ? "public" : "consented");
    });
  });

  it.each([401, 403, 200])("denial %i defeats a cached grant", async status => {
    rememberVerifiedAccount("owner");
    start(() => status === 200 ? signedOut() : new Response(null, { status }));
    await vi.waitFor(() => expect(localStorage.getItem(VERIFIED_KEY)).toBeNull());
    expect(publish.mock.calls.every(([state]) => state.mode === "public")).toBe(true);
  });

  it("allows emergency reads and edits in local preview only while the phone is unbound", async () => {
    const preview = () => Response.json({ accountRequired: false, signedIn: false });
    await db().syncState.clear();
    const id = await db().profile.add({ createdAt: 1, sanatorioName: "Original" });
    start(preview);
    await vi.waitFor(() => expect(mode()).toBe("localPreview"));
    const editor = latest();
    if (editor?.mode !== "localPreview") throw new Error("missing preview");
    expect(await saveEmergencyContact(editor, id, { sanatorioName: "Edited" })).toBe(true);
    expect(await emergencyDetails(editor.accountId)).toMatchObject({ id, sanatorioName: "Edited" });
    await linked("owner");
    expect(await emergencyDetails(editor.accountId)).toBeNull();
    expect(await saveEmergencyContact(editor, id, { sanatorioName: "Late" })).toBe(false);
    await vi.waitFor(() => expect(latest()).toEqual({ mode: "public" }));
    expect(editor.current()).toBe(false);
    expect((await db().profile.get(id))?.sanatorioName).toBe("Edited");
  });

  it("ends the unbound preview when an account becomes required", async () => {
    await db().syncState.clear();
    const request = start(() => Response.json({ accountRequired: false, signedIn: false }));
    await vi.waitFor(() => expect(mode()).toBe("localPreview"));
    const editor = latest();
    if (editor?.mode !== "localPreview") throw new Error("missing preview");
    request.mockImplementation(async () => Response.json({ accountRequired: true, signedIn: false }));
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(mode()).toBe("public"));
    expect(editor.signal.aborted).toBe(true);
    expect(await db().syncState.get("default")).toBeUndefined();
  });

  it("expires an already open offline editor without needing a focus event", async () => {
    localStorage.setItem(VERIFIED_KEY, JSON.stringify({ accountId: "owner", at: Date.now() - 7 * 86400000 + 500 }));
    start(offline);
    const access = await ownerAccess();
    await vi.waitFor(() => expect(mode()).toBe("public"), { timeout: 2000 });
    expect(access.current()).toBe(false);
  });

  it("rejects an expired grant even when offline", async () => {
    localStorage.setItem(VERIFIED_KEY, JSON.stringify({ accountId: "owner", at: Date.now() - 8 * 86400000 }));
    const request = start(offline);
    await vi.waitFor(() => expect(request).toHaveBeenCalled());
    expect(mode()).toBe("public");
  });

  it("accepts a verified offline owner and revokes the open editor on same-tab sign-out", async () => {
    rememberVerifiedAccount("owner");
    start(offline);
    const access = await ownerAccess();
    expect(access.current()).toBe(true);
    clearOfflineAccess();
    expect(access.signal.aborted).toBe(true);
    expect(mode()).toBe("public");
  });

  it("does not reopen a revoked screen when an old request finishes", async () => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    const request = start(() => pending);
    await vi.waitFor(() => expect(request).toHaveBeenCalled());
    otherTabSignsOut();
    finish(online());
    await pending;
    await db().syncState.get("default");
    expect(mode()).toBe("public");
    expect(localStorage.getItem(VERIFIED_KEY)).toBeNull();
  });

  it("aborts a contact update in flight on sign-out in another tab", async () => {
    const id = await db().profile.add({ createdAt: 1, sanatorioName: "Saved" });
    start(online);
    const access = await ownerAccess();
    const interrupt = () => { otherTabSignsOut(); };
    db().profile.hook("updating", interrupt);
    try {
      expect(await saveEmergencyContact(access, id, { sanatorioName: "Draft" })).toBe(false);
    } finally {
      db().profile.hook("updating").unsubscribe(interrupt);
    }
    expect(mode()).toBe("public");
    expect((await db().profile.get(id))?.sanatorioName).toBe("Saved");
    expect(await saveEmergencyContact(access, id, { sanatorioName: "Retry" })).toBe(false);
  });

  it("revokes the editor on owner replacement even if that phone opted in", async () => {
    start(online);
    const access = await ownerAccess();
    expect(access.consent).toBe(false);
    await setEmergencyConsent(access, true);
    expect(localStorage.getItem(EMERGENCY_CONSENT_KEY)).toBe("owner");
    await linked("other");
    await vi.waitFor(() => expect(access.signal.aborted).toBe(true));
    expect(mode()).toBe("public");
    expect(await emergencyDetails("owner")).toBeNull();
  });

  it.each(["owner", "other"])("binds signed-out consent to the local owner (%s)", async id => {
    localStorage.setItem(EMERGENCY_CONSENT_KEY, id);
    rememberVerifiedAccount("owner");
    start(signedOut);
    await vi.waitFor(() => expect(localStorage.getItem(VERIFIED_KEY)).toBeNull());
    expect(mode()).toBe(id === "owner" ? "consented" : "public");
  });

  it("changes signed-out visibility immediately when the owner withdraws consent elsewhere", async () => {
    localStorage.setItem(EMERGENCY_CONSENT_KEY, "owner");
    start(signedOut);
    await vi.waitFor(() => expect(mode()).toBe("consented"));
    localStorage.removeItem(EMERGENCY_CONSENT_KEY);
    window.dispatchEvent(Object.assign(new Event("storage"), { key: EMERGENCY_CONSENT_KEY, newValue: null }));
    expect(mode()).toBe("public");
  });

  it("keeps a known account mismatch public even on a subsequent failed check", async () => {
    localStorage.setItem(EMERGENCY_CONSENT_KEY, "owner");
    rememberVerifiedAccount("owner");
    const request = start(() => Response.json({ signedIn: true, accountId: "other" }));
    await vi.waitFor(() => expect(localStorage.getItem(VERIFIED_KEY)).toBeNull());
    expect(mode()).toBe("public");
    request.mockImplementation(async () => offline());
    publish.mockClear();
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(mode()).toBe("public"));
    expect(publish.mock.calls.every(([state]) => state.mode === "public")).toBe(true);
  });

  it("does not use matching consent when the cached account differs from the device owner", async () => {
    localStorage.setItem(EMERGENCY_CONSENT_KEY, "owner");
    rememberVerifiedAccount("other");
    const request = start(offline);
    await vi.waitFor(() => expect(request).toHaveBeenCalled());
    expect(mode()).toBe("public");
  });

  it("allows only consented details when a malformed reply denies owner access", async () => {
    localStorage.setItem(EMERGENCY_CONSENT_KEY, "owner");
    rememberVerifiedAccount("owner");
    start(() => Response.json({}));
    await vi.waitFor(() => expect(localStorage.getItem(VERIFIED_KEY)).toBeNull());
    expect(mode()).toBe("consented");
  });

  it("skips deleted-first rows on read and write and rejects a newly deleted edit target", async () => {
    const deleted = await db().profile.add({ uid: "old", createdAt: 1, deletedAt: 2, sanatorioName: "Deleted" });
    const active = await db().profile.add({ uid: "active", createdAt: 3, sanatorioName: "Saved" });
    await db().clinical.add({ uid: "old", deletedAt: 2, allergies: "Deleted" });
    await db().clinical.add({ uid: "active", allergies: "Current" });
    start(online);
    const access = await ownerAccess();
    const row = await emergencyDetails("owner");
    expect(row).toMatchObject({ id: active, sanatorioName: "Saved", allergies: "Current" });
    expect(await saveEmergencyContact(access, deleted, { sanatorioName: "Wrong" })).toBe(false);
    expect(await saveEmergencyContact(access, active, { sanatorioName: "Edited" })).toBe(true);
    expect((await db().profile.get(deleted))?.sanatorioName).toBe("Deleted");
    await softDelete("profile", active);
    expect(await saveEmergencyContact(access, active, { sanatorioName: "Late" })).toBe(false);
    expect((await db().profile.get(active))?.sanatorioName).toBe("Edited");
  });
});
