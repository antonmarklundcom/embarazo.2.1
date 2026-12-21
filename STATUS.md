# STATUS: app.embarazo.com.py (Mi Bebé)

Updated: 2026-12-21 14:10 UTC (laptop session; 20 December from the cloud) by the manager session (Claude Fable 5.2; code by Opus 5.5 worker sessions on 19 and 20 December, by Astra 6.3 on 17 and 18 December)

## State
waiting for Anton
## Done
All merged to `main` and deployed on 26 November 2026 unless a line says otherwise. Every PR: DB none.
- **Dead ends removed** (PR 167): empty tool tiles hidden until their content is published, no "Pronto" tile, links to the empty directory, food list and price list hidden the same way, onboarding label counts every screen, "Ahora no" visible on the last step, baby mode no longer shows a pregnancy week or the kick and contraction tiles.
- **Country rule** (PR 168): [docs/CONTENT-COUNTRY-RULE.md](docs/CONTENT-COUNTRY-RULE.md); new content goes in `lib/seed/shared/` or `lib/seed/py/`, new Paraguay facts in `lib/country/py.ts`, new screen text in `lib/i18n/es-PY/`; `validate:content` refuses a new JSON file directly under `lib/seed/`.
- **Family line and partner wording** (PR 170): 42 weekly lines for la abuela, la tía, la madrina under "Para la familia"; "tu pareja o quien te acompaña" on five prompts.
- **Shorter Hoy** (PR 171): week hero, "Hoy" (next control, tip, mood), stories, then five rows that open on tap. 2,151 px at 360x740, was 4,601. The weekly push opens the "Tu semana" row and the mimo push opens "Acompañada".
- **Para conversar and checklist by trimester** (PR 172): 36 question cards at `/herramientas/conversar`; the Checklist tab gets "Por trimestre", built from the existing week tips.
- **Play listing** (PR 173): listing text checked against the app, eight phone screenshots in `android/store-listing/screenshots/`, install-sheet screenshots regenerated. Nothing submitted.
- **Pregunta del día and mood follow-up** (PR 174, `main` `6647f95`): one question a day with "Así respondieron otras mamás" once 30 answers exist for her trimester; 45 questions in `lib/seed/py/dailyQuestions.json`; answers counted through the existing anonymous counter. **Switched off**: flag `pregunta_del_dia`. After a good or ordinary mood the mood row offers one link (photo diary or diary).
- 2026-11-25: Baby Journey benchmark and build plan: [docs/BABYJOURNEY-BENCHMARK-2026-11-25.md](docs/BABYJOURNEY-BENCHMARK-2026-11-25.md) (PR 165). Checkout unparked from E: to `C:\dev\embarazo.2.1`.
- Earlier work: `docs/NIGHT-RUN-2026-11-04.md` and the owner manual at `C:/operation manuals/embarazo.2.1/README.md`.


## Running now
- **Migration rounds are ON HOLD (manager, 21 December 14:00 UTC).** Astra 6.3 reviewed PRs 198, 200, 210 read-only (heads `619afd2`, `5fcae1d`, `6227ab8`; Codex session `01a298d9-a342-7e20-bd8b-65a2fdf21355`): 6 high and 7 medium findings. Read by the manager: the enable without a generation in `lib/server/photos.ts` and the non-restartable migration 0019 are real as written; the others are not yet confirmed. Migration 0018 and 0020 are judged safe as files, 0019 only with a recovery runbook and a duplicate-code pre-check.
- Worker B (cloud, Opus 5.5), since 14:05 UTC: fix round 1 of 3 on PRs 198, 200, 210: confirm each finding with a failing test, fix, bring up the stack with merge commits, write `docs/MIGRATION-0019-RUNBOOK.md`. Stops when each PR has its report comment. The heads will change, so the manager reruns verify and the real-MySQL tests before the rounds start again.
- Local Opus 5.5 session "Mi Bebé: migration rounds 1 to 3" on the laptop: told to hold; may only do read-only preparation with Anton (connection, version, applied migrations, backup export). Nothing has been written to production.
- Worker D finished: PR 232 (`b75e5c1`), `playwright.config.ts` only. Cause of the random failures measured: all test workers share 127.0.0.1 and cross the limit of 300 `/api/v1/auth-status` reads a minute; the gate shows a 429 as "No pudimos comprobar tu cuenta". Not the 10 s timeout; `e2e/today-action.spec.ts:48` fails for the same reason. Worker's run: 387/387. Not rerun by the manager yet; merge after the rounds (every merge makes Hostinger deploy). Its note: a clinic or household behind one address shares that limit on the live app.

