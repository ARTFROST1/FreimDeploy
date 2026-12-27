CREATE TABLE `databases` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`server_id` text NOT NULL,
	`slug` text NOT NULL,
	`engine` text DEFAULT 'postgres' NOT NULL,
	`db_name` text NOT NULL,
	`db_user` text NOT NULL,
	`password_enc` text NOT NULL,
	`status` text DEFAULT 'creating' NOT NULL,
	`created_at` text DEFAULT (datetime('now')) NOT NULL,
	`updated_at` text DEFAULT (datetime('now')) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`server_id`) REFERENCES `servers`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `databases_project_id_unique` ON `databases` (`project_id`);--> statement-breakpoint
CREATE INDEX `idx_databases_server` ON `databases` (`server_id`);
