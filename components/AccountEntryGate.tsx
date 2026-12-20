"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { useLiveQuery } from "dexie-react-hooks";
import Link from "next/link";
import { HomeHeroShell } from "@/components/home/HomeHeroShell";
import { db } from "@/lib/db";
import { resetTelefono } from "@/lib/i18n/es-PY/cuenta";
import { hasPersonalSetup } from "@/lib/onboarding/hasSetup";
import { hasOnboardingDraft } from "@/lib/onboarding/draftStorage";
import { isPublicAppPath } from "@/lib/auth/access";
import {
  AUTH_STATUS_OBSERVED_EVENT, accountRecheckDue, grantCarriesTo, observedStatusRevokes, parseAuthStatus, routeDropsAccountGrant,
} from "@/lib/auth/status";
import {
  ACCESS_REVOKED_EVENT, bindVerifiedDeviceAccount, clearOfflineAccess, verifiedOfflineAccountId,
  rememberHandoff, rememberVerifiedAccount, storageEventRevokes, storedVerifiedAccountId,
} from "@/lib/auth/access.client";

type AccessMode = "checking" | "allowed" | "offline" | "mismatch" | "unavailable";
type AccessState = { pathname: string; mode: AccessMode; accountId: string | null; setupReady: boolean };

const closed = (pathname: string, mode: AccessMode = "checking"): AccessState =>
  ({ pathname, mode, accountId: null, setupReady: false });

/**
 * Local evidence that a grant still stands: the stored grant (written at
 * verification, removed by every sign-out, deletion and wipe in any tab)
 * still names this account. Read synchronously, no request.
 */
function localEvidenceHolds(state: AccessState): boolean {
  if (state.accountId === null) return true;
  const stored = storedVerifiedAccountId();
  return stored === undefined || stored === state.accountId;
}

/** Whether `state` may keep (or carry over to) the screen at `pathname` for this owner. */
function holds(state: AccessState, owner: string | null | undefined, pathname: string): boolean {
  if (state.mode !== "allowed" && state.mode !== "offline") return false;
  if (state.accountId !== null && owner !== state.accountId) return false;
  if (!localEvidenceHolds(state)) return false;
  return state.pathname === pathname || grantCarriesTo(state, owner, pathname);
}

async function localSetupReady(): Promise<boolean> {
  const profile = await db().profile.toArray();
  return hasPersonalSetup(profile.find(row => !row.deletedAt)) && !hasOnboardingDraft();
}