## Build after the 17 December review
Plan: [docs/research/REVIEW-AND-PLAN-2026-12-17.md](docs/research/REVIEW-AND-PLAN-2026-12-17.md). 17 and 18 December: code by Astra 6.3 on the laptop, diff reviews by Opus 5.5. 19 December: code by Opus 5.5 in seven cloud worker sessions, managed and rechecked by Claude Fable 5.2 in a cloud session. Briefs: `prompts/wave0/`.

Open checks on everything below: nothing is tested on a real phone, on the live site, with Paraguayan mothers, or signed by a clinical reviewer. The Astra review the plan asks for has not run on the 19 December work (no Codex in the cloud container). GitHub Actions are disabled; every merge of 19 December was preceded by `npm run verify` in the manager's container, from PR 220 on with the whole Playwright suite.

**26 of 50 plan pieces are merged (52%); 11 more are built and waiting (74% built).**

| Wave | Merged | Built, waiting | Not built |
|---|---|---|---|
| 0 (14) | 0.1, 0.3, 0.5, 0.8, 0.10, 0.11, 0.12, 0.14 | 0.2 (PR 189), 0.4 (PR 184), 0.9 (PR 194), 0.6 (PR 198), 0.7 (PR 200), 0.13 (PR 210) | none |
| 1 (10) | 1.1, 1.2, 1.3, 1.4, 1.5, 1.10 | 1.6 (PR 195), 1.7 (inside PR 194), 1.8 (PR 226) | 1.9: a 1.7% cut merged in PR 217; the real cut needs zod out of `lib/sync/protocol.ts`, after PRs 194 and 200 |
| 2 (12) | 2.3, 2.5, 2.6, 2.7, 2.8, 2.11 | 2.1 (draft PR 222) | 2.2, 2.4, 2.9, 2.12 (build on PR 200), 2.10 (builds on PR 189) |
| 3 (7) | 3.5 (ticks only; skip and remind-later need new stored fields) | none | 3.1 three sample weeks are draft PR 216; 3.2 to 3.7 need the reviewer |
| 4 (7) | 4.1, 4.2, 4.3, 4.4, 4.7 | 4.5 (PR 227, retention ships switched off) | 4.6 (only when files are next touched) |

Merged on 19 December: PRs 187, 190, 192, 188, 191, 193, 196, 197, 199, 201 to 209, 211, 212, 213, 215, 217, 218 to 221, 223. On 20 December: 224 (this file), 225 (test fix).

