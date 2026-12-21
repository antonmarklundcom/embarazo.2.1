"use client";

import { db, notDeleted } from "@/lib/db";
import { appointmentReminderTimes } from "@/lib/appointments";
import { ACCOUNT_HEADER, ensureAccountLink } from "@/lib/sync/client";
import { fetchSharedViews } from "@/lib/sharing/client";
import {
  DEFAULT_CATEGORIES,
  normaliseCategories,
  type PushCategory,
} from "./categories";
import { weekStartTimes, weeklyTipTimes } from "./weekly";
import { recordAppOpen } from "./lapse";
import { lmpFromDueDate } from "@/lib/pregnancy";
import { PUSH_TEST_CACHE, PUSH_TEST_KEY } from "./testNotice";
import { writeNotificationPolicy as writePolicy } from "./notificationPolicy";
import { isPausedHere } from "@/lib/pausa/client";
import { accompaniedView, categoriesWhilePaused, ownWeeklyTimes } from "@/lib/pausa/state";

/**
 * 0.13: the service worker composes only from this device-local policy
 * (Cache Storage, never synced). While paused it holds no pregnancy category,
 * so a late poke composes nothing about the pregnancy.
 */
function writeNotificationPolicy(categories: readonly PushCategory[]): Promise<void> {
  return writePolicy(categoriesWhilePaused(categories, isPausedHere()));
}

// BUILD-PLAN B5 — the device half.
//
// Two rules from the task, both enforced here rather than by convention:
//
//   * **Permission is requested only from the settings toggle.** Nothing in
//     this module runs on page load, and `Notification.requestPermission()`
//     appears exactly once, inside `enablePush()`. A pregnancy app that asks
//     for notifications before the user has looked at it gets denied once and
//     forever — the permission prompt is not re-showable.
//   * **Declining degrades gracefully.** Every function returns a status; none
//     throws at a caller, and a refused permission leaves the app identical.

const LOCAL_KEY = "mibebe.push.categories";

export type PushStatus =
  | "unsupported"
  | "unconfigured"
  | "denied"
  | "off"
  | "on"
  /** Browser operation failed; permission/categories are preserved for retry. */
  | "error"
  /**
   * She said yes, but this phone's service worker was still not active after
   * the long wait an explicit request gets (`EXPLICIT_READY_MS`). Neither
   * "off" (she did not decline) nor "on" (nothing was subscribed): the UI says
   * it could not prepare the notices yet and offers another try.
   * `readPushState` never returns it.
   */
  | "pending";

export interface PushState {
  status: PushStatus;
  categories: PushCategory[];
  /** True on iOS Safari outside an installed PWA, where push cannot work. */
  needsInstall: boolean;
}

function supported(): boolean {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

/**
 * iOS supports Web Push only from an installed PWA (iOS 16.4+). Detecting it
 * lets the settings screen say so plainly instead of showing a toggle that
 * silently fails — the task asks for honest copy about exactly this.
 */
export function isIosWithoutInstall(): boolean {
  if (typeof window === "undefined") return false;
  const ua = navigator.userAgent;
  const isIos = /iPad|iPhone|iPod/.test(ua) ||
    (ua.includes("Macintosh") && "ontouchend" in document);
  if (!isIos) return false;
  const standalone =
    window.matchMedia("(display-mode: standalone)").matches ||
    (navigator as { standalone?: boolean }).standalone === true;
  return !standalone;
}

function readLocalCategories(fallback: PushCategory[] = DEFAULT_CATEGORIES): PushCategory[] {
  try {
    const raw = localStorage.getItem(LOCAL_KEY);
    if (!raw) return fallback;
    return normaliseCategories(JSON.parse(raw) as string[]);
  } catch {
    // Damaged/unreadable existing consent must not re-enable opt-outs.
    return [];
  }
}

function writeLocalCategories(categories: PushCategory[]): void {
  try {
    localStorage.setItem(LOCAL_KEY, JSON.stringify(categories));
  } catch {
    // Private browsing. The server copy is still authoritative for sending.
  }
}

/**
 * How long a passive read (`readPushState`, `existingSubscription`, the
 * start-up refresh) waits for the service worker before treating it as absent.
 * Nobody asked for anything, so nothing should hang on a slow install.
 */
export const PASSIVE_READY_MS = 6000;

/**
 * How long a request the user made on purpose (`enablePush`,
 * `enableWeekStartNotice`, `sendTestNotification`) waits. On a first visit over
 * mobile data the worker was measured taking 13.5 s to activate; giving up at
 * 6 s turned her tap on "Sí" into "No activaste los avisos".
 */
export const EXPLICIT_READY_MS = 25_000;

async function existingSubscription(): Promise<PushSubscription | null> {
  if (!supported()) return null;
  const registration = await readyRegistration();
  return registration ? registration.pushManager.getSubscription() : null;
}

async function readyRegistration(
  waitMs: number = PASSIVE_READY_MS,
): Promise<ServiceWorkerRegistration | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), waitMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

