CREATE TABLE `restore_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`server_id` text NOT NULL,
	`target_server_id` text NOT NULL,
	`project_slug` text NOT NULL,
	`subpath` text,
	`snapshot_id` text NOT NULL,
	`started_at` text NOT NULL,
	`finished_at` text,
	`ok` integer NOT NULL,
	`stage_failed` text,
	`details` text,
	`files_restored` integer,
	`bytes_restored` integer,
	`created_at` text DEFAULT (datetime('now')) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_restore_runs_started` ON `restore_runs` (`started_at`);
