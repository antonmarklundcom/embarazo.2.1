# Wave 0 briefs, drafted 18 December 2026

Drafts by the manager session (Claude Fable 5.2, cloud session). File and line references come from a
read-only mapping by Claude Sonnet 5.5 on `main` `3dd635c`; they were not rechecked line by line by the
manager. **None of these briefs has had its Astra critique yet** (rule: one read-only critique of the brief
before dispatch). The cloud session has no Codex, so they are not dispatched.

Order and overlap:
- 0.8 and 0.10 both edit `app/api/v1/push/dispatch/route.ts` lines 54 to 70, and may both touch
  `lib/server/push.ts` / `pushBackend.ts`. Run them one after the other (0.10 first), never in parallel.
- 0.9 edits `lib/sync/client.ts`: branch it from `main` only after PR 184 is merged, or from PR 184's head.
- 0.11 overlaps with none of them and can run in a second worktree.
- 0.2 (decision 9 answered on 18 December) shares no file with the others.

Common to every brief:
- Standing rules: `AGENTS.md`. Touch only the listed files. No renamed storage keys, cache names or routes.
- Every fix comes with a test that fails on today's code, and a test for the OPPOSITE failure (a check
  that got stricter must not refuse real data or real users).
- "When she deletes something, it is gone" (30-day support restore and unsent local edits are the only
  exceptions). "Making a backup never refuses her own data."
- Do not change an app screen to make a flaky test pass; find the element first.
- Whole gate list, in order: `npx tsc --noEmit`, `npm run lint`, `npm test`, `npm run test:db`
  (that is `npx vitest run --config vitest.db.config.mts`), `npm run validate:content`,
  `PHOTO_STORAGE_ENDPOINT=https://bucket.example.test NEXT_PUBLIC_SUPPORT_EMAIL=hola@mibebe.example.py npm run build`,
  then the Playwright specs the brief names. Report FAIL with the error text; never skip.
- The sandbox does not commit; the manager does. Report: files changed, commands with PASS or FAIL and
  counts, flagged or not done. Under 30 lines.