let preparedPublicKey: string | null = null;

async function serverPublicKey(): Promise<string | null> {
  try {
    const res = await fetch("/api/v1/push");
    if (!res.ok) return null;
    const body = (await res.json()) as { publicKey?: string };
    preparedPublicKey = typeof body.publicKey === "string" ? body.publicKey : null;
    return preparedPublicKey;
  } catch {
    return null;
  }
}

export async function readPushState(): Promise<PushState> {
  const categories = supported() ? readLocalCategories() : DEFAULT_CATEGORIES;
  const needsInstall = isIosWithoutInstall();

  if (!supported()) return { status: "unsupported", categories, needsInstall };
  if ((await serverPublicKey()) === null) {
    return { status: "unconfigured", categories, needsInstall };
  }
  if (Notification.permission === "denied") {
    await writeNotificationPolicy([]);
    return { status: "denied", categories, needsInstall };
  }

  try {
    const subscription = await existingSubscription();
    await writeNotificationPolicy(subscription ? categories : []);
    return { status: subscription ? "on" : "off", categories, needsInstall };
  } catch {
    return { status: "error", categories, needsInstall };
  }
}

/**
 * base64url VAPID key → the bytes the PushManager wants.
 *
 * Typed as `ArrayBuffer` rather than `Uint8Array` because TS 5.7's
 * `BufferSource` no longer accepts a `Uint8Array<ArrayBufferLike>` — the same
 * stricter typing `lib/crypto.ts` works around.
 */
function urlBase64ToBytes(base64: string): ArrayBuffer {
  const padded = base64.padEnd(
    base64.length + ((4 - (base64.length % 4)) % 4),
    "=",
  );
  const raw = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes.buffer;
}

/**
 * The one place that asks for permission.
 *
 * Called only from the settings toggle. Returns a status rather than throwing:
 * "the user said no" is an ordinary outcome, not an error.
 */
export async function enablePush(
  categories: PushCategory[] = readLocalCategories(),
  companionAppointmentAt: number | null = null,
  weeklyOnly = false,
  companionDueDate?: number | null,
): Promise<PushStatus> {
  if (!supported()) return "unsupported";

  const publicKey = preparedPublicKey ?? await serverPublicKey();
  if (!publicKey) return "unconfigured";

  try {
  const permission = await Notification.requestPermission();
  if (permission !== "granted") {
    await writeNotificationPolicy([]);
    return permission === "denied" ? "denied" : "off";
  }

  // Explicit request: wait for a slow first install rather than reporting a
  // refusal she never made.
  const registration = await readyRegistration(EXPLICIT_READY_MS);
  if (!registration) return "pending";
  const existing = await registration.pushManager.getSubscription();
  const subscription =
    existing ??
    (await registration.pushManager.subscribe({
      // Required by every browser: a push that shows nothing is not allowed.
      // Ours always shows something — the SW composes it locally.
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToBytes(publicKey),
    }));

  const selected = weeklyOnly
    ? normaliseCategories([...(existing ? readLocalCategories() : []), "consejos"])
    : categories;
  writeLocalCategories(selected);
  await writeNotificationPolicy(selected);
  if (weeklyOnly && existing) await publishWeeklyTips(true);
  else await syncSubscription(subscription, selected, companionAppointmentAt, companionDueDate, undefined, true);
  return "on";
  } catch {
    // A denied/revoked permission is ordinary. AbortError and browser/storage
    // faults leave a retryable control rather than an unhandled rejection.
    return Notification.permission === "denied" ? "denied" : "error";
  }
}

