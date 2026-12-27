PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_projects` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`server_id` text NOT NULL,
	`client_id` text,
	`repo_url` text NOT NULL,
	`branch` text DEFAULT 'main' NOT NULL,
	`domain` text,
	`kind` text NOT NULL,
	`runtime` text DEFAULT 'systemd' NOT NULL,
	`port` integer,
	`framework` text,
	`build_cmd` text,
	`start_cmd` text,
	`output_dir` text DEFAULT 'dist',
	`root_dir` text,
	`base_dir` text NOT NULL,
	`src_dir` text,
	`runtime_dir` text,
	`service_name` text NOT NULL,
	`current_sha` text,
	`caddy_extra` text,
	`extra_path` text,
	`run_user` text,
	`limit_nofile` integer,
	`status` text DEFAULT 'created' NOT NULL,
	`created_at` text DEFAULT (datetime('now')) NOT NULL,
	`updated_at` text DEFAULT (datetime('now')) NOT NULL,
	FOREIGN KEY (`server_id`) REFERENCES `servers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`client_id`) REFERENCES `clients`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
INSERT INTO `servers` ("id", "name", "host", "ssh_port", "ssh_user", "status", "is_local")
SELECT 'localsrv00000001', 'local', '127.0.0.1', 22, 'root', 'online', 1
WHERE NOT EXISTS (SELECT 1 FROM `servers` WHERE `is_local` = 1);--> statement-breakpoint
INSERT INTO `__new_projects`("id", "name", "server_id", "client_id", "repo_url", "branch", "domain", "kind", "runtime", "port", "framework", "build_cmd", "start_cmd", "output_dir", "root_dir", "base_dir", "src_dir", "runtime_dir", "service_name", "current_sha", "caddy_extra", "extra_path", "run_user", "limit_nofile", "status", "created_at", "updated_at") SELECT "id", "name", (SELECT `id` FROM `servers` WHERE `is_local` = 1 LIMIT 1), NULL, "repo_url", "branch", "domain", CASE WHEN "framework" IN ('astro-static', 'static') THEN 'static' ELSE 'node' END, 'systemd', "port", "framework", "build_cmd", "start_cmd", "output_dir", "root_dir", '/srv/frostdeploy/' || "name", "src_dir", "runtime_dir", "service_name", "current_sha", NULL, "extra_path", "run_user", "limit_nofile", "status", "created_at", "updated_at" FROM `projects`;--> statement-breakpoint
DROP TABLE `projects`;--> statement-breakpoint
ALTER TABLE `__new_projects` RENAME TO `projects`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `idx_projects_status` ON `projects` (`status`);--> statement-breakpoint
CREATE INDEX `idx_projects_server` ON `projects` (`server_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_projects_server_name` ON `projects` (`server_id`,`name`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_projects_server_port` ON `projects` (`server_id`,`port`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_projects_server_service` ON `projects` (`server_id`,`service_name`);