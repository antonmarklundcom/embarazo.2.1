import { PROVIDER_IDS, type ProviderId } from "./config";

// Unrecognised responses fail closed: no session and account still required.
// An offline returning user may separately open only their account-bound records.

export const AUTH_STATUS_PATH = "/api/v1/auth-status";

export interface AuthStatus {
  providers: ProviderId[];
  /** PR-20 — true once email + password sign-in can complete (secret + db). */
  credentialsAvailable: boolean;
  signedIn: boolean;
  accountRequired: boolean;
  /** The caller's own identifier, used only to compare local-record ownership. */
  accountId: string | null;
}

/** Historical export name: an unavailable server never grants guest tracking. */
export const LOCAL_ONLY: AuthStatus = {
  providers: [],
  credentialsAvailable: false,
  signedIn: false,
  accountRequired: true,
  accountId: null,
};

export function parseAuthStatus(body: unknown): AuthStatus {
  if (typeof body !== "object" || body === null) return LOCAL_ONLY;
  const raw = body as {
    providers?: unknown;
    credentialsAvailable?: unknown;
    signedIn?: unknown;
    accountRequired?: unknown;
    accountId?: unknown;
  };
  const providers = Array.isArray(raw.providers)
    ? raw.providers.filter((id): id is ProviderId =>
        (PROVIDER_IDS as readonly unknown[]).includes(id),
      )
    : [];
  return {
    providers,
    credentialsAvailable: raw.credentialsAvailable === true,
    signedIn: raw.signedIn === true,
    accountRequired: raw.accountRequired !== false,
    accountId: raw.signedIn === true && typeof raw.accountId === "string" && raw.accountId.trim().length > 0 && raw.accountId.length <= 128 ? raw.accountId : null,
  };
}

// Several components ask "who am I?" on the same screen (Hoy mounts two or
// three of them within a second). They share one request:
//
//  - while a request is in flight every caller gets the same promise;
//  - a request that SUCCEEDED is reused for REUSE_WINDOW_MS, so a component that
//    mounts a beat later does not ask again;
//  - a failure (network error, non-2xx, unreadable body) is never reused: the
//    next caller asks afresh.
//
// The answer can change on sign-in and sign-out, so nothing here may outlive
// either. Callers that have just signed in/out, or that need the live answer
// (a recheck after focus returns), pass `{ fresh: true }` or call
// `clearAuthStatusCache()`. `components/AccountEntryGate.tsx` is the security
// gate and deliberately does NOT use this module's cache.
export const AUTH_STATUS_REUSE_MS = 2_000;

let inflight: Promise<AuthStatus | null> | null = null;
let recent: { status: AuthStatus; at: number } | null = null;

/**
 * Fired with the parsed `AuthStatus` as `detail` whenever a screen's own
 * auth-status request gets an answer. The account gate listens: an answer
 * that says signed out, or names another account, closes a carried grant at
 * once (plan 1.3; e.g. a sign-in from a card on a private page).
 */
export const AUTH_STATUS_OBSERVED_EVENT = "mibebe:auth-status-observed";

async function requestAuthStatus(): Promise<AuthStatus | null> {
  try {
    const res = await fetch(AUTH_STATUS_PATH, { cache: "no-store" });
    if (!res.ok) return null;
    const status = parseAuthStatus(await res.json());
    try { window.dispatchEvent(new CustomEvent(AUTH_STATUS_OBSERVED_EVENT, { detail: status })); } catch { /* No window. */ }
    return status;
  } catch {
    return null;
  }
}

/** Whether another screen's answer contradicts the account the gate is showing. */
export function observedStatusRevokes(observed: unknown, heldAccountId: string | null): boolean {
  if (heldAccountId === null || typeof observed !== "object" || observed === null) return false;
  const status = observed as Partial<AuthStatus>;
  if (status.accountRequired === false) return false;
  return status.signedIn !== true || status.accountId !== heldAccountId;
}

/** Forget any shared/recent answer. Call on sign-in, sign-out or revocation. */
export function clearAuthStatusCache(): void {
  inflight = null;
  recent = null;
}

/**
 * Like `fetchAuthStatus`, but `null` means "could not ask" (offline, server
 * error) instead of being folded into LOCAL_ONLY. A null is never cached.
 */
export async function fetchAuthStatusOrNull(
  options: { fresh?: boolean } = {},
): Promise<AuthStatus | null> {
  if (options.fresh) {
    clearAuthStatusCache();
  } else {
    if (recent && Date.now() - recent.at < AUTH_STATUS_REUSE_MS) return recent.status;
    if (inflight) return inflight;
  }
  const request: Promise<AuthStatus | null> = requestAuthStatus().then((status) => {
    // Only the newest request may publish: a cleared or superseded one must not
    // resurrect an answer from before the sign-in/out that cleared it.
    if (inflight === request) {
      inflight = null;
      if (status) recent = { status, at: Date.now() };
    }
    return status;
  });
  inflight = request;
  return request;
}

export async function fetchAuthStatus(options: { fresh?: boolean } = {}): Promise<AuthStatus> {
  // Neither a network failure nor missing server authenticates a first-time user.
  return (await fetchAuthStatusOrNull(options)) ?? LOCAL_ONLY;
}

// ---------------------------------------------------------------------------
// AccountEntryGate recheck policy (plan item 1.3). Pure, so it is unit tested
// here; the gate itself decides with exactly these functions at render time
// and in its effect, so the two can never disagree.
//
// A verified account keeps its screens on a route change and rechecks in the
// background: once when the gate first mounts, then at most every
// ACCOUNT_RECHECK_INTERVAL_MS on focus/online/route change. Revocation never
// waits for this interval: sign-out, deletion, wipe, restore and an owner
// change close the screen through their own events.
export const ACCOUNT_RECHECK_INTERVAL_MS = 5 * 60_000;

/** Whether the server must be asked again. Unknown or future stamps are always due. */
export function accountRecheckDue(lastVerifiedAt: number, now: number): boolean {
  if (!Number.isFinite(lastVerifiedAt) || lastVerifiedAt <= 0) return true;
  if (!Number.isFinite(now) || now < lastVerifiedAt) return true;
  return now - lastVerifiedAt >= ACCOUNT_RECHECK_INTERVAL_MS;
}

/** The part of the gate's state that a route change may carry over. */
export interface HeldAccountGrant {
  mode: string;
  /** null only for the `accountRequired:false` local test preview. */
  accountId: string | null;
  /** Personal setup was complete (and no onboarding draft) when last verified. */
  setupReady: boolean;
}

/**
 * Account pages sign in, sign out and delete. Visiting one drops the grant, so
 * a different account signed in there (a soft navigation back into the app)
 * always meets a full check before any private screen renders.
 */
export function routeDropsAccountGrant(pathname: string): boolean {
  return /^\/(?:cuenta(?:\/|$)|borrar-cuenta$)/.test(pathname);
}

/**
 * Whether a grant verified on one route may show `pathname` at once.
 * Only a verified grant (`allowed`/`offline`) for the account that owns this
 * phone's records carries; a route other than `/` also needs completed setup,
 * because the full check would have sent her to onboarding.
 */
export function grantCarriesTo(
  held: HeldAccountGrant,
  owner: string | null | undefined,
  pathname: string,
): boolean {
  if (held.mode !== "allowed" && held.mode !== "offline") return false;
  if (routeDropsAccountGrant(pathname)) return false;
  if (held.accountId === null) {
    // Test preview only (production refuses `accountRequired:false`).
    if (held.mode !== "allowed") return false;
  } else if (owner !== held.accountId) {
    return false;
  }
  return pathname === "/" || held.setupReady;
}
