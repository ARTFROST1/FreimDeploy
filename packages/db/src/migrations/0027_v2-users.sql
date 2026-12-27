CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`username` text NOT NULL,
	`display_name` text,
	`password_hash` text NOT NULL,
	`role` text DEFAULT 'operator' NOT NULL,
	`totp_secret_enc` text,
	`totp_enabled` integer DEFAULT false NOT NULL,
	`totp_recovery_codes` text,
	`totp_failed_count` integer DEFAULT 0 NOT NULL,
	`totp_locked_until` text,
	`disabled` integer DEFAULT false NOT NULL,
	`created_at` text DEFAULT (datetime('now')) NOT NULL,
	`last_login_at` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_username_unique` ON `users` (`username`);--> statement-breakpoint
CREATE TABLE `audit_log` (
	`id` text PRIMARY KEY NOT NULL,
	`ts` text DEFAULT (datetime('now')) NOT NULL,
	`user_id` text,
	`username` text DEFAULT 'system' NOT NULL,
	`event` text NOT NULL,
	`ip` text,
	`details` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `idx_audit_log_ts` ON `audit_log` (`ts`);--> statement-breakpoint
CREATE INDEX `idx_audit_log_event` ON `audit_log` (`event`);--> statement-breakpoint
ALTER TABLE `sessions` ADD `user_id` text REFERENCES users(id) ON DELETE cascade;--> statement-breakpoint
-- Backfill: the single pre-existing account becomes the `owner` row.
--
-- Guarded on `admin_password_hash` existing, because migrations run on BOOT and
-- a freshly installed panel boots before the setup wizard has ever written one.
-- In that case no user is created here and `POST /api/settings/setup` creates
-- the owner itself (server/src/routes/settings.ts).
--
-- WHERE NOT EXISTS makes it idempotent and, more importantly, non-destructive:
-- if a `users` table is ever restored from a newer backup onto this schema, the
-- backfill must not fabricate a second owner.
INSERT INTO `users` (
	`id`, `username`, `display_name`, `password_hash`, `role`,
	`totp_secret_enc`, `totp_enabled`, `totp_recovery_codes`,
	`totp_failed_count`, `disabled`
)
SELECT
	lower(hex(randomblob(16))),
	'owner',
	'Владелец',
	(SELECT `value` FROM `settings` WHERE `key` = 'admin_password_hash'),
	'owner',
	(SELECT `value` FROM `settings` WHERE `key` = 'totp_secret'),
	CASE WHEN (SELECT `value` FROM `settings` WHERE `key` = 'totp_enabled') = 'true' THEN 1 ELSE 0 END,
	(SELECT `value` FROM `settings` WHERE `key` = 'totp_recovery_codes'),
	0,
	0
WHERE EXISTS (SELECT 1 FROM `settings` WHERE `key` = 'admin_password_hash')
	AND NOT EXISTS (SELECT 1 FROM `users`);
--> statement-breakpoint
-- Every live session keeps working, now attributed to the owner. Without this
-- a panel update would silently log the operator out of every device.
UPDATE `sessions` SET `user_id` = (SELECT `id` FROM `users` WHERE `username` = 'owner')
WHERE `user_id` IS NULL AND EXISTS (SELECT 1 FROM `users` WHERE `username` = 'owner');
