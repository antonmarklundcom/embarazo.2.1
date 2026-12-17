# Mi Bebé: review and build plan, 17 December 2026

Read-only review of `main` at `05eff09`. No code was changed. Written by the manager session (Claude Fable 5.2).

**Status of this document:** Astra 6.3's code review ran on 17 December (read-only, high effort, 8 minutes, 30 findings; full text kept locally in the Council run folder `200746-codex-astra-brief-code-5159`). Astra recommends holding the next release for its eight most serious findings. The manager rechecked 9 of the 30 against the code and all 9 held; the rest are marked "Astra, not rechecked". Astra's product review also ran (8 minutes, 18 proposals, run folder `200807-codex-astra-brief-product-d141`); the manager rechecked 6 of them and all 6 held. It is in section 2b.

Who found what:
- **Fable**: Claude Fable 5.2, the manager session (sync, request guards, rate limits, push, checks, Baby Journey comparison).
- **Sonnet**: two Claude Sonnet 5.5 read-only audits (product journeys and content; performance, offline, accessibility, code health).
- **Astra**: OpenAI Astra 6.3 (`gpt-6.3-astra` as requested; the Codex CLI does not report the model that ran) through the Council skill, blind to the Claude findings.

Labels: **checked** = the manager read the code path or reran the count; **Sonnet, not rechecked** = the audit says it read the code, the manager did not repeat it; **guess** = inferred.

Security: L3 for the plan as a whole (auth gate, service-worker caching, sync, push, sharing snapshot, one migration) | each item below carries its own level | local evidence only. Nothing live was tested or probed.

Earlier work this builds on and does not repeat: [BABYJOURNEY-BENCHMARK-2026-11-25.md](../BABYJOURNEY-BENCHMARK-2026-11-25.md), [PRODUCT-BACKLOG-2026-11-26.md](../PRODUCT-BACKLOG-2026-11-26.md), [`STATUS.md`](../../STATUS.md), [`KNOWN-ISSUES.md`](../../KNOWN-ISSUES.md).

---

## 1. Summary

Mi Bebé is a free pregnancy app for Paraguay: a web app that installs from a link, keeps her data on the phone first, syncs to a server copy, and shares a limited view with a partner or family.

The two model families found different things, which is the point of asking both. The Claude side found the heavy install, the app waiting on the network, the long way in, thin content and the quiet period after birth. It judged sync, account separation and sharing to be solid. **Astra disagreed, and was right:** the core of sync holds (paging, ownership, last-write-wins), but around it Astra found real defects in privacy after sign-out, backup and restore, journal conflict recovery, photo deletion, sharing permissions and account deletion, plus three small bugs any user can hit today. None of these was in `KNOWN-ISSUES.md`.

### The 10 most important findings

| # | Finding | Why it matters | Found by | Label |
|---|---|---|---|---|
| 1 | **Private health details stay readable after sign-out.** `/emergencia` is a public page (`lib/auth/access.ts:7`) and reads blood group, allergies and contacts straight from the phone's storage (`app/(app)/emergencia/page.tsx:267-280, 381-397`); sign-out does not clear that storage. Contacts can also be edited there. | Anyone holding the phone after she signs out sees them. See disagreement 2: part of this may be wanted in an emergency. | Astra A01 | checked |
| 2 | **Backup and restore can destroy what they protect.** A backup file with an empty `tables` object passes validation and the import then clears every store (`lib/backup.ts:171-205, 250-293`). Unresolved journal conflicts are never exported and are wiped on import. | Restore is the last line of defence; it must refuse a bad file and show counts first. | Astra A03, A08 | checked |
| 3 | **Journal recovery loses text.** The kept "losing version" of a PIN-encrypted note has its text stripped (`lib/sync/merge.ts:86-104, 288-316`), and "Recuperar la mía" does not undo a remote deletion (`lib/sync/client.ts:759-771`). | The one place the app promises nothing is silently lost. | Astra A04, A09 | checked |
| 4 | **Three everyday bugs.** Recording a mood makes that day's diary note vanish from Diario (`lib/journal/mood.client.ts:41-48`, `diario/page.tsx:48-50`). Removing and re-adding a favourite name fails on a unique index (`nombres/page.tsx:36-56`, `lib/db.ts:521`). After a correct PIN, notes already on screen stay locked. | Cheap to fix, and the kind of thing that earns one-star reviews. | Astra A10-A12 | first two checked; PIN one not rechecked |
| 5 | **The first install downloads about 16 MB.** The service worker precaches every file in `public/` (676 files, 15,787,600 bytes), including 107 social-preview images the app never shows and every picture in two formats. `next.config.ts:9-15` sets no exclusion. | Prepaid mobile data; one failed file fails the whole offline install. | Sonnet | checked |
| 6 | **Switching things off does not reliably switch them off.** Turning photo backup off does not stop an upload already running or another device with old settings; deleting a photo mid-upload can leave it on the server; a sharing opt-out made offline can be overwritten by another device; deleting the account can leave a push subscription that re-registers. | These are the promises in the data contract (section 4 of `ARCHITECTURE.md`). | Astra A05-A07, A18 | Astra, not rechecked |
| 7 | **A revoked session is accepted while the database is failing.** `accountState` returns "unknown" on a query error and the session callback then lets the token through without the version check (`lib/server/auth.ts:74-86, 346-363`). | "Cerrar sesión en todos los dispositivos" and password reset rely on that check. | Astra A02 | checked |
| 8 | **Every screen change waits for the network.** `components/AccountEntryGate.tsx` rechecks the account on each route change and each return to the app, and hides the page while it waits (up to 10 s). | The opposite of offline-first on bad data. | Sonnet | checked |
| 9 | **Nobody would know if it breaks.** No error reporting anywhere; cleanup of deleted accounts and orphan photos runs only inside the push scheduler and its failure is swallowed (`app/api/v1/push/dispatch/route.ts:41-64`); a reminder is stamped "sent" before it is sent, so a crash in between loses it; the MySQL tests are in no check; CI is off until January. | A launch needs a way to see failures before users report them. | Fable; Astra A20, A21, A30 | no-reporting and stamp-before-send checked; rest not rechecked |
| 10 | **The way in is long and the way back is weak.** Ten screens before her week; a required department question that promises nearby places that do not exist; reminders stop for anyone who stops opening the app; after the birth, four fixed cards and the family is never told. | Drop-off at the start and at the birth. | Sonnet | missing birth field and the switched-off nudge checked; rest not rechecked |

