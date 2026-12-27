ALTER TABLE `projects` ADD `app_runtime` text;--> statement-breakpoint
ALTER TABLE `projects` ADD `role` text DEFAULT 'web' NOT NULL;--> statement-breakpoint
-- Backfill existing rows: app_runtime from the legacy kind column
-- (static -> static, node -> node); role defaults to 'web' via the column
-- default above, so every pre-existing row is already correct there.
UPDATE `projects` SET `app_runtime` = `kind` WHERE `app_runtime` IS NULL;