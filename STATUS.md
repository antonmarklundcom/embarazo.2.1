# STATUS: app.embarazo.com.py (Mi Bebé)

Updated: 2026-12-18 (laptop session) by the manager session (Claude Fable 5.2; code by Astra 6.3, diff reviews by Opus 5.5, mapping by Sonnet 5.5)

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
Nothing. No server, worker or scheduled job is left running.

## Build after the 17 December review
Plan: [docs/research/REVIEW-AND-PLAN-2026-12-17.md](docs/research/REVIEW-AND-PLAN-2026-12-17.md). Code by Astra 6.3, one diff review each by Opus 5.5, managed and checked by Claude Fable 5.2. Every brief got one read-only Astra critique before it was built. Final briefs: `prompts/wave0/`.

Open check on everything below: nothing is tested with Paraguayan mothers or signed by a clinical reviewer.

- **Merged to `main`:** PRs 180 to 183 (17 December) and **PR 185, session check and AI pause fail closed** (18 December, merge `5a65559`, on Anton's yes). Whether the merges are live was not checked; nobody looked at the live site.
- **Wave 0, 14 pieces: 5 merged (0.1, 0.3, 0.5, 0.12, 0.14), 5 built and waiting for Anton (0.2, 0.4, 0.8, 0.10, 0.11), 1 built but blocked (0.13 pause), 3 not built (0.6, 0.7, 0.9).** Waves 1 to 4 not started.

### Waiting for Anton's yes (checked locally; GitHub Actions are disabled)
| PR | Piece | Head | Local result | Before a yes |
|---|---|---|---|---|
| 187 | Test-only: photo-backup and revoked-companion specs | `2cb8dc7` | Playwright 11/11 on those two specs against a build of `main` | none; merge it first |
| 190 | 0.11 MySQL gate in verify, four more pages offline | `5332435` | verify passed (vitest 2280, test:db 130, build), MySQL NOT RUN, Playwright 21 passed, 2 skipped | it documents a defect it does not fix (below) |
| 189 | 0.2 Emergency page after sign-out | `4992caf` | verify green (vitest 2293, test:db 134), Playwright 49/49 | read six new Spanish strings; one real-phone check |
| 188 | 0.10 Reminders and audit | `d83c0a5` | verify green (vitest 2328, test:db 130), Playwright 8/8 | **HOLD for production** until `test:mysql` has run on a throwaway database; deploy stop-then-start; rollback needs one SQL statement (in the PR) |
| 191 | 0.8 Account deletion completes | `7a44bbd` | verify green (vitest 2352, test:db 141), Playwright 33/33 | stacked on 188 (merge 188 first), same HOLD; read six new Spanish strings |
| 184 | 0.4 Journal recovery | `3a9f1e1` | verify green (vitest 2301, test:db 136); Playwright 68 of 69 as it stands (one test times out at 30 s), 69/69 with PR 187's test limit | **two-phone test first**; after PR 187 |

### Not ready
- **PR 186, pause (0.13), stays a draft.** Astra's review: fix first, 7 blockers. One cause: the pause lives on the phone and the server only infers it, so a second phone still gets notices and an offline pause can leave the family seeing her week. Recommendation: rebuild it on top of 0.7 (server-side authority), keeping its screens and copy. The review is a comment on the PR.
- **0.6 photos and 0.7 sharing and invitations:** briefs written and critiqued (`prompts/wave0/`), **not built**: each needs a migration, and nobody runs a migration without Anton's yes. 0.7 after 0.6 (same migration files).
- **0.9 sync leaves nothing behind:** brief draft only, not critiqued. Waits for PR 184 to merge (same file).

### Found on the way
- **Offline, tapping a tab in the bottom bar does not navigate** (opening the page directly works). Reproduced by the two new offline journeys in PR 190, which are marked `fixme` at that step. Cause only partly established; needs a browser trace. Next small piece.
- `e2e/revoked-companion.spec.ts:122` takes about 20 s alone and timed out at 30 s in two full runs with two workers. PR 187 gives it 90 s.
- `e2e/sync.spec.ts:345` failed once ("execution context destroyed") in a run of PR 191's branch and passed on the rerun with no change to the code it exercises. Not explained.
- Account deletion by support is the one admin action that still commits its change and its audit row separately (PR 188 explains why).

### Design task
- Six current screens, Astra's six mock-ups and its notes: `docs/research/design-2026-12-18/`. Comparison page (private artifact): https://claude.ai/artifact/RuD6UCtJNJPySqbEiVB55m
- Manager's picks: Hoy: the "Anotar control" row on today's hero. Week page: keep today's, take the three section rows. Herramientas: the mock-up. Contraction timer: the mock-up. Familia: no pick (the capture is the no-account state). Onboarding: the mock-up's order with two changes.
- Three claims in Astra's notes were struck. Claims were checked against the captures and the app's source, not a running app. Nothing is built.

### How the laptop session ran
- The heavy-job queue blocked work several times (a design round blocking all builds, a memory hold with no way to wait, the wrapper dying on a warning line, and once a job that never ran while an old log was read as new). A prompt to fix the queue was given to Anton on 18 December.
- Worktrees: `C:\dev\embarazo.2.1-wt\a` (0.10), `b` (0.11), `c` (PR 187), `d` (0.2), `e` (0.8), `f` (this file), `read-main` (reviews). The main checkout is on `fix/wave0-journal-recovery`. Their `node_modules` are junctions to the main checkout's. Briefs, review outputs and check logs: `C:\dev\.cache\embarazo.2.1\`.
- Astra sessions to resume for fixes: 0.4 `01a286d4-1d0b-78f1-a54b-2d4f1c1d7ea4`, 0.10 `01a2875e-a223-72b3-b725-3cdbe4505cc9`, 0.11 `01a2875e-f2a5-7ac0-8518-1572f7b876f7`, 0.2 `01a28761-7d12-7043-b412-2ef7b830adc5`, 0.8 `01a28782-5a7d-7640-b1ea-f43b6a690092`.

## Needs Anton
From the 18 December laptop session:
1. Yes or no per PR in the table above. Suggested order: 187, 190, 189, then 188 and 191 after `test:mysql` has run once, then 184 after the two-phone test.
2. A throwaway local MySQL database whose name ends in `_test`, so `npm run test:mysql` can run for PRs 188 and 191 (setup is in the README after PR 190).
3. PR 188: may the audit record for a deletion by support be written in two steps (accepted, then finished with counts)? Recommended: yes.
4. PR 191: do you want a migration so a deleted account's phone can never subscribe again, even by an explicit opt-in on that phone? Recommended: no.
5. PR 191: add the second cron line on Hostinger (text in `docs/NOTIFICATIONS-INSTALL-HOSTINGER.md` after the merge).
6. Pause (PR 186): rebuild on top of 0.7 instead of patching? Recommended: yes.
7. 0.6 and 0.7 each need one additive migration. May they be built now (the migration is written and reviewed, and run only on your later yes)? Recommended: yes.
8. Read the 12 new Spanish strings (PRs 189 and 191).
9. Two-phone test for PR 184: edit and delete the same note on two phones, PIN on and off.
10. One real-phone check for PR 189: sign out with the switch on, airplane mode, open the emergency page.
11. Design: your pick per screen on the comparison page.
12. Look at the live app after the merges of 17 and 18 December (nobody has).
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
- Nothing in the merged work.
- Offline tab navigation (see "Found on the way"). PR 186 (pause) has open blockers and is a draft.
- `npm run test:mysql` has never run on this laptop: there is no local test database.
- On this laptop: port 3000 is used by another app, so `npm run verify -- --e2e` tests the wrong server. e2e runs with the config copies in `C:/dev/.cache/embarazo.2.1/e2e/` (port 3210 for the main checkout, 3211 for worktrees). `lib/server/passwordReset.test.ts` can time out at 5 s when the laptop is busy and passes with a 30 s limit.
- The daily question's count is sent once; an answer given offline is kept on the phone but not counted (the existing view counter behaves the same).
- The repo has no `npm run done`, `ready` or `secrets:check` yet (apps-lane gap list); `npm run verify` exists.

## Numbers
- Typed prompts: 14
- Anton minutes:
- Tokens (Claude output / Codex total): not measured
- Fix rounds: PR 167: 1. 18 December: 0.10: 1, 0.11: 2, 0.2: 2, 0.8: 2, 0.4: 2 (limit 3)
- Day 30: impressions / leads

## Next step
Ideas, decisions and the full backlog from the 26 November session: [docs/PRODUCT-BACKLOG-2026-11-26.md](docs/PRODUCT-BACKLOG-2026-11-26.md).

1. Anton's answers above.
2. Buildable without him: the offline tab navigation fix; a critique of the 0.9 brief; a `ready` command; baby-mode wording that still talks about the pregnancy ("Diario de tu panza").
3. On his yes: 0.6, then 0.7, then the pause on top of 0.7; 0.9 after PR 184 merges.
4. When the first approvals land in `lib/seed/approvals.json`, the food lookup and weekly notes switch on without new code.