Also found and in the plan: sync throttled per IP address (Fable, Astra A27), rejected records reported as a successful sync (Fable, Astra A15), an edit made during a slow sync left unsent (Astra A14), two edits in the same millisecond never converging (Astra A13), the support console showing whole invitation codes (Astra A19), the AI spending pause failing open on a flag error (Astra A22), admin actions that can commit without their audit row (Astra A28), and updates that replace the running app at once (Sonnet).

### What was checked and found solid
By both families: pull paging with a server clock and a composite cursor, account ownership enforced inside sync transactions, Dexie migrations pinned per version. By Astra: companion reads check live membership and role, password reset consumes its token atomically and bumps the session version, photo keys are scoped to the account with signed size and type, auth diagnostics log only allow-listed error classes. By the Claude side: cross-site request refusal on mutations, admin as 404 for non-admins, push with no content on the server, the private-route rules in the service worker, fonts (69 KB), week and guide pages as server components, onboarding surviving a refresh, the deletion flow, clean voseo with no English leftovers.

---

## 2. Disagreements

### Fable and Sonnet
| Topic | Sonnet | Fable | Decision |
|---|---|---|---|
| "Cerca tuyo" tab opens an empty page | Top finding | Wrong: `app/(app)/layout.tsx:14` hides the tab while there is no content (PR 167) | Dropped. The required department question stays as a finding. |
| Remove `@tanstack/react-query` | Yes, saves about 13 KB | Low value until the 16 MB install is fixed | Kept, last in wave 1 |
| Daily tips behind the reviewer gate | Gate them now | That empties Hoy's daily tip | Owner decision 4 below |

### Fable and Astra
| # | Topic | Astra | Fable | Decision |
|---|---|---|---|---|
| 1 | Is sync, account separation and sharing solid? | No: 8 findings it rates as data loss or security, 14 serious | Fable's first read said yes | **Astra is right.** Fable read the central sync path and stopped there; the defects are in the paths around it (conflicts, backup, photos, sharing levels, deletion). The summary is corrected. |
| 2 | Emergency page after sign-out (A01) | Top severity; require a matching account for the personal parts | Real, but blood group, allergies and contacts on an emergency page may be exactly what a helper needs | Fix the editing and the sign-out leak by default; let her choose "mostrar mis datos de emergencia sin cuenta" (owner decision 9). |
| 3 | Severity | A01 to A08 all top severity, hold the release | A02, A03 and A08 need an unusual condition (a database error at that moment; a damaged but well-formed file); A13 needs two edits in the same millisecond | All stay in wave 0 because the app launches in early 2027 and they are cheap; A13 moves to wave 1. Nothing is dropped. |
| 4 | Rate limiting (A27) | Shared counters across processes | Per-account limit first; shared counters only when there is more than one process | Per-account now (item 1.6), shared store later `[COMPLETAR: how many processes Hostinger runs]`. |
| 5 | "Hold the next release" | Yes | The app is live but in soft launch with few users, and the fixes are code-only | No new promotion and no Play submission until wave 0 is merged; ordinary fixes may still ship. |

---

## 2b. Astra's product review

Astra's one-line advice for an early-2027 launch: build it around three promises, **understand your week, arrive prepared at your next control, involve someone you trust**, and hold promotion until its first eight proposals are done. The manager agrees with the three promises as the launch message.

