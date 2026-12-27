CREATE TABLE `login_attempts` (
	`id` text PRIMARY KEY NOT NULL,
	`account` text DEFAULT 'admin' NOT NULL,
	`ip` text,
	`user_agent` text,
	`ok` integer DEFAULT false NOT NULL,
	`stage` text DEFAULT 'password' NOT NULL,
	`created_at` text DEFAULT (datetime('now')) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_login_attempts_account_created` ON `login_attempts` (`account`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_login_attempts_created` ON `login_attempts` (`created_at`);