### Waiting for Anton
| PR | Piece | Manager's check | Before a yes |
|---|---|---|---|
| 198, 200, 210 | 0.6 photos, 0.7 sharing, 0.13 pause (stacked, in that order) | `6227ab8` merged with `main` `343c423`: verify with a throwaway MySQL 8.4, test:mysql 71/71 with 0018, 0019, 0020 applied there, Playwright 393/393, backfill rehearsal for 0019 passed | Migrations 0018, 0019, 0020 on production, one per PR, each before its code. Not checked on MariaDB or real data. Rollback notes in each PR. |
| 226, 227 | 1.8 error counter, 4.5 data notice and retention (stacked on 210) | `2dc4630` merged with `main` `b63e9a1`: verify with a throwaway MySQL 8.4, test:mysql 80/80 with 0018 to 0022 applied, Playwright 396/398 (two calculator tests timed out under load, 33/33 alone). Retention code read in full. | Migrations 0021 and 0022 after 210. Retention is behind the flag `inactive_account_retention`, default off; a lawyer confirms 24 months before it is switched on. |
| 184 | 0.4 journal recovery | Brought up to date with `main` by worker C, with tests for a birth story on two phones and two fixes to its recovery sweep (a write lock on every page start; a state row recreated after a wipe). Rerun inside PR 195: see next row. | Two-phone test: it can go ahead |
| 194, 195 | 0.9 sync, 1.6 sync limits (stacked on 184) | `b59eac6` (contains 184 `5eff77e` and 194 `6709a1f`) merged with `main` `b073313`: verify green, test:db 178/178, Playwright 388/388 | Merge after 184, in the order 184, 194, 195 |
| 189 | 0.2 emergency page after sign-out | 18 December results | Six strings, one real-phone check |
| 222 (draft) | 2.1 onboarding in three screens | `392a27e` merged with `main` `a2cdf31`: verify green, Playwright 392/393 (the one failure was a test on `main`, fixed in PR 225). Hoy shows at most one optional card. | Anton looks at the screens on the status page |
| 216 (draft) | 3.1 sample weeks 8, 20, 34, hidden | Not rerun | Three claims without a confirmed source; clinical reviewer |

### Found on the way, 19 December
- PR 206 (1.3) broke the no-account preview: a tool tile sent a fresh visitor back to Hoy. The manager had not run those two specs. Fixed in PR 220; production builds refuse that preview mode.
- Serwist reloaded the page on every `online` event; it cancelled offline tab taps and could drop typing. Off since PR 193.
- `scripts/perf.mjs` measures a redirect to `/cuenta`, so its scores are not usable. A first claim of a large gain in PR 217 was withdrawn by its worker. Fix is part of PR 217.
- One unit test failed once for two workers and did not recur; not explained. `e2e/new-tools.spec.ts:26` raced a write; fixed in PR 223.
- `e2e/today-action.spec.ts:48` (photo of the week) fails about 3 of 40 runs on `main`; not explained yet.
- About 2 of 396 browser tests fail at random under full load: the entry gate gives up on `/api/v1/auth-status` after 10 s on the loaded test server and a test waits on "No pudimos comprobar tu cuenta" or the welcome button. Each passes alone. Not fixed yet; next piece for a worker.
- The real-MySQL tests caught a fixture date MySQL refuses in PR 227 (fixed). Workers cannot run `test:mysql`, so only the manager's run finds this kind.
- First-load script for `/` is about 289,000 bytes after PR 217; before it about 294,000 bytes gzipped against a budget of 300,000 (`build-budgets` gate in `npm run verify`).

### Design
- Status page with screenshots of the built screens, the onboarding draft and Astra's six mock-ups (private artifact): https://claude.ai/artifact/Fi2CbWxkf4gs5akJyEzdMG
- Mock-ups and notes: `docs/research/design-2026-12-18/`. Built from them so far: Ajustes groups, the contraction timer's accessible name, and the onboarding order (draft).

### How the cloud session ran
- Workers are separate cloud sessions that open PRs and never merge. The manager trial-merges each with `main`, runs `npm run verify`, reads the risky diffs and merges.
- A throwaway MySQL 8.4 in Docker inside the manager's container runs `test:mysql`; it is gone when the container is.
- Two stacks went stale when `main` moved (198/200/210 and 206); both were brought up to date with merge commits.

### Worker sessions (cloud, Opus 5.5)
They keep their context. A new manager session reaches them with `send_message` by id and reads them with `get_session` and `list_events`; their work is in the pull requests named here. Reuse a worker for fixes in its own lane.