| # | Astra's proposal | Label | Where it goes |
|---|---|---|---|
| P1 | Shared phone: after sign-out the public emergency page and the week index still show the previous user's details | checked | 0.2 |
| P2 | **"Preparar mi control" puts every diary note with text into the report she shows the obstetra** (`herramientas/resumen/page.tsx:366-374`), plus full weight history. Make notes opt-in, with a preview of what the other person will see | checked | new 0.12 |
| P3 | Health advice already live without review: 72 daily tips marked "pending medical review" in the code itself (`lib/dailyTips.ts:55`); week 18 says the scan is at 18 to 22 weeks while the suggested question says about 20 to 24 | comment checked; the week numbers not rechecked | owner decision 4; reviewer |
| P4 | **No way to pause after a loss.** Switching to "Planeando" keeps the pregnancy record, and the weekly notification reads the pregnancy dates without looking at the mode (`lib/push/client.ts:480-505`), so she keeps getting "tu semana nueva" | checked | new 0.13 |
| P5 | The invitation says it shares week, due date and next control; it also shares the baby's nickname | Astra, not rechecked | new 2.9 |
| P6 | Birth transition unfinished: family still sees the pregnancy week, prenatal reminders continue, the Checklist tab still offers trimester tasks | missing birth field checked earlier | 2.2 widened |
| P7 | **Control reminders can silently not fire.** A date without a time is stored as midnight and the reminder is 24 hours before, so a control entered the afternoon before gets none. The settings card says "Solo en este dispositivo, sin notificaciones", which is no longer true | midnight default and the copy checked; the missed reminder not rechecked | new 0.14 |
| P8 | Value before sign-in exists already: `/semana` and every week page are public. Welcome has no "elegí tu semana", and "ver todas" on a public week page points to `/progreso`, which needs an account | checked | new 2.10; changes owner decision 7 |
| P9 | Shorter setup; say clearly that new accounts are Google-only when that is the policy | Astra, not rechecked | 2.1 |
| P10 | Hoy should answer "what do I need to do today": an imminent control goes above the hero; order the rest on the phone from her own records. The backlog's "skip" on personalisation is too broad: ordering done on the device breaks no promise | Astra, not rechecked | new 2.11 |
| P11 | A different week every week, but do not chase Baby Journey's word count: one new observation, one action, one question for the control, one way someone can help. Replace scolding lines ("No te la saltees") | Astra, not rechecked | 3.1 reshaped |
| P12 | **The 42 family lines from PR 170 never reach the family.** They show only in the mother's own switcher (`components/PerspectiveSwitcher.tsx:173`); the companion's home, the public week page and the WhatsApp partner message still use the six-week band text | checked | new 2.12; backlog label "done" is wrong |
| P13 | The trimester checklist cannot be ticked; it is a list of links | Astra, not rechecked | 3.5 |
| P14 | "Preparar mi control" is not available offline in a waiting room | covered by A23 | 0.11 |
| P15 | The daily poll rewards nobody until 30 answers exist; a private seven-day reflection gives something back from day one | Astra, not rechecked | 2.5 |
| P16 | After birth: build the first month well (her recovery, paperwork, next appointment) before the whole first year | Astra, not rechecked | 3.2 reshaped |
| P17 | Clinic QR card that opens a public week; a WhatsApp link that shares a page without granting family access; take empty pages (directory, events, recommended) out of the sitemap | Astra, not rechecked | 4.1, new 4.7 |
| P18 | Income: fixed-price sponsorship of a clearly marked optional directory or printed material; never targeted, never on emergency screens or in notifications | agrees with section 5 | owner, later |

### Where Astra and the manager differ on product
| Topic | Astra | Fable | Decision |
|---|---|---|---|
| Content depth | Do not chase word count; four useful things per week | The earlier plan said 250 to 400 words in three voices | Astra's shape first (cheaper, easier to review); longer text only where testers ask for it |
| First year after birth | First month first | All 12 months drafted hidden | Astra's order |
| Her week before sign-in | Mostly a routing fix: the pages are already public | Treated it as an owner decision about the account contract | Astra is right; decision 7 shrinks to "may Welcome link to them" |
| Pause after a loss | Launch requirement | Was in "later" in the backlog | Astra is right; it is in wave 0 |
| Baby Journey's couple game and calculators as a way in | Did not rank them | Wave 4 | Kept in wave 4, after P8's routing fix shows whether public pages convert |

---

## 3. What Baby Journey still teaches (new since the November benchmark)

Read on 17 December from 12 public pages of babyjourney.io and babyjourney.se. Rule unchanged: adopt the mechanic, never the material.

