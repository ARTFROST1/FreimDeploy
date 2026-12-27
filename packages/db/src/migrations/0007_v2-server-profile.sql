ALTER TABLE `servers` ADD `profile` text DEFAULT 'owner' NOT NULL;--> statement-breakpoint
ALTER TABLE `servers` ADD `detected_panel` text;--> statement-breakpoint
ALTER TABLE `servers` ADD `last_scan` text;