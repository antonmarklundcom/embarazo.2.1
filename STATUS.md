# STATUS: app.embarazo.com.py (Mi Bebé)

Updated: 2026-12-18 (cloud session, no laptop and no Codex) by the manager session (Claude Fable 5.2; code and one review by Opus 5.5; mapping by Sonnet 5.5)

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
Nothing.

## Build after the 17 December review
Plan: [docs/research/REVIEW-AND-PLAN-2026-12-17.md](docs/research/REVIEW-AND-PLAN-2026-12-17.md). Code by Astra 6.3, diff reviews by Opus 5.5, managed and checked by Claude Fable 5.2.
- **Merged to `main` on 17 December (PRs 180 to 183), deploy not checked on the live site:** three everyday bugs (favourite names, mood hiding a diary note, notes locked after PIN); control reminders that fire; the control report shows only what she chose; backup and restore refuse a damaged file, ask first, and carry kept note versions (backup format 4).
- **Open, not merged:** journal recovery (PR for branch `fix/wave0-journal-recovery`). Checked locally together with everything above. Merge only after a two-phone test.
- **Wave 0 still to build (7 of 14; 0.5 is in draft PR 185 and 0.13 in draft PR 186):** emergency page after sign-out, session check fails closed, photos off means off, sharing permissions and invitation codes, account deletion completes, sync leaves nothing behind, reminders and audit, pause, missing checks.
- Waves 1 to 4 not started. Astra advises no promotion and no Play submission until wave 0 is merged.

## Cloud session, 18 December 2026
Run from a cloud container. It could not reach the laptop, `~/.claude/CLAUDE.md`, the briefs folder, Codex (Astra) or `heavy-run.ps1`, so nothing was dispatched to Astra and no Astra review happened.
- **PR 185, draft: session check and AI pause fail closed (item 0.5).** Code by Opus 5.5, read and rerun by the manager on `a12f398`: verify green (vitest 2259, test:db 130, build), Playwright 45/45 on ten related specs. **Astra review of the diff still owed.** Not checked: a real database outage, `test:mysql`, a phone.
- **PR 184 (journal recovery): read-only review by Opus 5.5** (not the Astra review that was asked for). No blocker. Five to fix before merging, none fixed (the fixes belong to Astra session `01a286d4`):
  1. A remote deletion that meets an unsent edit keeps her text under the deletion marker as well as in the banner; after "Quedarme con la otra versión" a support restore can bring the discarded text back on this phone only (`lib/sync/merge.ts` `applyPayload`). [Opus; manager read `applyPayload`, not the whole path]
  2. "Recuperar la mía" can recreate a note that was deleted after the banner appeared (`restoreConflict` in `lib/sync/client.ts` does not look at the current row's deletion). [Opus; confirmed by the manager]
  3. A phone whose clock was once ahead stores a future clean-up stamp and the daily clean-up stops until that date (`lib/sync/pruning.ts`). [Opus; confirmed by the manager]
  4. The 30 days are counted from the deleting phone's time against this phone's clock; a clock ahead clears a copy early. [Opus, impact plausible]
  5. Removing the PIN restamps every locked note and pushes before pulling, so a note deleted on another phone can come back (older behaviour, but it breaks "deleting stays deleting"). [Opus, not rechecked]
- **Brief drafts for 0.8, 0.9, 0.10, 0.11** in `prompts/wave0/` on branch `claude/loving-carson-m98dvt`. File map by Sonnet 5.5, all four claims confirmed in the code by that mapping. Not critiqued by Astra, not dispatched.
- **Design task, manager's half:** six current screens at 360x740 and the hand-off brief for Astra in `docs/research/design-2026-12-18/` (same branch). Contrast figures recomputed by the manager: terracotta on rosa 3.65, on arena 3.87, sage on cream 3.69 (all fail); `terracotta-deep` passes on both tints. `docs/ARCHITECTURE.md` section 7 lists older colour values than `app/globals.css`. Mock-ups, comparison page and picks: not started (Astra's part first).
- **Decisions from Anton, 18 December:** emergency details after sign-out off by default with a switch (yes); during a pause the family sees a neutral line (yes); counts-only error counter (yes); daily tips keep running with a "todavía no revisado" line (yes); start the clinical reviewer search (yes); start drafting hidden content for weeks 4 to 13 (yes); a second Hostinger cron line for maintenance (yes); send the five PR 184 findings to Astra before the two-phone test (yes); merge PR 185 after a clean Astra review (yes). **Astra work waits for a laptop session.** Pause (0.13) is built: PR 186. Brief for 0.2 added in `prompts/wave0/`.
- **PR 186, draft: "Pausar el seguimiento" (item 0.13).** Code by Opus 5.5 in three turns. The manager found that a second, not yet synced phone would lift the pause (fixed in turn two); the pause, resume, pause again gap across two phones was closed in turn three (a resume names the pause it saw). Checked on `3a6799a`: verify green (vitest 2267, test:db 137, build), Playwright 91/91 on 16 specs. **Astra review still owed.** Left: stamps come from the phones' clocks, so a clock far ahead could still lift a later pause. Rollback while someone is paused needs one clean-up statement, written in the PR. Not checked: real phones, push delivery, `test:mysql`.
- **PR 187: `photo-backup` e2e, three tests red on `main` since PR 181** (a test locator matched two status lines). Test-only fix by the manager, 9/9 against a build of `main`. Safe to merge on Anton's yes.
- **Local session prompt** was given to Anton on 18 December: Astra reviews of PRs 185 and 186, the five PR 184 fixes, then the briefs in `prompts/wave0/`.
- Open check carried on everything: nothing has been tested with Paraguayan mothers or signed by a clinical reviewer.

## Needs Anton
From the 17 December build (questions in section 6 of the plan):
- Look at the live app after the 17 December deploy: favourite a name twice, save a control without a time, open "Preparar mi control", make a backup and restore it.
- Emergency details after sign-out: off by default with a switch? During a pause, the family sees a neutral line? A counts-only error counter? (Recommended: yes to all three.)
- A two-phone test of journal recovery before its PR is merged.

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
- On this laptop: port 3000 is used by another app, so `npm run verify -- --e2e` tests the wrong server. e2e runs with the config copies in `C:/dev/.cache/embarazo.2.1/e2e/` (ports 3210 and 3211). `lib/server/passwordReset.test.ts` can time out at 5 s when the laptop is busy and passes with a 30 s limit.
- The daily question's count is sent once; an answer given offline is kept on the phone but not counted (the existing view counter behaves the same).
- The repo has no `npm run done`, `ready` or `secrets:check` yet (apps-lane gap list); `npm run verify` exists.

## Numbers
- Typed prompts: 12
- Anton minutes:
- Tokens (Claude output / Codex total): Codex not used
- Fix rounds: 1 (PR 167)
- Day 30: impressions / leads

## Next step
Ideas, decisions and the full backlog from the 26 November session: [docs/PRODUCT-BACKLOG-2026-11-26.md](docs/PRODUCT-BACKLOG-2026-11-26.md).

1. Anton's phone test and answers above.
2. Buildable without him: a `ready` command (secrets, database, legal pages), baby-mode wording that still talks about the pregnancy ("Diario de tu panza").
3. On his yes: content drafts hidden until reviewed; "ver mi semana" before sign-in.
4. When the first approvals land in `lib/seed/approvals.json`, the food lookup and weekly notes switch on without new code.