export async function disablePush(): Promise<PushStatus> {
  markResync(null);
  await writeNotificationPolicy([]);
  let subscription: PushSubscription | null = null;
  try {
    subscription = await existingSubscription();
  } catch {
    return Notification.permission === "denied" ? "denied" : "error";
  }
  if (!subscription) return "off";

  // The DELETE starts first (it needs the endpoint and, on sign-out, the still
  // live session) but the local unsubscribe does not wait for it: a hanging
  // network must not leave the browser subscribed.
  const endpoint = subscription.endpoint;
  const serverDelete = (async () => {
    try {
      await fetch("/api/v1/push", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ endpoint }),
      });
    } catch {
      // Unsubscribing locally still stops notifications reaching this device;
      // the server drops the endpoint when the push service reports it gone.
    }
  })();
  try {
    await subscription.unsubscribe();
  } catch {
    // Generic-only policy prevents specific copy while a later retry removes
    // the browser registration. Do not claim the device unsubscribed.
    await serverDelete;
    return "error";
  }
  await serverDelete;
  return "off";
}

/** How long sign-out / device wipe will wait for this phone to drop its push. */
export const SIGN_OUT_PUSH_WAIT_MS = 4000;

/**
 * End this device's push subscription as part of leaving an account, without
 * ever holding the person on the screen.
 *
 * Privacy: the server pokes the endpoint at the previous account's reminder
 * times until its row is deleted, so sign-out and "Borrar datos de este
 * teléfono" must call this BEFORE the session ends (the DELETE needs the
 * session cookie) and before local data is wiped. It never throws and gives up
 * after `waitMs`: a slow or offline network cannot block sign-out. When it
 * gives up, the in-flight DELETE may or may not still land; the local
 * unsubscribe has already been issued by then (it does not wait on the DELETE).
 */
export async function endPushForSignOut(waitMs: number = SIGN_OUT_PUSH_WAIT_MS): Promise<void> {
  writeLocalCategories([]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      disablePush().catch(() => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); }),
    ]);
  } catch {
    // Unreachable (both branches are guarded); kept so no caller sees a throw.
  } finally {
    clearTimeout(timer);
  }
  // Leave an explicit empty choice, not an absent key: a failed unsubscribe
  // can leave the old browser subscription alive. A passive settings read
  // must never re-enable default categories against retained health records.
  // The next account can choose its categories through an explicit action.
  writeLocalCategories([]);
  markResync(null);
}

export async function setCategories(
  categories: PushCategory[],
  companionAppointmentAt: number | null = null,
  companionDueDate?: number | null,
): Promise<void> {
  // Defaults are display suggestions, not a previously saved selection.
  const previous = readLocalCategories([]);
  const optedIn = categories.some(category => !previous.includes(category));
  writeLocalCategories(categories);
  if (!categories.length) markResync(null);
  await writeNotificationPolicy(categories);
  try {
    const subscription = await existingSubscription();
    if (subscription) {
      await syncSubscription(subscription, categories, companionAppointmentAt, companionDueDate, undefined, optedIn);
    }
  } catch {
    // The browser read can reject after another tab has cleared consent.
    if (categories.length && !readLocalCategories().length) return;
    markResync(optedIn ? "opt-in" : resyncMode() ?? "1");
  }
}

