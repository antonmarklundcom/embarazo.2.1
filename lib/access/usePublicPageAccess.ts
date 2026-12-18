"use client";

import { useEffect, useState } from "react";
import { liveQuery } from "dexie";
import {
  ACCESS_REVOKED_EVENT, VERIFIED_KEY, bindVerifiedDeviceAccount,
  clearOfflineAccess, rememberVerifiedAccount, verifiedOfflineAccountId,
} from "@/lib/auth/access.client";
import { AUTH_STATUS_PATH, parseAuthStatus } from "@/lib/auth/status";
import { db, notDeleted, type Profile } from "@/lib/db";

export const EMERGENCY_CONSENT_KEY = "mibebe.emergency.signedOut.v1";
const CONSENT_CHANGED = "mibebe:emergency-consent-changed";
const PUBLIC = { mode: "public" } as const;
export type OwnerAccess = {
  mode: "owner";
  accountId: string;
  consent: boolean;
  signal: AbortSignal;
  current: () => boolean;
};
export type EmergencyEditor = OwnerAccess | {
  mode: "localPreview";
  accountId: null;
  signal: AbortSignal;
  current: () => boolean;
};
type Access = typeof PUBLIC | { mode: "consented"; accountId: string } | EmergencyEditor;

function stored(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function clearEmergencyConsent() {
  // A blocked preference must never interrupt cache purging or device erasure.
  let cleared = true;
  try { localStorage.removeItem(EMERGENCY_CONSENT_KEY); } catch {
    try { localStorage.setItem(EMERGENCY_CONSENT_KEY, ""); } catch { cleared = false; }
  }
  try { window.dispatchEvent(new Event(CONSENT_CHANGED)); } catch { /* No browser events. */ }
  return cleared;
}

export async function setEmergencyConsent(access: OwnerAccess, enabled: boolean) {
  const instance = db();
  await instance.transaction("r", instance.syncState, async () => {
    const owner = (await instance.syncState.get("default"))?.accountId;
    if (!access.current() || owner !== access.accountId) return;
    if (!enabled) {
      if (!clearEmergencyConsent()) throw new Error("consent-storage-unavailable");
      return;
    }
    localStorage.setItem(EMERGENCY_CONSENT_KEY, owner);
    window.dispatchEvent(new Event(CONSENT_CHANGED));
  });
}

// verifiedOfflineAccountId is authoritative. Also expire an already mounted
// grant at the end of access.client's seven-day window, even without a focus.
function storedGrant(): { accountId: string; until: number } | null {
  try {
    const grant = JSON.parse(stored(VERIFIED_KEY) ?? "null");
    if (typeof grant?.accountId === "string" && grant.accountId && Number.isFinite(grant.at) && grant.at <= Date.now()) {
      return { accountId: grant.accountId, until: grant.at + 7 * 24 * 60 * 60 * 1000 };
    }
  } catch { /* Invalid local grant. */ }
  return null;
}

function grantExpiry(accountId: string) {
  const cached = storedGrant();
  return cached?.accountId === accountId ? cached.until : 0;
}

// Like AccountEntryGate, but never navigate or block the public subtree.
// The abort signal also invalidates callbacks held by an unmounted editor.
export function observePublicPageAccess(publish: (access: Access) => void) {
  let owner: string | null | undefined;
  let request: AbortController | undefined;
  let grant: AbortController | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let consentAllowed = false;
  let mismatch = false;
  let clearingGrant = false;
  let suspended = false;
  let access: Access = PUBLIC;
  function show(next: Access) {
    access = next;
    publish(next);
  }
  function endEditing() {
    grant?.abort();
    grant = undefined;
    clearTimeout(expiry);
  }
  function invalidate() {
    request?.abort();
    request = undefined;
    endEditing();
    consentAllowed = false;
    show(PUBLIC);
  }
  function showConsent() {
    show(consentAllowed && owner && stored(EMERGENCY_CONSENT_KEY) === owner
      ? { mode: "consented", accountId: owner } : PUBLIC);
  }
  function consentChanged() {
    if (access.mode === "owner") show({ ...access, consent: stored(EMERGENCY_CONSENT_KEY) === owner });
    else if (consentAllowed) showConsent();
  }
  function readOnly() {
    endEditing();
    const cached = storedGrant();
    consentAllowed = !mismatch && (!cached || cached.accountId === owner);
    showConsent();
  }
  function deny(otherAccount = false) {
    const cached = storedGrant();
    mismatch = otherAccount || (!!cached && cached.accountId !== owner);
    // Our own synchronous revocation has already been decided. An external
    // one must cancel any older request and start a fresh check instead.
    clearingGrant = true;
    try { clearOfflineAccess(); } finally { clearingGrant = false; }
    readOnly();
  }
  function allow(accountId: string, offline: boolean) {
    const until = grantExpiry(accountId);
    if (offline && until < Date.now()) return readOnly();
    mismatch = false;
    consentAllowed = false;
    // Keep the same editor and cancellation signal across same-owner checks.
    grant ??= new AbortController();
    const { signal } = grant;
    // Online use still works if storage is unavailable. A removed grant
    // invalidates a save even before the browser delivers its storage event.
    const current = () => !signal.aborted && (!until || grantExpiry(accountId) >= Date.now());
    clearTimeout(expiry);
    if (until) expiry = setTimeout(readOnly, Math.max(0, until - Date.now() + 1));
    show({ mode: "owner", accountId, signal, current, consent: stored(EMERGENCY_CONSENT_KEY) === accountId });
  }
  async function check() {
    if (suspended || owner === undefined) return;
    request?.abort();
    const controller = new AbortController();
    request = controller;
    const current = () => request === controller;
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await fetch(AUTH_STATUS_PATH, { cache: "no-store", signal: controller.signal });
      if (!current()) return;
      if (response.status === 401 || response.status === 403) return deny();
      if (!response.ok) throw new Error("unavailable");
      const auth = parseAuthStatus(await response.json());
      if (!current()) return;
      // The entry gate never revokes or binds an account in test preview.
      if (!auth.accountRequired) {
        if (owner === null) {
          grant ??= new AbortController();
          const { signal } = grant;
          return show({ mode: "localPreview", accountId: null, signal, current: () => !signal.aborted && owner === null });
        }
        mismatch = !!auth.accountId && auth.accountId !== owner;
        return readOnly();
      }
      if (access.mode === "localPreview") {
        endEditing();
        show(PUBLIC);
      }
      if (!auth.signedIn || !auth.accountId) return deny();
      const id = auth.accountId;
      // A failed bind is unavailable, not a denial. Never fall back to the
      // local owner's grant if the server already named a different account.
      mismatch = !!owner && id !== owner;
      if (mismatch) readOnly();
      const bound = await bindVerifiedDeviceAccount(id);
      if (!current()) return;
      if (!bound) return deny(true);
      // A first binding triggers the owner subscription below. Wait for it.
      if (owner !== id) return;
      rememberVerifiedAccount(id);
      allow(id, false);
    } catch {
      if (!current()) return;
      if (mismatch) return readOnly();
      const id = await verifiedOfflineAccountId();
      if (!current()) return;
      if (id && id === owner) allow(id, true);
      else readOnly();
    } finally {
      clearTimeout(timeout);
    }
  }
  const revoke = () => {
    if (clearingGrant) return;
    invalidate();
    void check();
  };
  const storage = (event: StorageEvent) => {
    if (event.key === null) revoke();
    else if (event.key === VERIFIED_KEY && event.newValue === null) {
      invalidate();
      // Another tab may have removed the grant because of a mismatch.
      // Recheck before revealing any opted-in details on this tab.
      if (owner && stored(EMERGENCY_CONSENT_KEY) === owner) void check();
    } else if (event.key === EMERGENCY_CONSENT_KEY) consentChanged();
    else if (event.key === VERIFIED_KEY && (access.mode !== "owner" || !access.current())) revoke();
  };
  const hide = () => { suspended = true; invalidate(); };
  const restore = (event: PageTransitionEvent) => {
    if (event.persisted) { suspended = false; void check(); }
  };
  const subscription = liveQuery(async () => (await db().syncState.get("default"))?.accountId ?? null)
    .subscribe({
      next(id) {
        if (owner === id) return;
        invalidate();
        mismatch = false;
        owner = id;
        void check();
      },
      error() { owner = undefined; invalidate(); },
    });
  window.addEventListener("focus", check);
  window.addEventListener("online", check);
  window.addEventListener("pagehide", hide);
  window.addEventListener("pageshow", restore);
  window.addEventListener("storage", storage);
  window.addEventListener(ACCESS_REVOKED_EVENT, revoke);
  window.addEventListener(CONSENT_CHANGED, consentChanged);
  return () => {
    subscription.unsubscribe();
    window.removeEventListener("focus", check);
    window.removeEventListener("online", check);
    window.removeEventListener("pagehide", hide);
    window.removeEventListener("pageshow", restore);
    window.removeEventListener("storage", storage);
    window.removeEventListener(ACCESS_REVOKED_EVENT, revoke);
    window.removeEventListener(CONSENT_CHANGED, consentChanged);
    invalidate();
  };
}