| Their mechanic | What it does for them | Paraguay version | Plan item |
|---|---|---|---|
| A 50-question couple game that works on the web with no account | Brings people in from a shared link | "Para conversar" (36 cards, already built) opened on the public site, with a WhatsApp share per card and "seguí en la app" | 4.1 |
| Web calculators (due date and others) with a download prompt | Search traffic turned into installs | Due-date calculator on embarazo.com.py that ends on her week, then the app. Needs the "see her week before sign-in" decision | 4.2 |
| Checklists are told to advertisers as "one of the most clicked features" | Their most used practical tool | Invest in checklists: a baby checklist, the hospital bag per care path (público, IPS, privado). Later, one clearly marked sponsored place, opt-in | 3.5 |
| Birth letter and birth story | Sticky emotional features | "Mi plan de parto" (already planned) and "La historia del nacimiento": a short page she fills in after "ya nació" and can send to the family by WhatsApp | 3.4, 4.3 |
| Baby, mother, partner in every weekly page | Their second most praised thing | Three voices per week (already planned, hidden until reviewed) | 3.1 |
| Weekly content in the first months after birth, then monthly | Keeps users after the birth | Baby stage pages by month, plus her own recovery | 3.2 |
| "Experts" named only as professions, no person | A weakness: nobody to trust by name | A named Paraguayan obstetra with registration number beats them on their strongest point | owner decision 1 |
| No kick counter or contraction timer on their site | A gap | Already ahead here; say so in the Play listing | none |
| Inactive accounts deleted after 24 months | A clear retention rule | State a retention period in the privacy policy and enforce it in the existing maintenance job | 4.5, owner decision 6 |
| AI chat answering from their own articles | A way to ask anything | Not now. A plain offline search over guides, FAQ and week pages gives most of the value with no AI and no data cost | 4.4 |
| Free app paid by brands, with week-targeted ads | Their income, and half of their low reviews | Do not copy. Keep any income in one opt-in place and never target by week | section 5 |

---

## 4. Build plan in waves

Each item is a brief a worker can be given as is. Builder: **Astra medium** for normal pieces, **Astra high** for hard ones, **Opus 5.5** where the piece needs careful judgement in Claude-written code, **manager** for pieces too small to brief. Every brief also carries the repo's standing rules (`AGENTS.md`): touch only the listed files, run the listed gates, no renamed storage keys, cache names or routes.

### Wave 0: before the launch (Astra's findings; needs nobody except decision 9)

All found by Astra 6.3. Because Astra found them, the builder should be Astra for most (it traced the paths), with the manager rerunning the real checks and one Opus 5.5 review of each diff, so each family checks the other. Every item adds a regression test that fails on today's code.

**0.1 Small bugs users hit today (A10, A11, A12).** Size S each. Builder Astra medium. Security L1.
- Favourite names: look up by name including soft-deleted rows and reactivate (`app/(app)/herramientas/nombres/page.tsx`).
- Mood: a mood check-in must not turn a diary note into a symptom entry; give the check-in its own record or stop the diary filter from hiding noted entries (`lib/journal/mood.client.ts`, `diario/page.tsx`). No change to stored shapes without listing it in the PR.
- PIN: notes on screen decrypt when the PIN is entered (`diario/page.tsx`, `sintomas/page.tsx`; `resumen/page.tsx:141` already does it right).

**0.2 Emergency page and week index after sign-out (A01).** Size M. Builder Astra medium. Needs decision 9.
- Files: `app/(app)/emergencia/page.tsx`, `components/WeekIndex.tsx`, `components/AccountEntryGate.tsx` (read only), tests, `e2e/`.
- Do: general emergency information stays public and offline; personal lines and all writes mount only for the verified account on this phone, or under the explicit setting from decision 9.
- Security: L3 areas 1, 2, 3 | health data shown on a public route.

**0.3 Backup you can trust (A03, A08).** Size M. Builder Astra high.
- Files: `lib/backup.ts`, the import screen in Ajustes, `e2e/backup-restore.spec.ts`.
- Do: require the full table set for the file's version and validate each record's shape; show "esta copia tiene N registros; en este teléfono hay M" and ask before replacing; refuse a copy with nothing in it; include unresolved conflicts in a new backup version; restore test runs in a clean browser and compares records, encrypted notes, conflicts and photo hashes.
- Security: L3 areas 3, 11 | restore and data replacement.

**0.4 Journal conflicts and recovery (A04, A09, A16).** Size M. Builder Astra high.
- Files: `lib/sync/merge.ts`, `lib/sync/client.ts`, `lib/sync/restore.test.ts`.
- Do: a local-only serializer for the kept version that keeps the encrypted text; "Recuperar la mía" clears the deletion and restores the whole entry in one transaction; a deletion from another device keeps this phone's body underneath for the recovery period; tests go through real Dexie writes with encrypted fixtures.
- Security: L3 areas 3, 11.

**0.5 Session check fails closed (A02) and the AI pause fails closed (A22).** Size S to M. Builder Opus 5.5 (it is `lib/auth/**`), reviewed by Astra.
- Do: "unknown" account state refuses protected server work with a retryable error instead of accepting the token; the offline grant on the phone is untouched. A failed flag read never resumes paid image generation.
- Acceptance: tests with a failing database for a revoked token and for the pause.
- Security: L3 areas 1, 2, 13.

