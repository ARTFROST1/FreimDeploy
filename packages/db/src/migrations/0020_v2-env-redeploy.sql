ALTER TABLE `projects` ADD `env_updated_at` text;--> statement-breakpoint
ALTER TABLE `env_variables` ADD `build_exposed` integer DEFAULT false NOT NULL;