export function usePublicPageAccess() {
  const [access, setAccess] = useState<Access>(PUBLIC);
  useEffect(() => observePublicPageAccess(setAccess), []);
  return access;
}

export async function emergencyDetails(accountId: string | null) {
  const instance = db();
  return instance.transaction("r", instance.syncState, instance.profile, instance.clinical, async () => {
    if (((await instance.syncState.get("default"))?.accountId ?? null) !== accountId) return null;
    const profile = notDeleted(await instance.profile.toArray())[0];
    const clinical = notDeleted(await instance.clinical.toArray())[0];
    return {
      accountId, id: profile?.id,
      sanatorioName: profile?.sanatorioName, sanatorioPhone: profile?.sanatorioPhone,
      emergencyContactName: profile?.emergencyContactName, emergencyContactPhone: profile?.emergencyContactPhone,
      bloodType: clinical?.bloodType, allergies: clinical?.allergies,
    };
  });
}

type ContactChange = Pick<Profile, "sanatorioName" | "sanatorioPhone" | "emergencyContactName" | "emergencyContactPhone">;

export async function saveEmergencyContact(access: EmergencyEditor, id: number, changes: ContactChange) {
  const instance = db();
  if (!access.current()) return false;
  return instance.transaction("rw", instance.syncState, instance.profile, async (tx) => {
    const abort = () => tx.abort();
    access.signal.addEventListener("abort", abort, { once: true });
    tx.on("complete", () => access.signal.removeEventListener("abort", abort));
    tx.on("abort", () => access.signal.removeEventListener("abort", abort));
    const owner = (await instance.syncState.get("default"))?.accountId ?? null;
    const row = notDeleted(await instance.profile.toArray())[0];
    if (owner !== access.accountId || row?.id !== id || !access.current()) return false;
    await instance.profile.update(id, changes);
    if (!access.current()) { tx.abort(); return false; }
    return true;
  }).catch(error => {
    if (access.signal.aborted) return false;
    throw error;
  });
}