**0.6 Off means off: photos (A05, A06, A24).** Size L. Builder Astra high.
- Do: photo backup consent and a generation number stored for the account on the server; signing and confirming an upload check them; a deletion before confirmation leaves a marker that defeats the late confirmation; restore reports restored, skipped and failed separately.
- Needs a migration; rollback written in the PR.
- Security: L3 areas 3, 5, 9, 11.

**0.7 Off means off: sharing (A07) and invitations in support (A19).** Size L. Builder Astra high.
- Do: sharing levels become authoritative on the server with a revision; a snapshot from a device with older levels is refused; a failed opt-out is kept and retried. Support sees an invitation id, never the code; codes are stored as digests; a revoked invitation cannot be extended.
- Security: L3 areas 1, 2, 3, 10.

**0.8 Account deletion completes (A17, A18, A20).** Size M. Builder Astra medium.
- Do: deletion ends the push subscription and clears its local settings; an anonymous refresh cannot re-create a subscription that belonged to an account; a local reset reachable from the "otra cuenta" screen; cleanup of interrupted deletions and orphan photos runs on its own schedule entry and reports failure instead of `null`.
- Security: L3 areas 3, 11.

**0.9 Sync leaves nothing behind (A14, A15; folds in item 1.7).** Size M. Builder Astra medium.
- Do: an edit made during a running sync triggers another pass when it ends; rejected records make the result "partial" with a count and reason; size is checked in bytes.

**0.10 Reminders and audit (A21, A28).** Size M. Builder Astra medium.
- Do: a claim that expires instead of a "sent" stamp before sending, a few sends at a time, a time limit per run; support actions and their audit row in one transaction.

**0.11 Checks that would have caught these (A30, A23).** Size S to M. Builder Astra medium.
- Do: `npm run test:mysql` in `npm run verify` when a local MySQL is available; precache `/herramientas`, the planning checklist and `/herramientas/resumen` (where an appointment reminder lands) and test offline navigation through the real tabs.

**0.12 The control report shows only what she chose (P2).** Size M. Builder Astra medium.
- Files: `app/(app)/herramientas/resumen/page.tsx`, tests, e2e.
- Do: default to her questions and recent observations; sections and individual notes are picked by her; a "esto es lo que va a ver" preview before printing or showing. No diary text without a deliberate choice.
- Security: L3 area 3 | disclosure of health notes to another person.

**0.13 Pause (P4).** Size M to L. Builder Opus 5.5 for the copy and flow, Astra review. Needs decision 10.
- Do: "Pausar el seguimiento" in Ajustes and from the mode switch: stops weekly and reminder notifications for the pregnancy, stops the family snapshot updating (the family sees a neutral "en pausa" or nothing, her choice), hides celebratory cards, keeps every record, asks for no reason. Weekly scheduling must read the mode and the pause.
- No medical or bereavement text is written by a model without the reviewer; the first version is practical wording only `[COMPLETAR: support line the reviewer approves]`.
- Security: L3 areas 2, 3 | what a companion sees changes.

**0.14 Control reminders that fire (P7).** Size M. Builder Astra medium.
- Files: `lib/appointments.ts`, `lib/appointments.client.ts`, `lib/push/client.ts`, `components/ajustes/AppointmentSettings.tsx`.
- Do: a date without a time reminds at a daytime hour the day before and again that morning; a control saved less than a day ahead still gets a reminder; after saving, show "te avisamos el … a las …"; fix the "sin notificaciones" line; offer discreet wording for the lock screen ("Tenés un recordatorio") at opt-in.
- Acceptance: table-driven tests for date-only, timed, same-day, moved and short-notice controls.
- Security: L1.

### Wave 1: fast and reliable on a cheap phone (needs nobody)

**1.1 Cut the install to under 3 MB.** Size M. Risk medium. Builder Astra high.
- Goal: the service worker precaches the app shell, fonts and icons only. Pictures are cached when first seen.
- Why: finding 1.
- Files: `next.config.ts` (Serwist options only, not the headers), `app/sw.ts`, a new test under `lib/sw/`.
- Do: exclude `assets/img/**`, `screenshots/**` and `*-og.jpg` from the precache (read the Serwist 9.5 docs for the exact option); keep a runtime cache-first rule for `/assets/**` with an entry limit and an age limit; add the same limits to the existing `mibebe-semanas` cache; keep the current week's picture and the next two weeks available offline.
- Acceptance: a test reads the built manifest and fails above 3,000,000 bytes or if any `-og.jpg` is listed; `e2e/offline.spec.ts` green; airplane-mode cold install still opens Hoy, the current week, pataditas and `/emergencia`.
- Security: L2 | caching of public files | local evidence only.

**1.2 Register the service worker after the first screen is usable.** Size S. Builder Astra medium.
- Files: `components/ServiceWorkerRegistration.tsx`.
- Do: register on `load` plus idle time, not in the mount effect.
- Acceptance: unit test for the timing helper; offline spec green.
- Security: L1.

