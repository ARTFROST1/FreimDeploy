PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_domains` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`domain` text NOT NULL,
	`is_primary` integer DEFAULT false NOT NULL,
	`ssl_status` text DEFAULT 'pending' NOT NULL,
	`verified_at` text,
	`redirect_to` text,
	`redirect_status` integer DEFAULT 307 NOT NULL,
	`created_at` text DEFAULT (datetime('now')) NOT NULL,
	`updated_at` text DEFAULT (datetime('now')) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_domains`("id", "project_id", "domain", "is_primary", "ssl_status", "verified_at", "redirect_to", "redirect_status", "created_at", "updated_at")
SELECT "id", "project_id", "domain", "is_primary", "ssl_status", "verified_at", "redirect_to",
       CASE WHEN "redirect_to" IS NULL THEN 307 ELSE "redirect_status" END,
       "created_at", "updated_at" FROM `domains`;--> statement-breakpoint
DROP TABLE `domains`;--> statement-breakpoint
ALTER TABLE `__new_domains` RENAME TO `domains`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `domains_domain_unique` ON `domains` (`domain`);--> statement-breakpoint
CREATE INDEX `idx_domains_project` ON `domains` (`project_id`);
