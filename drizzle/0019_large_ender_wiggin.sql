ALTER TABLE `invites` ADD `codeDigest` varchar(64);--> statement-breakpoint
ALTER TABLE `invites` ADD `publicId` varchar(32);--> statement-breakpoint
ALTER TABLE `pregnancies` ADD `sharingRevision` int DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `pregnancies` ADD `sharePeso` boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `pregnancies` ADD `sharePataditas` boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `pregnancies` ADD `shareFotos` boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Wave 0 item 0.7 one-time backfill (hand-written). Re-runnable: each UPDATE only touches rows it has not filled.
-- Existing invitations: digest of the normalised (upper-case) code, and a random public id that is not derived from the code alone.
UPDATE `invites` SET `codeDigest` = SHA2(UPPER(`code`), 256), `publicId` = SUBSTRING(SHA2(CONCAT(`code`, UUID(), RAND()), 256), 1, 24) WHERE `codeDigest` IS NULL;--> statement-breakpoint
-- Existing sharing levels become the authority: copied from the snapshot each pregnancy already has (no snapshot = all off).
UPDATE `pregnancies` p INNER JOIN `companionSnapshots` s ON s.`pregnancyId` = p.`id` SET p.`sharePeso` = s.`sharePeso`, p.`sharePataditas` = s.`sharePataditas`, p.`shareFotos` = s.`shareFotos` WHERE p.`sharingRevision` = 0;--> statement-breakpoint
ALTER TABLE `invites` ADD CONSTRAINT `invites_code_digest_unique` UNIQUE(`codeDigest`);--> statement-breakpoint
ALTER TABLE `invites` ADD CONSTRAINT `invites_public_id_unique` UNIQUE(`publicId`);