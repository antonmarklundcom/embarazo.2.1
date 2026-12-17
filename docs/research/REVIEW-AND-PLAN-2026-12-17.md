# Mi Bebé: review and build plan, 17 December 2026

Read-only review of `main` at `05eff09`. No code was changed. Written by the manager session (Claude Fable 5.2).

**Status of this document: draft. The outside review by Astra 6.3 has not run yet.** The laptop's memory guard refused the Astra launch four times on 17 December (about 4.3 GB free, 6.9 GB needed). Sections marked *Astra pending* are filled in when it has run. Until then every finding here comes from the Claude family, which wrote most of this code and shares its blind spots.

Who found what:
- **Fable**: Claude Fable 5.2, the manager session (sync, request guards, rate limits, push, checks, Baby Journey comparison).
- **Sonnet**: two Claude Sonnet 5.5 read-only audits (product journeys and content; performance, offline, accessibility, code health).
- **Astra**: OpenAI Astra 6.3 through the Council skill. Pending.

Labels: **checked** = the manager read the code path or reran the count; **Sonnet, not rechecked** = the audit says it read the code, the manager did not repeat it; **guess** = inferred.

Security: L3 for the plan as a whole (auth gate, service-worker caching, sync, push, sharing snapshot, one migration) | each item below carries its own level | local evidence only. Nothing live was tested or probed.

Earlier work this builds on and does not repeat: [BABYJOURNEY-BENCHMARK-2026-11-25.md](../BABYJOURNEY-BENCHMARK-2026-11-25.md), [PRODUCT-BACKLOG-2026-11-26.md](../PRODUCT-BACKLOG-2026-11-26.md), [`STATUS.md`](../../STATUS.md), [`KNOWN-ISSUES.md`](../../KNOWN-ISSUES.md).

---

## 1. Summary

Mi Bebé is a free pregnancy app for Paraguay: a web app that installs from a link, keeps her data on the phone first, syncs to a server copy, and shares a limited view with a partner or family. The code is careful where it matters most: sync, account separation, the privacy contract and partner permissions have been hardened over several rounds and this review found no data-loss or security defect in them. The weak sides are elsewhere: the first install is heavy, the app waits on the network more than an offline-first app should, the path to the first useful screen is long, content is thin and unreviewed, and after the birth there is little to come back for.

### The 10 most important findings

| # | Finding | Why it matters | Found by | Label |
|---|---|---|---|---|
| 1 | **The first install downloads about 16 MB.** The service worker precaches every file in `public/` (676 files, 15,787,600 bytes): 107 social-preview images (`*-og.jpg`) that the app never shows, and every picture twice (AVIF and WebP). `next.config.ts:9-15` sets no exclusion. | Prepaid mobile data. It also breaks the "low data" claim (the 535 KB lab number measured the page, not the install), and one failed file fails the whole offline install. | Sonnet | checked (byte count rerun; 107 `og.jpg` entries are in the built `public/sw.js`) |
| 2 | **Every screen change waits for the network.** `components/AccountEntryGate.tsx` asks `/api/v1/auth-status` on each route change, on every return to the app and on reconnect, and hides the page while it waits (`hidden` and `inert`, up to 10 s). | Coming back from WhatsApp blanks the screen for one round trip on bad data. This is the opposite of offline-first and is the likely cause of the two-speed home screen in `KNOWN-ISSUES.md`. | Sonnet | checked (hide-while-rechecking and the 10 s timeout read in the file); the link to the slow home is a guess |
| 3 | **Nobody would know if the app breaks for users.** There is no error reporting of any kind in `app/`, `lib/` or `components/`, the push scheduler has no "last ran" signal, and all CI is switched off until January. | "Bugs, resets and lost data" is a top complaint about Baby Journey. Today a broken release is found by a user, not by us. | Fable | checked (search found no reporting code) |
| 4 | **Ten screens before she sees her week**, with a required department question that promises "sanatorios y recursos cerca tuyo" while the directory is empty. | The biggest drop-off risk in the product. | Sonnet | Sonnet, not rechecked |
| 5 | **Content is thin and none of it is reviewed.** About 50 words unique to each week; 8 guides; `approvals.json` is empty; 103 daily tips and 42 week tips are live with no reviewer while the food list is held back for the same reason. | Their users' top praise is "information I can rely on". Also an inconsistency: some health text is gated and some is not. | Sonnet | counts checked in part; the gating gap is Sonnet, not rechecked |
| 6 | **After the birth the app goes quiet.** Baby mode is four fixed cards, no vaccine ages, no milestones, nothing for her own recovery. The partner and family are never told the baby was born: the shared snapshot has no birth field. | "Still useful after the birth" is a top-four praise for Baby Journey and doubles how long a user stays. | Sonnet | missing birth field checked (no match in `CompanionHome.tsx` or `lib/sharing/`); what the companion sees is a guess |
| 7 | **Reminders stop for anyone who stops opening the app.** The weekly notification is a 12-week queue refilled only on open; the "¿cómo vas?" nudge is written but off (`lib/push/lapse.ts:31`) because it needs one database change. | The users who most need a nudge get none. | Sonnet | checked (flag and its reason read) |
| 8 | **Sync is throttled per IP address before it knows who the user is** (`app/api/v1/sync/route.ts:45`, 30 requests a minute). Mobile carriers put many phones behind one address. | With real user numbers, sync would fail silently for groups of users at busy hours. | Fable | checked in code; the carrier effect is a guess |
| 9 | **A record the server refuses stays unsent forever and she is not told.** A phone whose clock is far ahead has every record rejected (`lib/server/sync.ts:95`); the client skips rejected records and resends them on every sync (`lib/sync/client.ts:234`). | Her data looks saved but is not backed up or shared. | Fable | checked in code; whether any screen shows it was not checked |
| 10 | **A new release replaces the running app at once** (`app/sw.ts:171`, `skipWaiting`), and refetches all 68 pages. | A form open during an update can fail; every release costs her data again. | Sonnet | `skipWaiting: true` checked; the failure is a guess |

