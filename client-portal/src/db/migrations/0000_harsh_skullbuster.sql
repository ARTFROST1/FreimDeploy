CREATE TABLE `portal_clients` (
	`id` text PRIMARY KEY NOT NULL,
	`email` text NOT NULL,
	`password_hash` text NOT NULL,
	`frostdeploy_base_url` text NOT NULL,
	`frostdeploy_project_id` text NOT NULL,
	`frostdeploy_api_key_encrypted` text NOT NULL,
	`github_pat_encrypted` text NOT NULL,
	`repo_owner` text NOT NULL,
	`repo_name` text NOT NULL,
	`branch` text DEFAULT 'main' NOT NULL,
	`site_url` text NOT NULL,
	`created_at` text DEFAULT (datetime('now')) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `portal_clients_email_unique` ON `portal_clients` (`email`);--> statement-breakpoint
CREATE TABLE `portal_drafts` (
	`client_id` text NOT NULL,
	`collection` text NOT NULL,
	`value_json` text NOT NULL,
	`updated_at` text DEFAULT (datetime('now')) NOT NULL,
	PRIMARY KEY(`client_id`, `collection`),
	FOREIGN KEY (`client_id`) REFERENCES `portal_clients`(`id`) ON UPDATE no action ON DELETE cascade
);
