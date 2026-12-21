ALTER TABLE `pregnancies` ADD `pausedAt` bigint;--> statement-breakpoint
ALTER TABLE `pregnancies` ADD `pauseRevision` int DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `pregnancies` ADD `lastPauseId` varchar(36);