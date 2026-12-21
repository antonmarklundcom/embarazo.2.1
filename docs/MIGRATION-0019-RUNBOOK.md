# Migration 0019 runbook (and short notes for 0018 and 0020)

Written 21 December 2026 for fix round 1 of PRs 198, 200 and 210 (findings 7, 8 and 13).
Nothing here has been run against any database by the author. Every statement below is copied from
the migration files in this repository; none of them was changed.

## Why this runbook exists

`npm run db:migrate` runs `drizzle-kit migrate`. It uses drizzle-orm's MySQL migrator
(`node_modules/drizzle-orm/mysql-core/dialect.js`, `migrate`):

- the ledger is the table `__drizzle_migrations` (`id`, `hash`, `created_at`);
- a migration is pending when its journal `when` is greater than the newest `created_at` in the ledger;
- the statements of a migration are the file split on `--> statement-breakpoint`, run one by one;
- only after the last statement of a migration does it insert the ledger row
  `(hash, created_at) = (sha256 of the whole .sql file, journal "when")`.

It wraps everything in a transaction, but **MySQL and MariaDB commit implicitly before and after every
`ALTER TABLE` / `CREATE TABLE`**. So a failure half-way leaves the statements before it applied, and no
ledger row. A second `db:migrate` then starts the migration again from its first statement and stops at
"Duplicate column name". The fix is never to rerun `db:migrate` over a half-applied migration: find where
it stopped, run the remaining statements by hand, then write the ledger row by hand.

Take a backup (or a provider snapshot) of the database immediately before running any migration.

## The ledger values for this stack

| Migration | File | `created_at` (journal `when`) | `hash` (sha256 of the file in this commit) |
|---|---|---|---|
| 0018 (PR 198) | `drizzle/0018_tiresome_nekra.sql` | `1797709225670` | `13473e505b7ee4b7d4970f0ca85863f9010bbe532027955a1b1d26a7d97b1af0` |
| 0019 (PR 200) | `drizzle/0019_large_ender_wiggin.sql` | `1797710866300` | `8ec0e6994d07c5e6e38f0334c0356f72554c0a5e8d8a3f0fd1e2f054fb9e0026` |
| 0020 (PR 210) | `drizzle/0020_damp_jubilee.sql` | `1797713306422` | `4c35974c1cf4b1b9e3384ac6290eca12e22dcc31e644ac330780c78e62f2761f` |

Recompute the hash from the file actually deployed (`sha256sum drizzle/0019_large_ender_wiggin.sql`). If it
differs from the table, use the recomputed value: drizzle compares only `created_at` when deciding what to run,
so a wrong hash does not re-run anything, but the ledger should still match the file.

## Before 0019: read-only pre-checks on production

Run each, compare with the expected answer, and stop if one differs.

```sql
-- 0. Server and sizes (finding 13). MariaDB and MySQL differ in which ALTERs are instant.
SELECT VERSION();
SELECT TABLE_NAME, TABLE_ROWS, ROUND((DATA_LENGTH + INDEX_LENGTH) / 1024 / 1024, 1) AS mb
  FROM information_schema.TABLES
 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('invites', 'pregnancies', 'companionSnapshots', 'photoBlobs');
```
Expected: a version you recognise, and small tables (thousands of rows, a few MB). On MySQL 8.0.29+ and
MariaDB 10.4+ an `ADD COLUMN` with a default is normally instant; the two `ADD CONSTRAINT ... UNIQUE` build
an index (online, but proportional to `invites` rows). On an older server, or a large table, expect a table
rebuild and a metadata lock: run it at a quiet hour.

```sql
-- 1. The ledger ends at the migration before this one (0018 when running 0019).
SELECT id, hash, created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 3;
```
Expected: the newest `created_at` is `1797709225670` (0018). If it is `1790530599499` (0017), run 0018 first.

```sql
-- 2. Codes that differ only in letter case. The unique index on codeDigest (statement 9) would fail on them,
--    because the digest is taken over UPPER(code).
SELECT UPPER(`code`) AS normalised, COUNT(*) AS n FROM `invites` GROUP BY UPPER(`code`) HAVING COUNT(*) > 1;
```
Expected: **no rows**. If there are rows, stop: they need an owner decision (revoke or delete the duplicates)
before 0019.

```sql
-- 3. Row counts, to compare afterwards.
SELECT (SELECT COUNT(*) FROM `invites`)            AS invites,
       (SELECT COUNT(*) FROM `pregnancies`)        AS pregnancies,
       (SELECT COUNT(*) FROM `companionSnapshots`) AS snapshots;
```
Expected: any numbers; write them down.

