CREATE TABLE `services` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`server_id` text NOT NULL,
	`name` text NOT NULL,
	`runtime` text NOT NULL,
	`role` text DEFAULT 'web' NOT NULL,
	`root_dir` text,
	`build_cmd` text,
	`install` text DEFAULT 'auto' NOT NULL,
	`output_dir` text,
	`start_cmd` text,
	`healthcheck_path` text DEFAULT '/' NOT NULL,
	`port` integer,
	`service_name` text NOT NULL,
	`domain` text,
	`mem_max` text,
	`cpu_quota` text,
	`limit_nofile` integer,
	`extra_path` text,
	`node_version` text,
	`python_version` text,
	`status` text DEFAULT 'created' NOT NULL,
	`created_at` text DEFAULT (datetime('now')) NOT NULL,
	`updated_at` text DEFAULT (datetime('now')) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`server_id`) REFERENCES `servers`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `idx_services_project` ON `services` (`project_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_services_project_name` ON `services` (`project_id`,`name`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_services_server_port` ON `services` (`server_id`,`port`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_services_server_service` ON `services` (`server_id`,`service_name`);