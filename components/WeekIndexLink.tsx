"use client";

import { useSyncExternalStore, type ReactNode } from "react";
import Link from "next/link";

import { observePublicPageAccess } from "@/lib/access/usePublicPageAccess";
import { ACCESS_REVOKED_EVENT, VERIFIED_KEY } from "@/lib/auth/access.client";

// The week page has this link twice (above and below the content), so both
// share one account check.
const listeners = new Set<() => void>();
let stop: (() => void) | undefined;
let checked = false;

function notify() {
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!stop) {
    const unobserve = observePublicPageAccess((access) => {
      checked = access.mode === "owner" || access.mode === "localPreview";
      notify();
    });
    window.addEventListener(ACCESS_REVOKED_EVENT, notify);
    window.addEventListener("storage", notify);
    stop = () => {
      unobserve();
      window.removeEventListener(ACCESS_REVOKED_EVENT, notify);
      window.removeEventListener("storage", notify);
      checked = false;
    };
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      stop?.();
      stop = undefined;
    }
  };
}

// The stored grant answers before the account check does, so a signed-in tap
// made while it is still running goes where it always went. Sign-out removes
// the grant. It decides only the link's target and reveals nothing.
function signedIn() {
  try {
    return checked || localStorage.getItem(VERIFIED_KEY) !== null;
  } catch {
    return checked;
  }
}

/** "Ver todas" on a week page: Tu progreso with an account, else the public list. */
export function WeekIndexLink({ className, children }: { className: string; children: ReactNode }) {
  const account = useSyncExternalStore(subscribe, signedIn, () => false);
  return (
    <Link href={account ? "/progreso" : "/semana"} className={className}>
      {children}
    </Link>
  );
}
