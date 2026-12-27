CREATE TABLE `github_apps` (
	`id` text PRIMARY KEY NOT NULL,
	`app_id` integer NOT NULL,
	`slug` text NOT NULL,
	`html_url` text NOT NULL,
	`client_id` text NOT NULL,
	`client_secret_enc` text NOT NULL,
	`webhook_secret_enc` text NOT NULL,
	`pem_enc` text NOT NULL,
	`installation_id` integer,
	`created_at` text DEFAULT (datetime('now')) NOT NULL
);