### What was checked and found solid
Sync protocol (server clock for paging, last-write-wins applied in SQL, in-batch de-duplication, bounded pull walk, account-mismatch refusal), cross-site request refusal on mutations, admin as 404 for non-admins, push with no content on the server, the private-route rules in the service worker, fonts (69 KB), week and guide pages as server components, onboarding surviving a refresh, the deletion flow, clean voseo with no English leftovers.

---

## 2. Disagreements

### Fable and Sonnet
| Topic | Sonnet | Fable | Decision |
|---|---|---|---|
| "Cerca tuyo" tab opens an empty page | Top finding | Wrong: `app/(app)/layout.tsx:14` hides the tab while there is no content (PR 167) | Dropped. The required department question stays as a finding. |
| Remove `@tanstack/react-query` | Yes, saves about 13 KB | Low value until the 16 MB install is fixed | Kept, last in wave 1 |
| Daily tips behind the reviewer gate | Gate them now | That empties Hoy's daily tip | Owner decision 4 below |

### Fable and Astra
*Astra pending.*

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

**1.7 Tell her when something did not sync.** Size M. Builder Astra medium.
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

### Wave 3: content, hidden until the reviewer signs (needs owner decisions 1 and 3)

All drafted from official sources with the source on every claim, stored under the country rule, and invisible until an approval exists. Builder: Opus 5.5 for drafting; Astra reviews structure and tests, not medicine.

- **3.1 Weekly pages in three voices**, 250 to 400 words, weeks 4 to 13 first so tone can be judged.
- **3.2 Baby by month, 0 to 12**, each with baby, her recovery, and who accompanies her; one warm line per stage that is not medical can go live at once.
- **3.3 PAI vaccine calendar** as a dated copy of the official table with its link and a reminder before each age `[COMPLETAR: ages from the official source, after the reviewer signs]`.
- **3.4 "Mi plan de parto"** with prompts per care path.
- **3.5 Checklists**: baby checklist; hospital bag per care path.
- **3.6 More daily tips** so the pool does not repeat after 63 days, and the tips go through the same approval list as everything else (owner decision 4).
- **3.7 Guides** towards about 40, starting with breastfeeding, baby sleep, postpartum (Anton's drafts in `C:\dev\guias`) and loss.

### Wave 4: growth

- **4.1 "Para conversar" on the public site** with WhatsApp sharing. Size M. Astra medium. L2 (new public route).
- **4.2 Due-date calculator ending on her week.** Size M. Needs owner decision 7.
- **4.3 "La historia del nacimiento."** Size M. Stored on the phone and synced like the diary; a share card for WhatsApp.
- **4.4 Offline search** over guides, FAQ and weeks, built at build time. Size M. Astra medium.
- **4.5 "Your data lives on this phone" notice and backup nudge** when the app is not installed or storage is not persistent; a stated retention period enforced in the maintenance job (owner decision 6). Size M. L3 area 11.
- **4.6 Split the largest files** when they are next touched (`Onboarding.tsx` 646 lines, `lib/sync/client.ts` 782, `lib/push/client.ts` 736), never as a project of its own.

### Order and why
1.1 and 1.2 first (largest gain, lowest risk), then 1.5 to 1.7, then 1.3 alone with its own review, then 1.4, 1.9, 1.10. Wave 2 can start beside wave 1 in a second worktree because it touches other files, except 2.4 which waits for 1.4. Wave 3 starts the day the owner says yes. Wave 4 after the first real users.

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
7. **Her week before sign-in** (STATUS item 9). Recommended: yes, as a calculator on the public site first, which does not touch the account contract.
8. **Where Astra runs.** The laptop refused it for memory. Recommended: free memory and run it here; the cloud has no Codex login today.

---

## 7. What could not be checked

- Astra's outside review (memory hold).
- Anything on a real phone: install size on the wire, airplane mode, push delivery, speed.
- Production: flag values, whether the push scheduler runs, real numbers in `/admin/metricas`, whether production builds list precache paths with forward slashes (the local Windows build has backslashes in some).
- A fresh build: the bundle numbers come from the 26 November build on disk.
- Medical, legal and price facts: none were judged.
- GitHub checks: all workflows are disabled until January.
- Contrast ratios and the onboarding step count come from the Sonnet audit and were not recomputed.
