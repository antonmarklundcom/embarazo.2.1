CREATE TABLE `accountActivity` (
	`userId` varchar(255) NOT NULL,
	`lastActiveAt` bigint NOT NULL,
	`warnClaimAt` bigint,
	`warnedAt` bigint,
	`warnedActiveAt` bigint,
	CONSTRAINT `accountActivity_userId` PRIMARY KEY(`userId`)
);--> statement-breakpoint
-- Plan item 4.5 one-time backfill (hand-written). Every existing account counts as active from the moment this migration runs, never as old. Re-runnable: INSERT IGNORE skips rows that exist.
INSERT IGNORE INTO `accountActivity` (`userId`, `lastActiveAt`) SELECT `id`, CAST(UNIX_TIMESTAMP(NOW(3)) * 1000 AS UNSIGNED) FROM `users`;
