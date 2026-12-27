CREATE TABLE `portal_login_attempts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`email` text NOT NULL,
	`ip` text DEFAULT '' NOT NULL,
	`ts` text NOT NULL,
	`ok` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `portal_login_attempts_email_ts_idx` ON `portal_login_attempts` (`email`,`ts`);--> statement-breakpoint
CREATE TABLE `portal_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`client_id` text NOT NULL,
	`created_at` text NOT NULL,
	`last_seen_at` text NOT NULL,
	`expires_at` text NOT NULL,
	`revoked_at` text,
	`ip` text DEFAULT '' NOT NULL,
	`user_agent` text DEFAULT '' NOT NULL,
	FOREIGN KEY (`client_id`) REFERENCES `portal_clients`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `portal_sessions_client_id_idx` ON `portal_sessions` (`client_id`);--> statement-breakpoint
ALTER TABLE `portal_clients` ADD `must_change_password` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `portal_clients` ADD `totp_secret` text;--> statement-breakpoint
ALTER TABLE `portal_clients` ADD `totp_enabled` integer DEFAULT false NOT NULL;