```sql
-- 4. None of 0019's columns or indexes exist yet.
SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS
 WHERE TABLE_SCHEMA = DATABASE()
   AND ((TABLE_NAME = 'invites' AND COLUMN_NAME IN ('codeDigest', 'publicId'))
     OR (TABLE_NAME = 'pregnancies' AND COLUMN_NAME IN ('sharingRevision', 'sharePeso', 'sharePataditas', 'shareFotos')));
SELECT INDEX_NAME FROM information_schema.STATISTICS
 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invites'
   AND INDEX_NAME IN ('invites_code_digest_unique', 'invites_public_id_unique');
```
Expected: both queries return **no rows**. If some do, a previous attempt stopped half-way: go to the next section.

## 0019: the 10 statements, and what to do after a stop

The file has **10** statements (the review said 12; the breakpoints give 10). Numbered in file order:

| # | Statement |
|---|---|
| 1 | ``ALTER TABLE `invites` ADD `codeDigest` varchar(64);`` |
| 2 | ``ALTER TABLE `invites` ADD `publicId` varchar(32);`` |
| 3 | ``ALTER TABLE `pregnancies` ADD `sharingRevision` int DEFAULT 0 NOT NULL;`` |
| 4 | ``ALTER TABLE `pregnancies` ADD `sharePeso` boolean DEFAULT false NOT NULL;`` |
| 5 | ``ALTER TABLE `pregnancies` ADD `sharePataditas` boolean DEFAULT false NOT NULL;`` |
| 6 | ``ALTER TABLE `pregnancies` ADD `shareFotos` boolean DEFAULT false NOT NULL;`` |
| 7 | ``UPDATE `invites` SET `codeDigest` = SHA2(UPPER(`code`), 256), `publicId` = SUBSTRING(SHA2(CONCAT(`code`, UUID(), RAND()), 256), 1, 24) WHERE `codeDigest` IS NULL;`` |
| 8 | ``UPDATE `pregnancies` p INNER JOIN `companionSnapshots` s ON s.`pregnancyId` = p.`id` SET p.`sharePeso` = s.`sharePeso`, p.`sharePataditas` = s.`sharePataditas`, p.`shareFotos` = s.`shareFotos` WHERE p.`sharingRevision` = 0;`` |
| 9 | ``ALTER TABLE `invites` ADD CONSTRAINT `invites_code_digest_unique` UNIQUE(`codeDigest`);`` |
| 10 | ``ALTER TABLE `invites` ADD CONSTRAINT `invites_public_id_unique` UNIQUE(`publicId`);`` |

### Where did it stop?

Run pre-check 4 again, plus:

```sql
SELECT COUNT(*) AS invites_without_digest FROM `invites` WHERE `codeDigest` IS NULL;
SELECT id, created_at FROM __drizzle_migrations WHERE created_at = 1797710866300;
```

Read the answers in this order:

| What you see | Statements done | Run by hand |
|---|---|---|
| Ledger row for `1797710866300` exists | all | nothing: 0019 is complete |
| No 0019 column exists | none | nothing by hand: rerun `npm run db:migrate` (it starts at 1) |
| Only `codeDigest` exists | 1 | 2 to 10, then the ledger row |
| `codeDigest`, `publicId` exist; no `pregnancies` column | 1–2 | 3 to 10, then the ledger row |
| … plus `sharingRevision` only | 1–3 | 4 to 10, then the ledger row |
| … plus `sharePeso` | 1–4 | 5 to 10, then the ledger row |
| … plus `sharePataditas` | 1–5 | 6 to 10, then the ledger row |
| all six columns, `invites_without_digest` > 0 (and the old code inserted no invite since) | 1–6 | 7 to 10, then the ledger row |
| all six columns, `invites_without_digest` = 0, no index | 1–7 (8 may or may not have run) | 8 to 10, then the ledger row; 8 is safe to run here **only because the new code is not live yet** (see finding 8 below) |
| `invites_code_digest_unique` exists, `invites_public_id_unique` does not | 1–9 | 10, then the ledger row |
| both indexes exist, no ledger row | 1–10 | only the ledger row |

The "all six columns" rows cannot tell whether statement 7 or 8 ran, but statement 7 is safe to rerun at any
time (`WHERE codeDigest IS NULL`), and statement 8 is safe to rerun **before** the new code serves traffic. If
statement 9 is the one that failed, it is almost certainly pre-check 2 (case-duplicate codes): resolve those
first, then run 9, 10 and the ledger row.

### The ledger row, last, after statement 10 succeeded

