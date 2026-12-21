CREATE TABLE `errorStats` (
	`day` varchar(10) NOT NULL,
	`routeGroup` varchar(16) NOT NULL,
	`kind` varchar(16) NOT NULL,
	`version` varchar(16) NOT NULL,
	`count` int NOT NULL DEFAULT 0,
	CONSTRAINT `errorStats_day_routeGroup_kind_version_pk` PRIMARY KEY(`day`,`routeGroup`,`kind`,`version`)
);
--> statement-breakpoint
CREATE TABLE `jobHeartbeats` (
	`job` varchar(32) NOT NULL,
	`lastRunAt` bigint NOT NULL,
	CONSTRAINT `jobHeartbeats_job` PRIMARY KEY(`job`)
);