/**
 * K8 — turn the "acompañala al control" reminder on or off for this device.
 *
 * The flag goes to Dexie (the service worker reads it; it cannot read
 * localStorage) and the schedule is re-sent immediately, because the server
 * stores a list of fire times and replaces it wholesale on every publish.
 */
export async function setCompanionReminder(
  enabled: boolean,
  companionAppointmentAt: number | null,
  companionDueDate?: number | null,
): Promise<void> {
  try {
    const rows = await db().profile.toArray();
    const first = rows[0];
    if (first?.id) {
      await db().profile.update(first.id, { companionReminder: enabled });
    }
  } catch {
    // No profile yet, or storage refused. The toggle simply does not stick.
  }
  await refreshReminders(companionAppointmentAt, companionDueDate);
}

// ---------------------------------------------------------------------------
// Posting the subscription (F01, N5)
// ---------------------------------------------------------------------------

/**
 * Set when the server did not store the last subscription or schedule, so the
 * next app start re-sends all of it (`refreshWeeklyTips`). N5: a failed POST
 * used to be silent — the switch said "on" and the appointment reminders were
 * never on the server.
 */
const RESYNC_KEY = "mibebe.push.resync";

// "1" is the existing passive retry. Only an unacknowledged user action
// can promote it to "opt-in". The same key is cleared on every exit path.
type ResyncMode = "1" | "opt-in" | null;

function markResync(mode: ResyncMode): void {
  try {
    if (mode) localStorage.setItem(RESYNC_KEY, mode);
    else localStorage.removeItem(RESYNC_KEY);
  } catch {
    // Storage refused: the next settings visit re-sends anyway.
  }
}

function resyncMode(): ResyncMode {
  try {
    const mode = localStorage.getItem(RESYNC_KEY);
    return mode === "1" || mode === "opt-in" ? mode : null;
  } catch {
    return null;
  }
}

export function pushResyncPending(): boolean {
  return resyncMode() !== null;
}

/**
 * POST the subscription. True only when the server stored it.
 *
 * F01: the reminder times come from this phone's data, so they are filed under
 * the signed-in account only when that data belongs to it. On another
 * account's phone nothing is sent (and nothing is marked for resync: there is
 * nothing to retry until the data and the account agree). Signed out, the
 * subscription is anonymous, as it always was.
 */
async function postSubscription(input: Record<string, unknown>, optedIn: boolean): Promise<boolean> {
  const link = await ensureAccountLink();
  if (link.status === "mismatch") return false;
  // A sign-out may have cleared consent while we calculated the schedule
  // or verified its owner. Never republish the old choices in that case.
  if (Array.isArray(input.categories) && input.categories.length && !readLocalCategories().length) return false;
  // 0.13: the ONE place every schedule leaves this phone, so every path
  // (enable, settings, companion reminder, app-start refresh, resync) obeys
  // the pause. While paused the silenced categories go out of `categories` and
  // both schedules go out EMPTY — explicitly, because an omitted field tells
  // the route to keep what it had. The server also holds them at dispatch.
  const paused = isPausedHere();
  const body = paused
    ? {
        ...input,
        categories: categoriesWhilePaused(normaliseCategories(input.categories as PushCategory[] ?? []), true),
        reminders: [],
        consejos: [],
      }
    : input;
  const mode = optedIn ? "opt-in" : resyncMode() ?? "1";
  // Persist before sending. A late rejection must never recreate a marker
  // that sign-out, device wipe or a successful retry has already cleared.
  markResync(mode);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Push-Mode": mode === "opt-in" ? "opt-in" : "refresh",
  };
  if (link.status === "linked") headers[ACCOUNT_HEADER] = link.accountId;
  let ok = false;
  try {
    const res = await fetch("/api/v1/push", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    ok = res.ok;
  } catch {
    ok = false;
  }
  if (ok && resyncMode() === mode) markResync(null);
  if (ok && paused) rememberPauseApplied(true);
  else if (ok && "reminders" in input && "consejos" in input) rememberPauseApplied(false);
  return ok;
}