export function AccountEntryGate({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const publicPage = isPublicAppPath(pathname);
  // Restore/wipe in another tab must revoke the previous grant immediately,
  // without waiting for navigation or browser focus.
  const owner = useLiveQuery(async () => (await db().syncState.get("default"))?.accountId ?? null, [], undefined);
  const [state, setState] = useState<AccessState>(() => closed(pathname));
  // Event handlers read the latest state here; written only together with setState.
  const latest = useRef(state);
  // When the server last confirmed the account on screen. Memory of this
  // mounted gate only: a reload or leaving the app layout starts over.
  const lastVerifiedAt = useRef(0);

  const [resetting, setResetting] = useState(false);
  const [resetFailed, setResetFailed] = useState(false);

  async function resetPhone(expectedOwner: string) {
    // Reached only from the mismatch panel, so no grant is held; make sure
    // none can be reused if the wipe fails and the gate checks again.
    lastVerifiedAt.current = 0;
    setResetting(true);
    setResetFailed(false);
    try {
      const { wipeMismatchedDevice } = await import("@/lib/sync/deviceWipe");
      await wipeMismatchedDevice(expectedOwner);
      window.location.replace("/cuenta");
    } catch {
      setResetFailed(true);
      setResetting(false);
    }
  }

  useEffect(() => {
    // Avoid binding the emptied phone before navigation. The wipe checks
    // the current session independently.
    if (resetting) return;
    // Old clients used a private destination after deletion; forward before an
    // account check can replace the server redirect with a generic login URL.
    if (pathname === "/ajustes" && new URLSearchParams(window.location.search).get("cuenta") === "borrada") {
      window.location.replace("/cuenta?cuenta=borrada");
      return;
    }
    // Wait for the initial ownership read before mounting private children.
    // Otherwise its undefined -> null update remounts forms after they read
    // and strip calculator fields, or while a photo input is saving.
    if (!publicPage && owner === undefined) return;
    let active = true;
    // Set once this page is navigating away (our own redirect, or the browser
    // unloading it). A request the browser cancels on the way out is not an
    // account problem, and must not flash "No pudimos comprobar tu cuenta" to
    // somebody who is simply being taken to the welcome screen.
    let leaving = false;
    const leave = () => { leaving = true; };
    let sequence = 0;
    let controller: AbortController | undefined;
    const commit = (next: AccessState) => {
      if (!active) return;
      latest.current = next;
      setState(next);
    };
    // Unmounts private children in this render. Every revocation goes through here.
    const drop = (mode: AccessMode = "checking") => {
      lastVerifiedAt.current = 0;
      commit(closed(pathname, mode));
    };
    const cancel = () => { ++sequence; controller?.abort(); };
    const check = async () => {
      const checkId = ++sequence;
      controller?.abort();
      controller = new AbortController();
      const requestController = controller;
      const timeout = window.setTimeout(() => requestController.abort(), 10_000);
      const current = () => active && sequence === checkId;
      // A verified screen stays visible and usable while the same account is
      // rechecked; any other answer below unmounts it before acting.
      const shown = holds(latest.current, owner, pathname) ? latest.current : null;
      try {
        const response = await fetch("/api/v1/auth-status", { cache: "no-store", signal: controller.signal });
        if (!current()) return;
        if (response.status === 401 || response.status === 403) {
          leave();
          drop();
          clearOfflineAccess();
          const returnTo = rememberHandoff();
          window.location.replace("/cuenta?returnTo=" + encodeURIComponent(returnTo));
          return;
        }
        if (!response.ok) throw new Error("unavailable");
        const auth = parseAuthStatus(await response.json());
        if (!current()) return;
        // Production build checks refuse this explicit local-test-preview flag.
        if (auth.accountRequired === false) {
          lastVerifiedAt.current = Date.now();
          commit({ pathname, mode: "allowed", accountId: null, setupReady: true });
          return;
        }
        if (auth.signedIn && auth.accountId) {
          // A different account never keeps the previous account's screen,
          // not even for the frames the ownership check below takes.
          if (shown && shown.accountId !== auth.accountId) drop();
          const ownsDevice = await bindVerifiedDeviceAccount(auth.accountId);
          if (!current()) return;
          if (!ownsDevice) { clearOfflineAccess(); drop("mismatch"); return; }
          rememberVerifiedAccount(auth.accountId);
          const params = new URLSearchParams(window.location.search);
          const requested = params.get("continue");
          if (pathname === "/" && requested) {
            rememberHandoff(requested);
            params.delete("continue");
            window.history.replaceState({}, "", `/${params.size ? `?${params}` : ""}${window.location.hash}`);
          }
          const setupReady = await localSetupReady();
          if (!current()) return;
          if (pathname !== "/" && !setupReady) {
            rememberHandoff();
            leave();
            drop();
            window.location.replace("/");
            return;
          }
          lastVerifiedAt.current = Date.now();
          commit({ pathname, mode: "allowed", accountId: auth.accountId, setupReady });
          return;
        }
        // Leaving first: clearing the grant fires ACCESS_REVOKED_EVENT in this
        // tab, and `revoke` must not paint the error panel on the way out.
        leave();
        drop();
        clearOfflineAccess();
        const returnTo = rememberHandoff();
        window.location.replace(`/cuenta?returnTo=${encodeURIComponent(returnTo)}`);
      } catch {
        if (!current() || leaving) return;
        // onLine only describes the network interface, not whether this server is reachable.
        // An explicit signed-out response above still revokes the grant immediately.
        const accountId = await verifiedOfflineAccountId();
        if (!current()) return;
        if (!accountId) { drop("unavailable"); return; }
        const setupReady = shown?.accountId === accountId ? shown.setupReady : await localSetupReady().catch(() => false);
        if (current()) commit({ pathname, mode: "offline", accountId, setupReady });
      } finally {
        window.clearTimeout(timeout);
      }
    };
    // Full check: the screen closes first, then the server is asked.
    const reopen = () => { cancel(); drop(); if (!publicPage) void check(); };
    const revoke = () => { if (leaving) return; cancel(); drop("unavailable"); };
    const storageChanged = (event: StorageEvent) => {
      if (storageEventRevokes(event, latest.current.accountId)) revoke();
    };
    // Another screen asked the server (lib/auth/status.ts) and heard signed
    // out or a different account: the grant on screen is no longer trusted.
    const observed = (event: Event) => {
      if (leaving) return;
      const held = latest.current;
      if ((held.mode === "allowed" || held.mode === "offline") && observedStatusRevokes((event as CustomEvent).detail, held.accountId)) reopen();
    };
    // A tab that was frozen can miss Dexie's broadcast; reread the owner.
    const confirmOwner = async (held: AccessState) => {
      if (held.accountId === null) return;
      let stored: string | null = null;
      try { stored = (await db().syncState.get("default"))?.accountId ?? null; } catch { /* Treated as changed. */ }
      if (!active || leaving || latest.current !== held) return;
      if (stored !== held.accountId) reopen();
    };
    const wake = () => {
      if (leaving) return;
      const held = latest.current;
      const verified = held.mode === "allowed" || held.mode === "offline";
      if (verified && !localEvidenceHolds(held)) { reopen(); return; }
      if (publicPage) return;
      // Same verified account within the interval: no request, nothing hidden.
      if (held.mode === "allowed" && holds(held, owner, pathname) && !accountRecheckDue(lastVerifiedAt.current, Date.now())) {
        void confirmOwner(held);
        return;
      }
      void check();
    };
    const visible = () => { if (document.visibilityState === "visible") wake(); };
    // A page restored from the back/forward cache keeps `leaving = true` from
    // its pagehide, which used to swallow every later error and leave
    // "Abriendo tu embarazo…" on screen for good. While cached it missed
    // storage events and Dexie's broadcasts, so its grant is not trusted:
    // the screen closes and a full check runs.
    const restored = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      leaving = false;
      reopen();
    };

    if (publicPage) {
      // Account pages sign in, sign out and delete: whoever comes back from
      // one meets a full check. Other public reading keeps the grant; the
      // listeners below still revoke it at once.
      if (routeDropsAccountGrant(pathname)) drop();
    } else {
      const held = latest.current;
      if (holds(held, owner, pathname)) {
        if (held.pathname !== pathname) commit({ ...held, pathname });
        const handoff = pathname === "/" && new URLSearchParams(window.location.search).has("continue");
        if (held.mode !== "allowed" || handoff || accountRecheckDue(lastVerifiedAt.current, Date.now())) void check();
        else if (pathname !== "/" && held.accountId !== null) {
          // Setup can be undone in another tab (profile removed, draft
          // started); the full check would have sent her to onboarding.
          // Only for a verified account: the full check never asks a
          // no-account preview (accountId null) for setup, so a carried
          // route must not either, or opening /herramientas there lands on Hoy.
          void localSetupReady().catch(() => false).then(ready => {
            if (ready || !active || leaving || latest.current.pathname !== pathname) return;
            rememberHandoff();
            leave();
            drop();
            window.location.replace("/");
          });
        }
      } else {
        // Neither a first entry nor a local-owner change can reuse a grant.
        commit(closed(pathname));
        void check();
      }
    }
    window.addEventListener("online", wake);
    window.addEventListener("focus", wake);
    window.addEventListener(ACCESS_REVOKED_EVENT, revoke);
    window.addEventListener("storage", storageChanged);
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", restored);
    document.addEventListener("visibilitychange", visible);
    window.addEventListener(AUTH_STATUS_OBSERVED_EVENT, observed);
    return () => {
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener(AUTH_STATUS_OBSERVED_EVENT, observed);
      active = false;
      ++sequence;
      controller?.abort();
      window.removeEventListener("online", wake);
      window.removeEventListener("focus", wake);
      window.removeEventListener(ACCESS_REVOKED_EVENT, revoke);
      window.removeEventListener("storage", storageChanged);
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", restored);
    };
  }, [pathname, publicPage, owner, resetting]);

  // A route change shows the new screen at once only for a verified grant of
  // the account that owns this phone's records (lib/auth/status.ts); an owner
  // change closes the screen in this same render.
  const verifiedMode = state.mode === "allowed" || state.mode === "offline";
  const carried = verifiedMode ? holds(state, owner, pathname) : state.pathname === pathname;
  const routeMode = carried ? state.mode : "checking";
  const mode = state.accountId && owner !== state.accountId ? "checking" : routeMode;

  // Never an endless "Abriendo…": after 12 s of checking, offer a retry and
  // the repair page instead of a screen that looks frozen.
  const [slow, setSlow] = useState(false);
  const stuck = !publicPage && mode === "checking";
  useEffect(() => {
    if (!stuck) { setSlow(false); return; }
    const timer = window.setTimeout(() => setSlow(true), 12_000);
    return () => window.clearTimeout(timer);
  }, [stuck, pathname]);
  if (publicPage) return <>{children}</>;
  // Before any grant branch: while this phone is being emptied nothing
  // private renders, whatever state a carried grant left behind.
  if (resetting) return <p role="status">{resetTelefono.busy}</p>;
  if (mode === "allowed" || mode === "offline") {
    // Same child position and wrapper in both modes, so a background recheck
    // that ends offline adds the notice without remounting unsaved forms.
    // Revocation and owner changes take the branches below and unmount it.
    return <>
      {mode === "offline" ? <p role="status" className="mb-3 rounded-tile bg-pastel-arena p-3 text-sm text-ink">Sin internet: estás viendo los registros guardados de tu cuenta.</p> : null}
      <div>{children}</div>
    </>;
  }
  if (mode === "checking" && slow) return (
    <section className="mx-auto my-5 max-w-md rounded-card border border-line bg-white p-5">
      <h1 className="text-xl font-black text-ink">Está tardando más de lo normal</h1>
      <p className="mt-2 text-sm text-muted">Probá de nuevo. Si sigue igual, repará la app: tus registros guardados en este teléfono no se borran.</p>
      <button type="button" onClick={() => window.location.reload()} className="mt-4 inline-flex min-h-[48px] items-center rounded-full bg-petrol px-5 font-bold text-white">Reintentar</button>
      <a href="/reparar" className="mt-3 block text-sm font-bold text-petrol underline">Reparar la app</a>
      <Link href="/emergencia" className="mt-3 block text-sm font-bold text-terracotta underline">Señales de alarma y ayuda</Link>
    </section>
  );
  // The server-rendered placeholder. If the app's JavaScript never starts (an
  // old cached page naming deleted files), the repair link still appears after
  // 10 s through CSS alone.
  // Night run item 8: on `/` the placeholder is Hoy's hero frame, so the
  // first paint is the largest one (components/home/HomeHeroShell.tsx).
  if (mode === "checking" && pathname === "/") return <HomeHeroShell />;
  if (mode === "checking") return <div className="py-10 text-center"><p role="status" className="text-sm text-muted">Abriendo tu embarazo…</p><Link href="/emergencia" className="mt-4 inline-block text-sm font-bold text-terracotta underline">Señales de alarma y ayuda</Link><p className="reveal-late mt-6 text-sm text-muted">¿No carga? <a href="/reparar" className="font-bold text-petrol underline">Reparar la app</a></p></div>;
  return (
    <section className="mx-auto my-5 max-w-md rounded-card border border-line bg-white p-5">
      <h1 className="text-xl font-black text-ink">{mode === "mismatch" ? "Este teléfono tiene datos de otra cuenta" : "No pudimos comprobar tu cuenta"}</h1>
      <p className="mt-2 text-sm text-muted">{mode === "mismatch" ? "Volvé a entrar con la cuenta de estos registros. No los vamos a mezclar ni a subir a otra persona." : owner ? "Conectate y volvé a entrar. Tus registros guardados siguen en este teléfono." : "Conectate a internet y probá de nuevo."}</p>
      <Link href="/cuenta" className="mt-4 inline-flex min-h-[48px] items-center rounded-full bg-petrol px-5 font-bold text-white">Ir a mi cuenta</Link>
      {mode === "mismatch" && owner && <ResetPhone key={owner} onConfirm={() => resetPhone(owner)} />}
      {resetFailed && <p role="alert" className="mt-2 text-sm text-terracotta">{resetTelefono.error}</p>}
      <Link href="/emergencia" className="mt-3 block text-sm font-bold text-terracotta underline">Señales de alarma y ayuda</Link>
    </section>
  );
}

function ResetPhone({ onConfirm }: { onConfirm: () => void }) {
  const [confirming, setConfirming] = useState(false);
  if (!confirming) return (
    <button type="button" className="mt-2 block min-h-11 text-sm text-muted underline" onClick={() => setConfirming(true)}>
      {resetTelefono.action}
    </button>
  );
  return (
    <div className="mt-3 rounded-tile border border-line p-3 text-sm">
      <p className="text-sm font-extrabold text-ink">{resetTelefono.warning}</p>
      <div className="mt-2 flex flex-wrap gap-x-4">
        <button type="button" className="min-h-11 font-bold text-petrol" onClick={() => setConfirming(false)}>{resetTelefono.cancel}</button>
        <button type="button" className="min-h-11 font-bold text-terracotta underline" onClick={onConfirm}>{resetTelefono.confirm}</button>
      </div>
    </div>
  );
}