| Worker | Session id | Lane and pull requests | State on 20 December 03:20 UTC |
|---|---|---|---|
| A | `session_01NCLextxFTXmicjX8828ChT` | Service worker: PRs 193, 197, 199, 203, 207, 211, 217 | Finished, all merged |
| B | `session_01NCLexwPiTNxqDRdUJuDHcB` | Photos, sharing, pause: PRs 198, 200, 210 | Fix round 1 after the Astra review, since 21 December 14:05 UTC |
| C | `session_01NCLextsXgyCvywdBWGv7zS` | Sync: PRs 196 (merged), 184, 194, 195 | Finished; 184, 194, 195 rerun by the manager, wait for the two-phone test |
| D | `session_01NCLextTDhub3CXVLPUxzwy` | Account gate 206, search 212, calculator 215, birth story 221; from 21 December the test flakes under load (`fix/e2e-load-flakes`) | Finished 21 December 13:30 UTC: PR 232 |
| E | `session_01NCLextYwFbuCPiMQS7WVX9` | Wave 2: PRs 201, 202, 204, 205, 208, 209; onboarding draft 222 | Finished; 222 waits for Anton's look |
| F | `session_01NCLexvwd4uDrd5x61HERa3` | Wave 3: checklist 213; sample weeks draft 216 | Finished; 216 waits for the reviewer |
| G | `session_01NCLextaHcKL5VDrKK31rJf` | Public pages: PRs 218, 219 | Finished, all merged |
| H | `session_01NCLextk2kcd1EwntfVLmzu` | Error counter 226, data notice and retention 227 | Finished, built; waits for migrations |

The manager session of 19 and 20 December was `session_01NCLexxLDPYEyL2gz8sg8V5`. Its rerun results are comments on the pull requests.

## Needs Anton
From the 19 and 20 December cloud session:
1. Migrations 0018, 0019, 0020 on production with PRs 198, 200, 210: three rounds (migrate, check, merge, check live), run by a local Opus session with Anton. The full prompt was given on 20 December. Expected heads: 198 `619afd2`, 200 `5fcae1d`, 210 `6227ab8`. Afterwards tell the manager which rounds are done. Then 0021 and 0022 with PRs 226 and 227.
2. Two-phone test for PR 184: edit and delete the same note on two phones, PIN on and off. It is rerun and ready (20 December 04:40 UTC). It also unblocks PRs 194 and 195.
3. One real-phone check for PR 189: sign out with the switch on, airplane mode, open the emergency page. Read its six strings.
4. Look at the live app and at one real phone: nobody has since 17 December. Install size, offline, the update notice and the account recheck all changed.
5. The onboarding draft (PR 222): look at the four screenshots on the status page and say yes, no, or what to change.
6. On Hostinger: deploy as stop-then-start (PR 188), add the second cron line (text in `docs/NOTIFICATIONS-INSTALL-HOSTINGER.md`), and confirm the panel runs `npm run build`, not `next build` (PR 211 adds a `postbuild` step).
7. A lawyer confirms the 24-month retention period before the flag `inactive_account_retention` is switched on. Decided on 20 December: error counter yes; retention 24 months with one e-mail 30 days before.
8. Smaller decisions: skip and "remind me later" on the checklist need two new stored fields (PR 213); should the account block lead Ajustes again (PR 209).
9. Read the new Spanish strings, listed in each PR: 191, 194, 198, 200, 202, 205, 208, 209, 210, 212, 213, 215, 218, 219, 221, 222, 226, 227 (227 includes the warning e-mail).
10. Astra review of the risky pieces, from the laptop: PR 206 (account gate, on `main` at `77f5889`), PRs 198, 200, 210 and 227.
11. Clinical reviewer (unchanged): unlocks wave 3, the three sample weeks in draft PR 216, and the pause's support line.
12. Design: your pick per screen on the comparison page.
13. Thirteen old scheduled tasks from November (eas.com.py check-ins, astro-sk usage check, T-PRO check) still fire daily and fail with access denied. Say if they should be deleted.
For a soft launch on the web:
1. One real-phone test: sign in on a cheap Android, open Hoy, a week and pataditas, switch to airplane mode, open them again. Also: Ajustes → Avisos → test notification with the app closed. The Play short description says "Funciona sin internet"; it must be true before the listing is pasted.
2. A monitored e-mail for support and deletion requests (`NEXT_PUBLIC_SUPPORT_EMAIL` on Hostinger); check sign-up and reset mail lands in the inbox.
3. Confirm Hostinger backs up the database; keep one export elsewhere.
4. Read `/admin/metricas` and note the funnel baseline, the `guarani` and `recomendados` flag states, and whether the push cron runs.
5. Read the 45 daily questions (`lib/seed/py/dailyQuestions.json`) and switch on `pregunta_del_dia` in `/admin/flags` if you like them. Results appear after 30 answers per trimester; say if you want another number.

