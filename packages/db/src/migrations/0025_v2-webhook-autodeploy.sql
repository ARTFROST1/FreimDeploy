ALTER TABLE `projects` ADD `webhook_secret` text;--> statement-breakpoint
ALTER TABLE `projects` ADD `auto_deploy` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `auto_deploy_branch` text;
