ALTER TABLE `domains` ADD `redirect_to` text;--> statement-breakpoint
ALTER TABLE `domains` ADD `redirect_status` integer DEFAULT 308 NOT NULL;