**1.3 Stop hiding the app while the account is rechecked.** Size M. Risk high. Builder Opus 5.5, then one Astra review of the diff.
- Goal: a phone with a verified account shows its screens at once and rechecks in the background; the recheck runs once per session and at most every 5 minutes on focus; content is never hidden for a same-account recheck.
- Why: finding 2.
- Files: `components/AccountEntryGate.tsx`, `lib/auth/access.client.ts`, `lib/auth/status.ts`, their tests, `e2e/revoked-companion.spec.ts`. `lib/auth/**` is normally off limits; this brief lists it on purpose.
- Must not change: sign-out, deletion, restore or an account change in another tab still close the screen at once; a different account on the phone is still refused.
- Acceptance: existing gate and revocation tests green; new tests for "focus within 5 minutes makes no request" and "revoked in another tab unmounts at once"; e2e shows no "Comprobando tu cuenta…" on a route change.
- Security: L3 areas 1 and 2 | session check and account ownership on the device | local evidence only.

**1.4 Calm updates.** Size M. Builder Astra medium.
- Files: `app/sw.ts`, `components/UpdateToast.tsx`, `lib/sw/pageRevision.ts`.
- Do: remove `skipWaiting`; show "Hay una versión nueva · Actualizar" and switch on tap or on the next cold start; give each precached page a revision from its own content so an unchanged page is not downloaded again.
- Acceptance: unit test that two builds with one changed page differ in one revision; e2e update test.
- Security: L2 | caching policy.

**1.5 Service worker: private by default for the API.** Size S. Builder Astra medium.
- Why: `app/sw.ts:144` lists the routes that must never be cached; a new route that reads the session is cached across accounts until someone remembers to add it.
- Do: every `/api/v1/` request is network-only except a short public list (flags, placements, directory, preguntas, poll results).
- Acceptance: the existing cache-invariant test is rewritten to assert the default.
- Security: L2 | caching of account responses.

**1.6 Sync limits per account, not per address.** Size S. Builder Astra medium.
- Why: finding 8.
- Files: `app/api/v1/sync/route.ts`, `lib/rateLimit.ts`, `app/api/v1/api.test.ts`.
- Do: keep a generous per-address limit before the session check (300 a minute, the existing `CHEAP_READ_LIMIT`), then 30 a minute keyed by user id.
- Acceptance: a test with two users behind one address, neither throttled by the other.
- Security: L3 area 7 | rate limiting on an authenticated route.

**1.7 Tell her when something did not sync.** Folded into 0.9. Size M. Builder Astra medium.
- Why: finding 9.
- Files: `lib/sync/client.ts`, the sync status component in Ajustes, tests.
- Do: count rejected records into the sync state; show one line ("Hay N registros que no pudimos guardar en tu cuenta. Revisá la fecha y hora del teléfono.") with a retry; when the phone's clock is corrected, re-stamp a rejected record on the next edit only (no silent rewrite of timestamps).
- Acceptance: convergence test with a clock set 2 days ahead.
- Security: L1.

**1.8 Know when it breaks.** Size M. Builder Astra medium. **Needs owner decision 2 first.**
- Goal: counts only, in the spirit of the data contract: `(day, route group, error kind, app version)`, no user, no address, no message text. One page in `/admin` with the last 14 days, plus "push scheduler last ran" and "last sent" times.
- Files: `lib/server/schema.ts` and one migration, a new `/api/v1/stats/error` route, `app/global-error.tsx`, `app/(app)/error.tsx`, `lib/server/maintenance.ts`, an admin page. The schema test that pins the list of counters fails on purpose and is updated in the same PR with a `DECISIONS.md` entry.
- Security: L3 areas 3 and 7 | a new aggregate table and public route.

**1.9 Lighter first screen.** Size M. Builder Astra medium.
- Do: load sync, photo and push client code with `import()` after idle (`SyncProvider`, `ServiceWorkerRegistration`); validate seed content at build time only and ship plain typed JSON (`lib/seed/articles.ts`, `comparisons.ts`, `directory.ts`); share one auth-status request between the gate and sync; ask `/api/v1/sharing` only for a signed-in user; replace react-query with a small cached fetch if the measured saving is still worth it.
- Acceptance: `npm run perf` before and after, numbers in the PR; first-load script size for `/` down by at least 25% `[COMPLETAR: baseline from a fresh build]`.
- Security: L1.

**1.10 A `ready` and `secrets:check` command, and a budget check.** Size S. Builder Astra medium.
- Already on the backlog (section 7 D). Add the precache byte budget from 1.1 and a first-load script budget to `npm run verify`.

### Wave 2: a shorter way in, and reasons to come back