For Google Play (full list: `docs/PLAY-STORE-SUBMISSION.md`, "Still needed from the owner"):
6. D-U-N-S number and the Play organisation account (1 to 4 weeks; start first).
7. Signing key and fingerprints; IARC rating; health apps declaration; lawyer review of privacy and terms; feature graphic and icon; app name (middle dot in the app, dash suggested in the launch checklist).

To make the app worth promoting:
8. Clinical reviewer: a Paraguayan obstetra, registration number, and whether they will be the public face `[COMPLETAR]`. Unlocks the food lookup, 42 weekly notes, symptom insights and prices that are already built.
9. Decide: may a visitor see her week before signing in? (Changes the account-first contract in `lib/auth`; nothing is built until you say yes.)
10. Go-ahead to draft weekly content in three voices, more guides and the baby's first year, hidden until the reviewer signs.
11. "Quien te acompaña" only for single mothers needs a new onboarding question and a new profile field (stored user data). Yes or no.

Smaller:
12. Baby Journey screenshots (onboarding and main tabs), before any larger restyle.
13. WhatsApp Business Platform cost for a weekly-message pilot `[COMPLETAR]`.
14. "Así podría ser" (AI baby image) is switched off in production, so its tile is hidden. If you switch it on, redeploy so the tile appears.
15. Should the build step in `C:\Claude 1\site-factory\models.yaml` change to Opus 5.5 at medium effort?
16. In the hero, a "Detalles de la semana" button shows where the per-person card was. Say if you want it gone.

## Still red
- Nothing on `main`: `npm run verify -- --e2e all` passed on the content of `f25be21` (`343c423` plus PRs 221 and 223), Playwright 387/387.
- PR 186 (old pause) is replaced by PR 210 and can be closed.
- About 2 of 396 browser tests fail at random under full load (see "Found on the way, 19 December").
- `npm run test:mysql` has run only in the manager's cloud container (MySQL 8.4), never against MariaDB.
- On the laptop: port 3000 is used by another app, so `npm run verify -- --e2e` tests the wrong server there; e2e runs with the config copies in `C:/dev/.cache/embarazo.2.1/e2e/`.
- The daily question's count is sent once; an answer given offline is kept on the phone but not counted.

## Numbers
- Typed prompts: 14 to 18 December; 6 on 19 December
- Anton minutes:
- Tokens (Claude output / Codex total): not measured
- Fix rounds: PR 167: 1. 18 December: 0.10: 1, 0.11: 2, 0.2: 2, 0.8: 2, 0.4: 2 (limit 3). 19 December: stacks brought up to date 198/200/210: 1, 206: 1, 194/195: 1; PR 217: 1 open; PR 222: 1 open
- Day 30: impressions / leads

## Next step
Ideas, decisions and the full backlog from the 26 November session: [docs/PRODUCT-BACKLOG-2026-11-26.md](docs/PRODUCT-BACKLOG-2026-11-26.md).

1. Anton's answers above.
2. Buildable without him: the test server's load sensitivity (see "Found on the way").
3. After the migration rounds: PRs 226 and 227 with 0021 and 0022. Once PR 200 is on `main`: 2.2, 2.4, 2.9, 2.12 and the rest of 1.9. Once PR 189 is on `main`: 2.10. Once PR 222 is on `main`: move the data notice from Ajustes to Hoy through `lib/home/optionalCard.ts`.
4. When the first approvals land in `lib/seed/approvals.json`, the food lookup and weekly notes switch on without new code.