```sql
INSERT INTO __drizzle_migrations (`hash`, `created_at`)
VALUES ('8ec0e6994d07c5e6e38f0334c0356f72554c0a5e8d8a3f0fd1e2f054fb9e0026', 1797710866300);
```
(Use the recomputed hash if the deployed file differs; see above.) After this, `npm run db:migrate` sees 0019 as
done and runs only what comes after it.

### Finding 8: never rerun statement 8 once the new code is live

The comment in the file says the backfill is "re-runnable". That is true for statement 7 and **false for
statement 8 once the 0.7 code has served requests**. At `sharingRevision = 0` the new code treats the pregnancy's
copy AND the snapshot together as the levels, and the old code (during a mixed rollout) can still write levels to
the snapshot. Re-copying the snapshot over the pregnancy then can switch a level back ON that the combined rule
held OFF. Rule: statement 8 runs once, inside the migration, before the code that reads it is deployed; if it
must be run by hand, do it before that deploy, never after.

### After 0019: what to check

```sql
SELECT COUNT(*) FROM `invites` WHERE `codeDigest` IS NULL OR `publicId` IS NULL;          -- expected 0
SELECT COUNT(*) FROM `invites` WHERE `codeDigest` <> SHA2(UPPER(`code`), 256)
                                AND `code` NOT LIKE '#%';                                  -- expected 0
SELECT INDEX_NAME, NON_UNIQUE FROM information_schema.STATISTICS
 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invites'
   AND INDEX_NAME IN ('invites_code_digest_unique', 'invites_public_id_unique');          -- 2 rows, NON_UNIQUE = 0
SELECT COUNT(*) FROM `pregnancies` p JOIN `companionSnapshots` s ON s.`pregnancyId` = p.`id`
 WHERE p.`sharingRevision` = 0
   AND (p.`sharePeso` <> s.`sharePeso` OR p.`sharePataditas` <> s.`sharePataditas` OR p.`shareFotos` <> s.`shareFotos`); -- expected 0 right after the migration
SELECT id, created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1;         -- created_at = 1797710866300
```
And the row counts from pre-check 3 are unchanged.

## 0018 (PR 198): short note

One statement: `CREATE TABLE photoBackupConsent (...)`.
- Pre-check: the ledger's newest `created_at` is `1790530599499` (0017), and
  `SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'photoBackupConsent';`
  is 0. `SELECT VERSION();` and the `photoBlobs` size as in pre-check 0 (creating an empty table locks nothing else).
- A stop: either the table does not exist (rerun `db:migrate`), or it exists with no ledger row (check its columns
  match the file: `userId varchar(255)` primary key, `enabled boolean NOT NULL DEFAULT false`,
  `generation int NOT NULL DEFAULT 0`, `updatedAt bigint NOT NULL`), then only:
  ```sql
  INSERT INTO __drizzle_migrations (`hash`, `created_at`)
  VALUES ('13473e505b7ee4b7d4970f0ca85863f9010bbe532027955a1b1d26a7d97b1af0', 1797709225670);
  ```
- After: the table exists and is empty; the ledger's newest `created_at` is `1797709225670`. Until 0018 runs, the
  0.6 code refuses to sign, confirm or enable uploads, and answers a delete-all with 503 (fix round 1, finding 3).

## 0020 (PR 210): short note

Three statements, all on `pregnancies`:
1. ``ALTER TABLE `pregnancies` ADD `pausedAt` bigint;``
2. ``ALTER TABLE `pregnancies` ADD `pauseRevision` int DEFAULT 0 NOT NULL;``
3. ``ALTER TABLE `pregnancies` ADD `lastPauseId` varchar(36);``

- Pre-check: the ledger's newest `created_at` is `1797710866300` (0019); none of the three columns exist
  (`information_schema.COLUMNS` as in pre-check 4); `SELECT VERSION();` and the `pregnancies` size as in pre-check 0.
- A stop: whichever columns exist are done; run the remaining ALTERs in order, then:
  ```sql
  INSERT INTO __drizzle_migrations (`hash`, `created_at`)
  VALUES ('4c35974c1cf4b1b9e3384ac6290eca12e22dcc31e644ac330780c78e62f2761f', 1797713306422);
  ```
- After: all three columns exist; `SELECT COUNT(*) FROM pregnancies WHERE pausedAt IS NOT NULL OR pauseRevision <> 0;`
  is 0; the ledger's newest `created_at` is `1797713306422`.

## Order

Merge #198, #200, #210 in that order. Back up the database. Run the pre-checks, then 0018, 0019 and 0020 (one
`db:migrate` may run all three; if it stops, this runbook says where), check each, and only then deploy the code.