**2.1 Onboarding in three screens.** Size L. Builder Opus 5.5.
- Goal: sign in, one date screen ("primer día de tu última regla" or "fecha probable de parto", with "no sé" opening the other methods), then Hoy. Profile, department, nickname, invitation and notifications become cards on Hoy that she can dismiss.
- Files: `components/Onboarding.tsx`, `components/onboarding/*`, `lib/onboarding/progress.ts`, `e2e/onboarding.spec.ts`. No new stored fields.
- Also: department becomes optional and its promise is rewritten until the directory has content; an "o con tu correo" link on the account step.
- Acceptance: the funnel in `/admin/metricas` keeps its steps comparable (map old steps to new); e2e for refresh mid-flow and the Google redirect.
- Security: L1 (no auth logic changes; if the account step's logic is touched, L3 area 1).

**2.2 The family learns the baby was born.** Size M. Builder Astra high.
- Files: `lib/sharing/*`, `lib/server/sharing.ts`, `app/api/v1/sharing/route.ts`, `components/CompanionHome.tsx`, tests.
- Do: add "born" and the baby's age in weeks to the whitelisted snapshot (not the birth date itself unless owner decision 5 says yes); a companion view after birth with how to help this week.
- Security: L3 areas 2 and 3 | a new field shared with another account.

**2.3 "Ya nació" reachable from week 22.** Size S. Builder manager or Astra medium. A quiet link on Hoy before week 37 (`lib/baby/age.ts:23`); the card stays from 37.

**2.4 The return nudge.** Size M. Builder Astra high.
- Do: add the push category with a migration (`drizzle/`, `lib/push/categories.ts`), mirror "last opened" where the service worker can read it, switch on `LAPSE_NUDGE_SERVER_READY`, add the toggle in Ajustes; let the server keep the weekly queue going without an open (the server already knows only times, so nothing new is learned).
- Limit: one nudge after 14 days, a second after 30, then silence.
- Security: L3 areas 3, 9, 11 | migration on a live table; rollback written in the PR.

**2.5 "Tu semana en resumen".** Size S to M. Builder Astra medium. A card at the week change built from her own records on the phone (kicks counted, mood days, photos, next control). Nothing leaves the device.

**2.6 Ajustes in four groups, and "Anotar control" on Hoy.** Size M. Builder Astra medium. `AjustesClient.tsx` has about 25 sections on one page; the appointment that drives reminders is buried in it.

**2.7 One name per thing.** Size S. Builder manager. "Avisos" everywhere (not "Notificaciones"), "Fotos", and baby-mode names for tools that still say "panza".

**2.8 Accessibility pass.** Size M. Builder Astra medium.
- Text colours that fail contrast on tinted cards (terracotta on rosa 3.65:1 and on arena 3.87:1; sage on cream 3.69:1) `[Sonnet, not rechecked]`; a stable label and a quiet live region for the contraction timer; one shared picture viewer with focus handling for carné and fotos; smallest text 0.75rem in rem units; allow landscape in the manifest.
- Acceptance: axe in e2e stays green and gains the timer and viewer pages.

**2.9 Show exactly what an invitation shares (P5).** Size M. Builder Astra medium. A preview built from the real snapshot fields; she can leave out the nickname and the control date; partner and family shown separately. Security: L3 areas 2, 3.

**2.10 "Elegí tu semana" on Welcome (P8).** Size S. Builder Astra medium. Link Welcome to the public week index; "ver todas" on a public week page goes to the public index, not `/progreso`. Depends on 0.2. Security: L1.

**2.11 Hoy answers "what today" (P10).** Size M. Builder Astra medium. A control within two days goes above the hero; otherwise one next action chosen on the phone from her own records. Nothing about the choice leaves the device.

**2.12 The family lines reach the family (P12).** Size S to M. Builder Astra medium. Use the 42 weekly lines on the companion's home, the public week page's family section and the WhatsApp message; correct the backlog label.

### Wave 3: content, hidden until the reviewer signs (needs owner decisions 1 and 3)

All drafted from official sources with the source on every claim, stored under the country rule, and invisible until an approval exists. Builder: Opus 5.5 for drafting; Astra reviews structure and tests, not medicine.

- **3.1 A different week every week**: one new observation for her, one action, one question for the control, one way someone can help; three sample weeks (early, middle, late) first to test tone, then weeks 4 to 13. Longer text only where testers ask for it. Replace scolding imperatives.
- **3.2 The first month after birth first** (her recovery, paperwork, the next appointment, how to ask for help), then baby by month to 12, each with baby, her recovery, and who accompanies her; one warm line per stage that is not medical can go live at once.
- **3.3 PAI vaccine calendar** as a dated copy of the official table with its link and a reminder before each age `[COMPLETAR: ages from the official source, after the reviewer signs]`.
- **3.4 "Mi plan de parto"** with prompts per care path.
- **3.5 Checklists**: the trimester list becomes tickable (done, skip, remind me later) with one open task on Hoy; baby checklist; hospital bag per care path.
- **3.6 More daily tips** so the pool does not repeat after 63 days, and the tips go through the same approval list as everything else (owner decision 4).
- **3.7 Guides** towards about 40, starting with breastfeeding, baby sleep, postpartum (Anton's drafts in `C:\dev\guias`) and loss.

### Wave 4: growth

- **4.1 "Para conversar" on the public site** with WhatsApp sharing. Size M. Astra medium. L2 (new public route).
- **4.2 Due-date calculator ending on her week.** Size M. Needs owner decision 7.
- **4.3 "La historia del nacimiento."** Size M. Stored on the phone and synced like the diary; a share card for WhatsApp.
- **4.4 Offline search** over guides, FAQ and weeks, built at build time. Size M. Astra medium.
- **4.5 "Your data lives on this phone" notice and backup nudge** when the app is not installed or storage is not persistent; a stated retention period enforced in the maintenance job (owner decision 6). Size M. L3 area 11.
- **4.7 Clinic QR card and a plain share link** that opens a public week without granting family access; remove empty pages (directory, events, recommended) from the sitemap until they have content. Size M. L2.
- **4.6 Split the largest files** when they are next touched (`Onboarding.tsx` 646 lines, `lib/sync/client.ts` 782, `lib/push/client.ts` 736), never as a project of its own.

### Order and why
Wave 0 first, in this order: 0.1 (a day, visible to users), 0.12 and 0.14 (small, and they touch the two things she does every month), 0.3 and 0.4 (make recovery trustworthy before touching anything else that stores data), 0.2 and 0.5, then 0.13 when decision 10 is answered, 0.6 to 0.8, then 0.9 to 0.11. Wave 1 items 1.1 and 1.2 can run beside wave 0 in a second worktree because they touch only the service worker and its config. Astra's own order puts account isolation first; the manager puts the three small bugs first because they cost a day and users meet them now.

Within wave 1: 1.1 and 1.2 first (largest gain, lowest risk), then 1.5 to 1.7, then 1.3 alone with its own review, then 1.4, 1.9, 1.10. Wave 2 can start beside wave 1 in a second worktree because it touches other files, except 2.4 which waits for 1.4. Wave 3 starts the day the owner says yes. Wave 4 after the first real users.

---

## 5. What not to build

| Not this | Why |
|---|---|
| Ads or offers targeted by pregnancy week, insurance, a shop, loyalty points | Half of Baby Journey's low reviews, and against the data contract |
| A community forum or "follow other pregnancies" | 2 mentions in 567 reviews; costly to moderate |
| An AI chat | No reviewed content to ground it on yet; search first |
| Video, podcasts, white noise | Mobile data |
| Levels, missions, rating pop-ups | Their users complain; the quiet streak is enough |
| A rewrite to move all text into a message catalogue now | Only 13 files use it today; move text when a screen is touched |
| A second country | Not before a reviewer and real users here |
| Baby feeding, sleep and nappy logs | Neither app's users ask for it; content first |
| A big refactor of sync or auth | They are the best-tested parts; change them only for a named finding |

---

## 6. Decisions for the owner

1. **Clinical reviewer.** Still the largest lever (STATUS item 8). Recommended: yes, start the search now; ask whether they will be named in the app.
2. **A third counter for errors** (counts only: day, route group, error kind, version). It changes the data contract's list of counters. Recommended: yes.
3. **Start drafting hidden content** (STATUS item 10). Recommended: yes, weeks 4 to 13 first.
4. **Daily and weekly tips are live without review while other health text is held back.** Options: leave as is until the reviewer; hide the health-specific ones now; or keep them with a visible "todavía no revisado por la obstetra" line. Recommended: keep them, add the line, review them first when the reviewer starts.
5. **What the family sees after the birth.** Recommended: "nació" and the baby's age in weeks by default; the date and name only if she switches them on.
6. **Retention period for inactive accounts.** Recommended: 24 months, with one e-mail before deletion; lawyer to confirm.
7. **Her week before sign-in** (STATUS item 9). The week pages are already public, so this is now only: may the Welcome screen link to them? Recommended: yes (item 2.10). The account contract is not touched.
8. **Hold promotion and the Play submission until wave 0 is merged?** Recommended: yes. Wave 0 is about two to three weeks of worker time `[COMPLETAR: confirm after the first two items]`.
10. **Pause.** When she pauses, what does the family see: nothing changes on their screen until she says so, or a neutral "en pausa"? Recommended: nothing is sent and their screen shows a neutral line with no reason.
9. **Emergency details without an account.** After sign-out, should blood group, allergies and emergency contacts still show on the emergency page? Recommended: off by default, with a switch "mostrar mis datos de emergencia aunque cierre sesión"; editing always needs the account.

---

## 7. What could not be checked

- Astra's 21 findings that the manager did not recheck line by line (A05 to A08, A11, A14 to A20, A22 to A30); each brief asks for a failing test first, which is the real check.
- Astra read `main` plus this document's branch (`2d371f2`) and was told not to open `docs/research/`; it reported that it did not.
- Anything on a real phone: install size on the wire, airplane mode, push delivery, speed.
- Production: flag values, whether the push scheduler runs, real numbers in `/admin/metricas`, whether production builds list precache paths with forward slashes (the local Windows build has backslashes in some).
- A fresh build: the bundle numbers come from the 26 November build on disk.
- Medical, legal and price facts: none were judged.
- GitHub checks: all workflows are disabled until January.
- Contrast ratios and the onboarding step count come from the Sonnet audit and were not recomputed.
