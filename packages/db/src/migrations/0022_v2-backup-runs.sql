CREATE TABLE `backup_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`server_id` text NOT NULL,
	`project_id` text,
	`scope` text NOT NULL,
	`instance` text NOT NULL,
	`started_at` text NOT NULL,
	`finished_at` text,
	`ok` integer NOT NULL,
	`exit_code` integer,
	`snapshot_id` text,
	`bytes_added` integer,
	`files_new` integer,
	`files_changed` integer,
	`error` text,
	`manifest_json` text,
	`created_at` text DEFAULT (datetime('now')) NOT NULL,
	FOREIGN KEY (`server_id`) REFERENCES `servers`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_backup_runs_server_started` ON `backup_runs` (`server_id`,`started_at`);--> statement-breakpoint
CREATE INDEX `idx_backup_runs_scope_started` ON `backup_runs` (`scope`,`started_at`);--> statement-breakpoint
CREATE TABLE `restore_drills` (
	`id` text PRIMARY KEY NOT NULL,
	`target` text NOT NULL,
	`run_at` text NOT NULL,
	`snapshot_id` text,
	`ok` integer NOT NULL,
	`rto_seconds` integer,
	`stage_failed` text,
	`details` text,
	`created_at` text DEFAULT (datetime('now')) NOT NULL
);