// ---------------------------------------------------------------------------
// 0.13 — the pause (rebuilt on the server-held pause; from PR 186)
// ---------------------------------------------------------------------------

/**
 * "1" while the last schedule this phone stored on the server was a paused
 * (empty) one. The app-start refresh is a narrow write that leaves the control
 * reminders alone; after a pause emptied them, the first unpaused start must
 * re-send everything instead. New key.
 */
export const PAUSE_APPLIED_KEY = "mibebe.push.pauseApplied";

function rememberPauseApplied(paused: boolean): void {
  try {
    if (paused) localStorage.setItem(PAUSE_APPLIED_KEY, "1");
    else localStorage.removeItem(PAUSE_APPLIED_KEY);
  } catch {
    // Storage refused: a resumed phone then re-sends at its next settings visit.
  }
}

function pauseWasApplied(): boolean {
  try {
    return localStorage.getItem(PAUSE_APPLIED_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * Re-publish this phone's whole schedule after a pause or a resume (wired in
 * SyncProvider). Paused: empty schedules cancel what was queued. Resumed: the
 * full schedule her settings ask for, the accompanied control fetched LIVE (a
 * null would cancel the companion's control reminder), no permission prompt.
 */
export async function applyPauseToPush(): Promise<void> {
  await writeNotificationPolicy(readLocalCategories());
  const subscription = await existingSubscription();
  if (!subscription) return;
  const views = await fetchSharedViews();
  const companion = accompaniedView(views);
  await syncSubscription(
    subscription,
    readLocalCategories(),
    companion?.paused ? null : companion?.snapshot?.nextAppointmentAt ?? null,
    companion?.paused ? "paused" : companion?.snapshot?.dueDate ?? null,
  );
}

/**
 * Send the subscription, its opt-ins, and the times to poke it.
 *
 * Every schedule is computed HERE, from local data, because the server cannot
 * read an appointment (§4.3) and does not know her timezone. It receives lists
 * of epoch milliseconds and nothing that says what any of them will say.
 */
async function syncSubscription(
  subscription: PushSubscription,
  categories: PushCategory[],
  companionAppointmentAt: number | null = null,
  companionDueDate?: number | null | "paused",
  onOwnTimes?: (times: number[]) => void,
  optedIn = false,
): Promise<boolean> {
  const json = subscription.toJSON();
  const now = Date.now();
  const reminders = categories.includes("recordatorios")
    ? await computeReminderTimes(now, companionAppointmentAt, onOwnTimes)
    : [];
  // PR-5b. An empty array is not the same as omitting the field: it is how a
  // device that has just turned "consejos" off **clears** the twelve weeks it
  // had already enqueued. Sending nothing would leave them to fire against an
  // opt-in that no longer exists — the send-time check in `dispatchDueReminders`
  // would swallow them, but a queue full of pokes nobody will ever receive is
  // a queue that lies about what the server is going to do.
  const consejos = categories.includes("consejos")
    ? await consejosTimes(now, companionDueDate)
    : [];

  // A failure is remembered (`RESYNC_KEY`) and the next app start re-sends
  // everything; nothing about the app breaks in the meantime.
  return postSubscription({
    endpoint: subscription.endpoint,
    keys: { p256dh: json.keys?.p256dh, auth: json.keys?.auth },
    categories,
    reminders,
    consejos,
  }, optedIn);
}

/**
 * "Semana nueva": the days HER week turns over, from her own FUM
 * (`weekStartTimes`) — or, once the baby is born, the baby's weekly and then
 * monthly birthdays (`babyAgeTimes`, growth plan item 9).
 *
 * A device with no pregnancy of its own that accompanies one (a companion) is
 * keyed to the OWNER's turnover day, from the due date in the companion
 * snapshot it already receives: LMP = due date − 280 days, then the same
 * `weekStartTimes`. Before, it used `weeklyTipTimes`, i.e. the weekday of
 * whenever the companion last opened the app, which wandered on every open.
 * The server still learns only the resulting epoch-ms list — never the week or
 * the due date (ARCHITECTURE §4). Snapshots carry no `gestationDays`, so an
 * owner with a non-default term is approximated at 280 days.
 *
 * `companionDueDate`: a number or null is what the caller already has from its
 * own shared-views fetch; `undefined` means "not known here", and the views
 * are fetched live (never cached, K2) — but only when this device has no
 * pregnancy of its own, so an owner's app start costs no extra request.
 *
 * Planning mode with no companion snapshot keeps the plain weekly slot.
 */
async function consejosTimes(
  now: number = Date.now(),
  companionDueDate?: number | null | "paused",
): Promise<number[]> {
  try {
    const pregnancy = notDeleted(await db().pregnancy.toArray())[0];
    const profile = notDeleted(await db().profile.toArray())[0];
    // Growth plan item 9 (G3): after the birth, the baby's birthdays instead.
    // Piece 0.13: the mode and the pause decide too (`ownWeeklyTimes`).
    const own = ownWeeklyTimes(
      { paused: isPausedHere(), mode: profile?.mode, lmpDate: pregnancy?.lmpDate, birthDate: pregnancy?.birthDate },
      now,
    );
    if (own !== null) return own;
  } catch {
    // Storage refused: fall through to the companion / plain weekly slot.
  }
  const dueDate = companionDueDate === undefined
    ? await liveCompanionDueDate()
    : companionDueDate;
  // 0.13: the accompanied pregnancy is paused — no week turns over for
  // anybody, and no plain weekly slot either.
  if (dueDate === "paused") return [];
  if (typeof dueDate === "number") {
    const times = weekStartTimes(lmpFromDueDate(dueDate), now);
    // Past week 42 of the owner's pregnancy there is no turnover left to key
    // to; the companion keeps the plain weekly slot rather than going silent.
    if (times.length > 0) return times;
  }
  return weeklyTipTimes(now);
}

/**
 * The accompanied pregnancy's due date, fetched live; null when none/offline,
 * "paused" when its owner paused tracking (0.13).
 */
async function liveCompanionDueDate(): Promise<number | null | "paused"> {
  try {
    const views = await fetchSharedViews();
    const companion = accompaniedView(views);
    if (companion?.paused) return "paused";
    const due = companion?.snapshot?.dueDate;
    return typeof due === "number" ? due : null;
  } catch {
    return null;
  }
}

/**
 * Turn on the "semana nueva" notice from the Hoy card, in one tap.
 *
 * With push already on, only the `consejos` schedule is re-sent (the narrow
 * write `refreshWeeklyTips` makes) so the companion control reminder is not
 * republished without its time. With push off, this is the same permission
 * request the Ajustes toggle makes.
 */
export async function enableWeekStartNotice(): Promise<PushStatus> {
  return enablePush(["consejos"], null, true);
}

/**
 * The onboarding Avisos step's "Sí": subscribe with exactly the categories she
 * left ticked there (pre-selected: `ONBOARDING_CATEGORIES`). Same single
 * permission request as every other path — only on her tap. Onboarding runs
 * before any companion relation can exist on this device, so there is no
 * companion appointment or due date to carry.
 */
export async function enableOnboardingNotices(
  categories: PushCategory[],
): Promise<PushStatus> {
  return enablePush(normaliseCategories(categories), null, false, null);
}

export type AppointmentSchedule = number[] | "off" | "error";
export { REMINDER_LEAD_MS } from "@/lib/appointments";

/**
 * When this device wants to be poked for upcoming prenatal controls.
 * Exported for `refreshReminders`, which settings and the appointment
 * editor call after a change.
 */
export async function computeReminderTimes(
  now: number = Date.now(),
  companionAppointmentAt: number | null = null,
  onOwnTimes?: (times: number[]) => void,
): Promise<number[]> {
  try {
    const profiles = notDeleted(await db().profile.toArray());
    const profile = profiles[0];

    const own = appointmentReminderTimes(profile?.nextAppointment, now);
    onOwnTimes?.(own);
    const wanted = [...own];
    // K8. The control of the pregnancy this device is accompanying. It comes
    // in as an argument rather than out of Dexie because it is somebody else's
    // appointment and is deliberately never stored here (K2: no cached copy of
    // a companion view, so that revocation cuts everything instantly). The
    // caller has it in memory from the shared-views fetch.
    if (profile?.companionReminder && typeof companionAppointmentAt === "number") {
      wanted.push(...appointmentReminderTimes(companionAppointmentAt, now));
    }

    return dedupe(wanted);
  } catch {
    return [];
  }
}

/**
 * Two people, one control: the mamá tracking it herself and accompanying
 * somebody whose control is the same minute would otherwise schedule the same
 * poke twice, and B5's fallback would then fire a second, redundant
 * notification.
 */
function dedupe(times: number[]): number[] {
  return [...new Set(times)].sort((a, b) => a - b);
}

/**
 * Re-send the schedule after an appointment changed. Safe to call always.
 *
 * `companionAppointmentAt` is the control of the pregnancy this device
 * accompanies, when the caller happens to have it. Omitting it means "I do not
 * know", and the companion poke is simply not scheduled this round — never
 * "there is no appointment", which would silently cancel a reminder from a
 * screen that has no business deciding that.
 */
export async function refreshReminders(
  companionAppointmentAt: number | null = null,
  companionDueDate?: number | null,
  onSchedule?: (schedule: AppointmentSchedule) => void,
): Promise<void> {
  await writeNotificationPolicy(readLocalCategories());
  const subscription = await existingSubscription();
  if (!subscription) {
    onSchedule?.("off");
    return;
  }
  const categories = readLocalCategories();
  if (!categories.length && !pushResyncPending()) {
    onSchedule?.("off");
    return;
  }
  // Report only the owner's actual slots, never a companion's or a
  // recomputed fallback that would drift as the editor re-renders.
  let own: number[] | undefined;
  const saved = await syncSubscription(
    subscription,
    categories,
    companionAppointmentAt,
    companionDueDate,
    (times) => { own = times; },
  );
  if (!onSchedule) return;
  if (!categories.includes("recordatorios") || Notification.permission !== "granted") {
    onSchedule("off");
  } else {
    onSchedule(saved && own ? own : "error");
  }
}

/**
 * PR-5b — re-enqueue the weekly tips, and nothing else.
 *
 * Twelve weeks are enqueued at a time and the list is replaced on every
 * publish, so something has to top it up or the tips quietly stop for anyone
 * who has not opened Ajustes in three months. This is that something, and it
 * is called on app start.
 *
 * It deliberately does **not** go through `refreshReminders`. That function
 * takes `companionAppointmentAt` and treats `null` as "I do not know" — but
 * the server replaces a category's schedule wholesale, so publishing a
 * recordatorios list assembled without it would silently cancel the K8
 * companion reminder on every single app open. Omitting the `reminders` field
 * entirely is the route's own way of saying "leave that category alone"
 * (`/api/v1/push` only touches a schedule whose field is present), which makes
 * this the narrow write it needs to be.
 */
export async function refreshWeeklyTips(): Promise<void> {
  return publishWeeklyTips(false);
}

async function publishWeeklyTips(optedIn: boolean): Promise<void> {
  // The 14-day nudge's clock (lib/push/lapse.ts): this runs on app start, so
  // it is the "she opened the app" signal. Recorded before the subscription
  // check so the anchor exists even while push is off.
  recordAppOpen();
  await writeNotificationPolicy(readLocalCategories());
  // A surviving browser registration after sign-out is not consent. Still
  // allow a pending empty schedule to clear an existing server subscription.
  if (!readLocalCategories().length && !pushResyncPending()) return;
  const subscription = await existingSubscription();
  if (!subscription) return;

  // N5: the last full publish never reached the server. Re-send all of it,
  // appointment reminders included — with the accompanied control fetched live
  // (as the service worker does) so the K8 companion reminder is not dropped.
  // 0.13: also the first start after a resume (a pause emptied both lists).
  if (pushResyncPending() || (pauseWasApplied() && !isPausedHere())) {
    const views = await fetchSharedViews();
    const companion = accompaniedView(views);
    await syncSubscription(
      subscription,
      readLocalCategories(),
      // 0.13: a paused accompanied pregnancy's control is not scheduled.
      companion?.paused ? null : companion?.snapshot?.nextAppointmentAt ?? null,
      // 0.13: a paused accompanied pregnancy gets no weekly slot at all.
      companion?.paused ? "paused" : companion?.snapshot?.dueDate ?? null,
      undefined,
      optedIn,
    );
    return;
  }

  const categories = readLocalCategories();
  const json = subscription.toJSON();

  // Offline or refused: the queue still holds whatever was enqueued last time.
  await postSubscription({
    endpoint: subscription.endpoint,
    keys: { p256dh: json.keys?.p256dh, auth: json.keys?.auth },
    categories,
    consejos: categories.includes("consejos") ? await consejosTimes() : [],
  }, optedIn);
}

export type PushTestResult =
  | "pending"
  | "sent"
  | "scheduled"
  | "not-subscribed"
  | "signed-out"
  | "rate-limited"
  | "offline"
  | "failed";

async function markPushTest(on: boolean): Promise<void> {
  try {
    const cache = await caches.open(PUSH_TEST_CACHE);
    if (on) await cache.put(PUSH_TEST_KEY, new Response(String(Date.now())));
    else await cache.delete(PUSH_TEST_KEY);
  } catch {
    // Without the marker the test still arrives, worded as an ordinary notice.
  }
}

/**
 * Owner acceptance — ask the server for one poke to THIS device.
 *
 * `delayMs` 0 sends now; 20 000 gives her time to close the app first, which
 * is the case a real phone has to pass. The server answers for the delayed
 * form before sending, so "scheduled" is not proof of delivery: the
 * notification arriving is.
 */
export async function sendTestNotification(delayMs: 0 | 20_000 = 0): Promise<PushTestResult> {
  if (!supported()) return "not-subscribed";
  try {
  // She asked for this: wait for a slow service worker, and say so if it never
  // came up instead of claiming this phone has no subscription.
  const registration = await readyRegistration(EXPLICIT_READY_MS);
  if (!registration) return "pending";
  const subscription = await registration.pushManager.getSubscription();
  if (!subscription) return "not-subscribed";

  const link = await ensureAccountLink();
  if (link.status === "offline") return "offline";
  if (link.status !== "linked") return "signed-out";

  await markPushTest(true);
  let res: Response;
  try {
    res = await fetch("/api/v1/push/test", {
      method: "POST",
      headers: { "Content-Type": "application/json", [ACCOUNT_HEADER]: link.accountId },
      body: JSON.stringify({ endpoint: subscription.endpoint, delayMs }),
    });
  } catch {
    await markPushTest(false);
    return "offline";
  }

  if (res.status === 200) return "sent";
  if (res.status === 202) return "scheduled";
  await markPushTest(false);
  if (res.status === 401) return "signed-out";
  if (res.status === 429) return "rate-limited";
  if (res.status === 404 || res.status === 410) return "not-subscribed";
  return "failed";
  } catch {
    await markPushTest(false);
    return "failed";
  }
}
