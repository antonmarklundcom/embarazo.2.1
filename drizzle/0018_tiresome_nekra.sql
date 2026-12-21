CREATE TABLE `photoBackupConsent` (
	`userId` varchar(255) NOT NULL,
	`enabled` boolean NOT NULL DEFAULT false,
	`generation` int NOT NULL DEFAULT 0,
	`updatedAt` bigint NOT NULL,
	CONSTRAINT `photoBackupConsent_userId` PRIMARY KEY(`userId`)
);
